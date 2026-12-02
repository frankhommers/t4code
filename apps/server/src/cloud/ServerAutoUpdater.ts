import {
  type ServerAutoUpdateSettings,
  type ServerNpmReleaseError,
  type ServerSelfUpdateCapability,
  type ServerSelfUpdateError,
  type ServerSelfUpdateInput,
  type ServerSelfUpdateOutcome,
  type ServerSelfUpdateResult,
  type ServerSettingsError,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import {
  cliReleaseChannelOf,
  type CliReleaseChannel,
  releaseAssetUrl,
  updateFeedFileName,
} from "@t3tools/shared/cliRelease";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient, type HttpClientError, HttpClientResponse } from "effect/http";
import * as SqlClient from "effect/sql/SqlClient";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { managedUpdateMirror, managedUpdateRefusal } from "../policy/managedUpdates.ts";
import * as ServerActivation from "../serverActivation.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as NpmRelease from "./npmRelease.ts";
import * as ServerSelfUpdate from "./selfUpdate.ts";
import { resolveEffectiveServerAutoUpdateSettings } from "./serverAutoUpdateConfig.ts";
import * as ServiceLauncherClient from "./serviceLauncherClient.ts";
import { isExactServiceVersion } from "./serviceProtocol.ts";

const AUTO_UPDATE_STATE_FILE = "auto-update-state.json";
const DEFAULT_STARTUP_DELAY = Duration.minutes(2);
const DEFAULT_STARTUP_JITTER_MS = 60_000;
const DEFAULT_IDLE_POLL_INTERVAL = Duration.seconds(30);
const DEFAULT_AUTO_GRACE_DEADLINE = Duration.hours(6);
const DEFAULT_STAGE_FAILURE_COOLDOWN = Duration.hours(2);
const DEFAULT_RATE_LIMIT_BACKOFF = Duration.hours(2);
const MIRROR_FEED_TIMEOUT = Duration.seconds(15);

const PersistedAutoUpdateState = Schema.Struct({
  blockedVersion: Schema.NullOr(Schema.String),
  blockedReason: Schema.NullOr(Schema.String),
  blockedAt: Schema.NullOr(Schema.String),
});
export type PersistedAutoUpdateState = typeof PersistedAutoUpdateState.Type;

const EMPTY_STATE: PersistedAutoUpdateState = {
  blockedVersion: null,
  blockedReason: null,
  blockedAt: null,
};

const decodePersistedState = Schema.decodeUnknownOption(
  Schema.fromJsonString(PersistedAutoUpdateState),
);

export interface ServerAutoUpdateActivitySnapshot {
  /** Active agent runs, in-flight tools/subagents, or pending background tasks. */
  readonly hasActiveWork: boolean;
  /** Pending approvals, user questions, link requests, or secret requests. */
  readonly hasBlockingUserRequests: boolean;
  /** Live PTY terminal sessions currently running a subprocess. */
  readonly hasActiveTerminalSubprocess: boolean;
}

export type AutoUpdateApplyDecision =
  | { readonly action: "none" }
  | {
      readonly action: "busy";
      readonly reason: "blocking_request" | "active_work" | "active_terminal";
    }
  | { readonly action: "wait_idle"; readonly idleSinceMs: number }
  | { readonly action: "apply"; readonly reason: "idle" | "grace_deadline" };

export function evaluateAutoUpdateApply(input: {
  readonly settings: ServerAutoUpdateSettings;
  readonly continueThreadsAfterServerUpdate: boolean;
  readonly activity: ServerAutoUpdateActivitySnapshot;
  readonly idleSinceMs: number | null;
  readonly stagedAtMs: number;
  readonly nowMs: number;
  readonly autoGraceDeadlineMs: number;
}): AutoUpdateApplyDecision {
  const { settings, activity } = input;
  if (settings.mode === "off") {
    return { action: "none" };
  }
  if (activity.hasBlockingUserRequests) {
    return { action: "busy", reason: "blocking_request" };
  }
  const terminalsBlock = settings.deferWhileTerminalsActive && activity.hasActiveTerminalSubprocess;
  if (!activity.hasActiveWork && !terminalsBlock) {
    const idleSinceMs = input.idleSinceMs ?? input.nowMs;
    const idleDelayMs = settings.idleDelayMinutes * 60_000;
    if (input.nowMs - idleSinceMs >= idleDelayMs) {
      return { action: "apply", reason: "idle" };
    }
    return { action: "wait_idle", idleSinceMs };
  }
  if (
    settings.mode === "auto" &&
    input.continueThreadsAfterServerUpdate &&
    !terminalsBlock &&
    input.nowMs - input.stagedAtMs >= input.autoGraceDeadlineMs
  ) {
    return { action: "apply", reason: "grace_deadline" };
  }
  return {
    action: "busy",
    reason: activity.hasActiveWork ? "active_work" : "active_terminal",
  };
}

export interface ServerAutoUpdaterRuntimeSettings {
  readonly serverAutoUpdate: ServerAutoUpdateSettings;
  readonly continueThreadsAfterServerUpdate: boolean;
}

export interface ServerAutoUpdateCandidate {
  readonly version: string;
  readonly databaseMigration?: number | undefined;
}

export type ServerAutoUpdateCheckError =
  | ServerNpmReleaseError
  | HttpClientError.HttpClientError
  | Cause.TimeoutError;

export interface ServerAutoUpdaterDeps {
  readonly currentVersion: string;
  readonly capability: ServerSelfUpdateCapability | null;
  readonly getSettings: Effect.Effect<ServerAutoUpdaterRuntimeSettings, ServerSettingsError>;
  readonly settingsChanges: Stream.Stream<ServerAutoUpdaterRuntimeSettings>;
  readonly checkLatestVersion: (
    channel: CliReleaseChannel,
  ) => Effect.Effect<ServerAutoUpdateCandidate | null, ServerAutoUpdateCheckError>;
  readonly stageUpdate: (
    input: ServerSelfUpdateInput,
  ) => Effect.Effect<ServerSelfUpdateResult, ServerSelfUpdateError>;
  readonly applyUpdate: (
    input: ServerSelfUpdateInput,
  ) => Effect.Effect<ServerSelfUpdateResult, ServerSelfUpdateError>;
  readonly readActivity: Effect.Effect<ServerAutoUpdateActivitySnapshot>;
  readonly readInitialUpdateOutcome: Effect.Effect<ServerSelfUpdateOutcome | undefined>;
  readonly isManagedUpdateRefused: (channel: CliReleaseChannel) => string | undefined;
  readonly readPersistedState: Effect.Effect<PersistedAutoUpdateState>;
  readonly writePersistedState: (state: PersistedAutoUpdateState) => Effect.Effect<void>;
  readonly startupDelay?: Duration.Duration;
  readonly startupJitterMs?: number;
  readonly idlePollInterval?: Duration.Duration;
  readonly autoGraceDeadline?: Duration.Duration;
  readonly stageFailureCooldown?: Duration.Duration;
  readonly rateLimitBackoff?: Duration.Duration;
}

interface StagedCandidate {
  readonly version: string;
  readonly databaseMigration?: number | undefined;
  readonly stagedAtMs: number;
}

function isRateLimitError(cause: unknown): boolean {
  if (cause === null || typeof cause !== "object") return false;
  const message =
    "reason" in cause && typeof cause.reason === "string"
      ? cause.reason
      : "message" in cause && typeof cause.message === "string"
        ? cause.message
        : "";
  return /rate limit/i.test(message);
}

export function resolveAutoUpdateReleaseSpec(
  channel: CliReleaseChannel,
): "latest" | "nightly" | null {
  if (channel === "stable") return "latest";
  if (channel === "nightly") return "nightly";
  return null;
}

export const fetchNpmReleaseForAutoUpdate = Effect.fn(
  "cloud.server_auto_updater.fetch_npm_release",
)(function* (
  npmRelease: NpmRelease.NpmRelease["Service"],
  channel: CliReleaseChannel,
): Effect.fn.Return<ServerAutoUpdateCandidate | null, ServerNpmReleaseError> {
  const spec = resolveAutoUpdateReleaseSpec(channel);
  if (spec === null) return null;
  const release = yield* npmRelease.get({ spec });
  return release === null
    ? null
    : {
        version: release.version,
        databaseMigration: release.databaseMigration,
      };
});

export const runServerAutoUpdater = Effect.fn("cloud.server_auto_updater.run")(function* (
  deps: ServerAutoUpdaterDeps,
) {
  if (deps.capability !== "boot-service") {
    return;
  }
  const channel = cliReleaseChannelOf(deps.currentVersion);
  const startupDelay = deps.startupDelay ?? DEFAULT_STARTUP_DELAY;
  const startupJitterMs = deps.startupJitterMs ?? DEFAULT_STARTUP_JITTER_MS;
  const idlePollInterval = deps.idlePollInterval ?? DEFAULT_IDLE_POLL_INTERVAL;
  const autoGraceDeadlineMs = Duration.toMillis(
    deps.autoGraceDeadline ?? DEFAULT_AUTO_GRACE_DEADLINE,
  );
  const stageFailureCooldownMs = Duration.toMillis(
    deps.stageFailureCooldown ?? DEFAULT_STAGE_FAILURE_COOLDOWN,
  );
  const rateLimitBackoffMs = Duration.toMillis(deps.rateLimitBackoff ?? DEFAULT_RATE_LIMIT_BACKOFF);

  // Persist rollback outcomes so a broken release never causes a restart loop.
  let persistedState = yield* deps.readPersistedState.pipe(
    Effect.catchCause(() => Effect.succeed(EMPTY_STATE)),
  );
  const initialOutcome = yield* deps.readInitialUpdateOutcome.pipe(
    Effect.catchCause(() => Effect.undefined),
  );
  if (
    initialOutcome?.status === "failed" &&
    isExactServiceVersion(initialOutcome.targetVersion) &&
    compareSemverVersions(initialOutcome.targetVersion, deps.currentVersion) > 0 &&
    persistedState.blockedVersion !== initialOutcome.targetVersion
  ) {
    persistedState = {
      blockedVersion: initialOutcome.targetVersion,
      blockedReason: initialOutcome.reason ?? "Trial update rolled back",
      blockedAt: DateTime.formatIso(yield* DateTime.now),
    };
    yield* deps.writePersistedState(persistedState).pipe(Effect.ignore({ log: true }));
    yield* Effect.logWarning("Blocking automatic updates to version that previously rolled back.", {
      blockedVersion: persistedState.blockedVersion,
      reason: persistedState.blockedReason,
    });
  } else if (
    persistedState.blockedVersion !== null &&
    compareSemverVersions(deps.currentVersion, persistedState.blockedVersion) >= 0
  ) {
    persistedState = EMPTY_STATE;
    yield* deps.writePersistedState(persistedState).pipe(Effect.ignore({ log: true }));
  }

  let wakeDeferred = yield* Deferred.make<void>();
  const wakeRef = yield* Ref.make(wakeDeferred);
  const triggerWake = Ref.get(wakeRef).pipe(
    Effect.flatMap((current) => Deferred.succeed(current, undefined)),
    Effect.asVoid,
  );
  const sleepOrWake = Effect.fnUntraced(function* (duration: Duration.Duration) {
    const currentWake = yield* Ref.get(wakeRef);
    yield* Deferred.await(currentWake).pipe(
      Effect.timeoutOrElse({ duration, orElse: () => Effect.void }),
    );
    const nextWake = yield* Deferred.make<void>();
    yield* Ref.set(wakeRef, nextWake);
  });

  yield* deps.settingsChanges.pipe(
    Stream.runForEach(() => triggerWake),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : Effect.logWarning("Server auto-updater settings watcher stopped.", { cause }),
    ),
    Effect.forkScoped,
  );

  const initialJitter = startupJitterMs > 0 ? yield* Random.nextIntBetween(0, startupJitterMs) : 0;
  const initialWaitMs = Duration.toMillis(startupDelay) + initialJitter;
  if (initialWaitMs > 0) {
    yield* sleepOrWake(Duration.millis(initialWaitMs));
  }

  let staged = null as StagedCandidate | null;
  let idleSinceMs: number | null = null;
  let lastCheckAtMs: number | null = null;
  let nextAllowedCheckAtMs = 0;
  let stageFailedVersion: string | null = null;
  let stageFailedUntilMs = 0;
  let loggedBlockedVersion: string | null = null;

  while (true) {
    const runtimeSettingsExit = yield* deps.getSettings.pipe(Effect.exit);
    if (runtimeSettingsExit._tag === "Failure") {
      if (Cause.hasInterruptsOnly(runtimeSettingsExit.cause)) return;
      yield* Effect.logWarning("Failed to read server settings for auto-update.", {
        cause: Cause.squash(runtimeSettingsExit.cause),
      });
      yield* sleepOrWake(idlePollInterval);
      continue;
    }
    const runtimeSettings = runtimeSettingsExit.value;
    const settings = runtimeSettings.serverAutoUpdate;

    if (settings.mode === "off") {
      idleSinceMs = null;
      const currentWake = yield* Ref.get(wakeRef);
      yield* Deferred.await(currentWake);
      const nextWake = yield* Deferred.make<void>();
      yield* Ref.set(wakeRef, nextWake);
      continue;
    }

    const nowMs = yield* Clock.currentTimeMillis;
    const intervalMs = settings.checkIntervalMinutes * 60_000;
    const checkDue =
      nowMs >= nextAllowedCheckAtMs &&
      (lastCheckAtMs === null || nowMs - lastCheckAtMs >= intervalMs);

    if (checkDue) {
      const policyRefusal = deps.isManagedUpdateRefused(channel);
      if (policyRefusal !== undefined) {
        lastCheckAtMs = nowMs;
      } else {
        lastCheckAtMs = nowMs;
        const latestExit = yield* deps.checkLatestVersion(channel).pipe(Effect.exit);
        if (latestExit._tag === "Failure") {
          const failure = Cause.squash(latestExit.cause);
          if (Cause.hasInterruptsOnly(latestExit.cause)) return;
          if (isRateLimitError(failure)) {
            nextAllowedCheckAtMs = nowMs + rateLimitBackoffMs;
          }
          yield* Effect.logWarning("Server auto-update release check failed.", {
            channel,
            cause: failure,
          });
        } else {
          const candidate = latestExit.value;
          if (
            candidate !== null &&
            isExactServiceVersion(candidate.version) &&
            compareSemverVersions(candidate.version, deps.currentVersion) > 0
          ) {
            const blockedVersion = persistedState.blockedVersion;
            if (
              blockedVersion !== null &&
              compareSemverVersions(candidate.version, blockedVersion) <= 0
            ) {
              if (loggedBlockedVersion !== candidate.version) {
                loggedBlockedVersion = candidate.version;
                yield* Effect.logInfo(
                  "Skipping server auto-update for previously rolled-back release.",
                  { candidateVersion: candidate.version, blockedVersion },
                );
              }
            } else if (staged?.version !== candidate.version) {
              const coolingDown =
                stageFailedVersion === candidate.version && nowMs < stageFailedUntilMs;
              if (!coolingDown) {
                yield* Effect.logInfo("Staging server auto-update in background.", {
                  currentVersion: deps.currentVersion,
                  targetVersion: candidate.version,
                  mode: settings.mode,
                });
                const stageExit = yield* deps
                  .stageUpdate({
                    targetVersion: candidate.version,
                    ...(candidate.databaseMigration === undefined
                      ? {}
                      : { targetDatabaseMigration: candidate.databaseMigration }),
                    stageOnly: true,
                  })
                  .pipe(Effect.exit);
                if (stageExit._tag === "Success") {
                  staged = {
                    version: candidate.version,
                    databaseMigration: candidate.databaseMigration,
                    stagedAtMs: yield* Clock.currentTimeMillis,
                  };
                  idleSinceMs = null;
                  stageFailedVersion = null;
                  stageFailedUntilMs = 0;
                  yield* Effect.logInfo(
                    "Server auto-update staged and verified; awaiting window.",
                    {
                      targetVersion: candidate.version,
                      mode: settings.mode,
                      idleDelayMinutes: settings.idleDelayMinutes,
                    },
                  );
                } else {
                  if (Cause.hasInterruptsOnly(stageExit.cause)) return;
                  stageFailedVersion = candidate.version;
                  stageFailedUntilMs = (yield* Clock.currentTimeMillis) + stageFailureCooldownMs;
                  yield* Effect.logWarning("Server auto-update staging failed; backing off.", {
                    targetVersion: candidate.version,
                    cause: Cause.squash(stageExit.cause),
                  });
                }
              }
            }
          }
        }
      }
    }

    if (staged !== null) {
      const activityExit = yield* deps.readActivity.pipe(Effect.exit);
      if (activityExit._tag === "Success") {
        const evalNowMs = yield* Clock.currentTimeMillis;
        const decision = evaluateAutoUpdateApply({
          settings,
          continueThreadsAfterServerUpdate: runtimeSettings.continueThreadsAfterServerUpdate,
          activity: activityExit.value,
          idleSinceMs,
          stagedAtMs: staged.stagedAtMs,
          nowMs: evalNowMs,
          autoGraceDeadlineMs,
        });
        if (decision.action === "wait_idle") {
          idleSinceMs = decision.idleSinceMs;
        } else if (decision.action === "busy") {
          idleSinceMs = null;
        } else if (decision.action === "apply") {
          yield* Effect.logInfo("Applying staged server auto-update.", {
            currentVersion: deps.currentVersion,
            targetVersion: staged.version,
            reason: decision.reason,
            mode: settings.mode,
          });
          const applyExit = yield* deps
            .applyUpdate({
              targetVersion: staged.version,
              ...(staged.databaseMigration === undefined
                ? {}
                : { targetDatabaseMigration: staged.databaseMigration }),
            })
            .pipe(Effect.exit);
          if (applyExit._tag === "Success") {
            // Launcher will now stop this child process and start the new runtime.
            return;
          }
          if (Cause.hasInterruptsOnly(applyExit.cause)) return;
          yield* Effect.logWarning("Server auto-update handoff failed; will retry later.", {
            targetVersion: staged.version,
            cause: Cause.squash(applyExit.cause),
          });
          stageFailedVersion = staged.version;
          stageFailedUntilMs = (yield* Clock.currentTimeMillis) + stageFailureCooldownMs;
          staged = null;
          idleSinceMs = null;
        }
      } else if (Cause.hasInterruptsOnly(activityExit.cause)) {
        return;
      } else {
        idleSinceMs = null;
        yield* Effect.logWarning("Server auto-update activity probe failed.", {
          cause: Cause.squash(activityExit.cause),
        });
      }
    }

    const afterNowMs = yield* Clock.currentTimeMillis;
    const nextCheckAtMs = Math.max(
      nextAllowedCheckAtMs,
      lastCheckAtMs === null ? afterNowMs : lastCheckAtMs + intervalMs,
    );
    const msUntilCheck = Math.max(1_000, nextCheckAtMs - afterNowMs);
    const waitMs =
      staged !== null ? Math.min(msUntilCheck, Duration.toMillis(idlePollInterval)) : msUntilCheck;
    yield* sleepOrWake(Duration.millis(waitMs));
  }
});

const fetchMirrorLatestVersion = Effect.fn("cloud.server_auto_updater.fetch_mirror")(function* (
  mirror: { readonly organization: string; readonly feedUrl: string },
  channel: CliReleaseChannel,
) {
  if (channel === "preview") return null;
  const httpClient = yield* HttpClient.HttpClient;
  const fileName = updateFeedFileName(
    channel === "nightly" ? "nightly" : "latest",
    yield* HostProcess.Platform,
    yield* HostProcess.Architecture,
  );
  const url = releaseAssetUrl(mirror.feedUrl, fileName);
  const body = yield* httpClient.get(url).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap((response) => response.text),
    Effect.timeout(MIRROR_FEED_TIMEOUT),
  );
  const version = /^version:\s*["']?([^"'\s]+)/m.exec(body)?.[1];
  if (
    version === undefined ||
    !isExactServiceVersion(version) ||
    cliReleaseChannelOf(version) !== channel
  ) {
    return null;
  }
  return { version } satisfies ServerAutoUpdateCandidate;
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const serverConfig = yield* ServerConfig.ServerConfig;
    const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;
    const capability = ServerSelfUpdate.resolveServerSelfUpdateCapability({
      desktopManaged: serverConfig.mode === "desktop",
      launcherManaged: launcher.managed,
    });
    if (capability !== "boot-service") {
      return;
    }

    const serverSelfUpdate = yield* ServerSelfUpdate.ServerSelfUpdate;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const npmRelease = yield* NpmRelease.NpmRelease;
    const policy = yield* ManagedPolicy.ManagedPolicy;
    const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
    const sql = yield* SqlClient.SqlClient;
    const terminalManager = yield* TerminalManager.TerminalManager;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const env = yield* HostProcess.Environment;
    const httpClient = yield* HttpClient.HttpClient;
    const platform = yield* HostProcess.Platform;
    const arch = yield* HostProcess.Architecture;

    const mirror = managedUpdateMirror(policy.document);
    const stateFilePath = path.join(serverConfig.baseDir, "runtime", AUTO_UPDATE_STATE_FILE);

    const resolveRuntimeSettings = (
      settings: ServerSettings.ServerSettingsService["Service"] extends {
        readonly getSettings: Effect.Effect<infer S, infer _E>;
      }
        ? S
        : never,
    ): ServerAutoUpdaterRuntimeSettings => ({
      serverAutoUpdate: resolveEffectiveServerAutoUpdateSettings(settings.serverAutoUpdate, env)
        .effective,
      continueThreadsAfterServerUpdate: settings.continueThreadsAfterServerUpdate,
    });

    const readActivity: Effect.Effect<ServerAutoUpdateActivitySnapshot> = Effect.gen(function* () {
      const [workRows, blockingRows, terminals] = yield* Effect.all([
        sql<{ readonly active: number }>`
          SELECT (
            EXISTS(
              SELECT 1 FROM orchestration_v2_projection_runs
              WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
            )
            OR EXISTS(
              SELECT 1 FROM orchestration_v2_projection_turn_items
              WHERE type IN ('command_execution', 'dynamic_tool', 'subagent')
                AND status NOT IN ('completed', 'interrupted', 'failed', 'cancelled')
            )
            OR EXISTS(
              SELECT 1 FROM orchestration_v2_projection_provider_threads
              WHERE CASE WHEN json_valid(payload_json)
                THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
                ELSE 0 END
            )
          ) AS active
        `,
        sql<{ readonly blocking: number }>`
          SELECT (
            EXISTS(
              SELECT 1 FROM orchestration_v2_projection_runtime_requests
              WHERE status = 'pending'
            )
            OR EXISTS(
              SELECT 1 FROM orchestration_v2_projection_turn_items
              WHERE type IN ('link_request', 'secret_request')
                AND status = 'waiting'
            )
          ) AS blocking
        `,
        terminalManager.listMetadata,
      ]);
      const hasActiveTerminalSubprocess = terminals.some(
        (terminal) => terminal.status === "running" && terminal.hasRunningSubprocess,
      );
      return {
        hasActiveWork: Boolean(workRows[0]?.active),
        hasBlockingUserRequests: Boolean(blockingRows[0]?.blocking),
        hasActiveTerminalSubprocess,
      };
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Failed to probe server activity for auto-update.", { cause }).pipe(
              Effect.as({
                hasActiveWork: true,
                hasBlockingUserRequests: false,
                hasActiveTerminalSubprocess: false,
              }),
            ),
      ),
    );

    const readPersistedState = fs.readFileString(stateFilePath).pipe(
      Effect.map((raw) => Option.getOrElse(decodePersistedState(raw), () => EMPTY_STATE)),
      Effect.catchCause(() => Effect.succeed(EMPTY_STATE)),
    );

    const writePersistedState = (state: PersistedAutoUpdateState) =>
      fs.makeDirectory(path.dirname(stateFilePath), { recursive: true }).pipe(
        Effect.andThen(
          writeFileStringAtomically({
            filePath: stateFilePath,
            contents: `${JSON.stringify(state, null, 2)}\n`,
          }),
        ),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.provideService(HostProcess.Platform, platform),
        Effect.ignore({ log: true }),
      );

    yield* ServerActivation.forkParked(
      runServerAutoUpdater({
        currentVersion: packageJson.version,
        capability,
        getSettings: serverSettings.getSettings.pipe(Effect.map(resolveRuntimeSettings)),
        settingsChanges: serverSettings.streamChanges.pipe(Stream.map(resolveRuntimeSettings)),
        checkLatestVersion: (channel) =>
          mirror !== undefined
            ? fetchMirrorLatestVersion(mirror, channel).pipe(
                Effect.provideService(HttpClient.HttpClient, httpClient),
                Effect.provideService(HostProcess.Platform, platform),
                Effect.provideService(HostProcess.Architecture, arch),
              )
            : fetchNpmReleaseForAutoUpdate(npmRelease, channel),
        stageUpdate: (input) => serverSelfUpdate.update({ ...input, stageOnly: true }),
        applyUpdate: (input) => serverSelfUpdate.update(input),
        readActivity,
        readInitialUpdateOutcome: startup.getUpdateOutcome,
        isManagedUpdateRefused: (channel) => managedUpdateRefusal(policy.document, channel),
        readPersistedState,
        writePersistedState,
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : Effect.logWarning("Server auto-updater fiber stopped unexpectedly.", { cause }),
        ),
      ),
    );
  }),
);
