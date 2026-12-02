import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import {
  AntigravitySettings,
  ProviderDriverKind,
  type ProviderInstallState,
  ProviderSetupError,
  RuntimeMode,
  type ServerProvider,
  settingsSecretLiteral,
} from "@t3tools/contracts";
import {
  createProviderVersionAdvisory,
  enrichProviderSnapshotWithVersionAdvisory,
  makeManualOnlyProviderMaintenanceCapabilities,
  type ProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import type { ProviderMaintenanceManagedAction } from "@t3tools/provider-core/server/maintenance";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import {
  NodeRuntimeUnavailableError,
  nodeRuntimeUnavailableMessage,
} from "@t3tools/shared/nodeRuntime";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HttpClient from "effect/http/HttpClient";
import * as AcpErrors from "effect-acp/errors";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import {
  isAntigravityTextGenerationAvailable,
  makeAntigravityPromptSuggestionSampler,
  makeAntigravityTextGeneration,
} from "../../textGeneration/AntigravityTextGeneration.ts";
import { makeAntigravityAuth, type AntigravityAuth } from "../AntigravityAuth.ts";
import * as AntigravityInstallation from "../AntigravityInstallation.ts";
import { brokenRuntimeError } from "../providerCompatibility.ts";
import * as AntigravityUsage from "./AntigravityUsage.ts";
import {
  antigravityAuthConfigIssue,
  antigravityAuthLabel,
  antigravityAuthUsesBrowser,
  buildAntigravityAcpSpawnInput,
  buildAntigravityCliUsageSpawnInput,
  prepareAntigravityCliUsageWorkspace,
  prepareAntigravityHelperProfile,
  isAntigravitySignInRequiredError,
  prepareAntigravityProfile,
  resolveAntigravityInstanceDirectories,
  type AntigravityAuthConfig,
} from "../antigravityAuthSupport.ts";
import {
  antigravityModelOptions,
  antigravityServesT3Code,
  antigravitySessionMode,
  antigravityThinkingConfig,
  makeAntigravityAcpRuntime,
  OPEN_MODEL_ACCESS_RELEASE,
  type AntigravityAcpRuntimeInput,
} from "../acp/AntigravityAcpSupport.ts";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import type { ServerProviderDraft } from "@t3tools/provider-core/server/snapshotProbe";
import {
  removeAntigravitySessionFiles,
  retireAntigravityRuntimeTempDirs,
} from "../acp/AntigravitySessionFiles.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  makeAntigravityAdapterV2,
  type AntigravityAdapterV2RuntimeInput,
} from "../../orchestration-v2/Adapters/AntigravityAdapterV2.ts";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import { ProviderDriverError } from "../Errors.ts";
import { makeAntigravityProvider } from "../AntigravityProvider.ts";
import {
  AntigravityCliUsageQuarantine,
  makeAntigravityCliUsageProbe,
} from "../antigravityCliUsage.ts";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { mergeAgentProviderEnvironment } from "@t3tools/provider-core/server/nonInteractiveEnvironment";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { readProviderStatusCache, resolveProviderStatusCachePath } from "../providerStatusCache.ts";
import { discoverAntigravitySkills, resolveAntigravityUserHome } from "./AntigravitySkills.ts";

const DRIVER = ProviderDriverKind.make("antigravity");
const decodeSettings = Schema.decodeSync(AntigravitySettings);
const isNodeRuntimeUnavailableError = Schema.is(NodeRuntimeUnavailableError);
const isAcpRequestError = Schema.is(AcpErrors.AcpRequestError);
const isProviderSetupError = Schema.is(ProviderSetupError);
const isAcpErrorDetails = Schema.is(Schema.Struct({ details: Schema.String }));
const RememberedRuntimeModes = Schema.fromJsonString(
  Schema.Struct({ authMethod: Schema.String, modes: Schema.Array(RuntimeMode) }),
);
const decodeRememberedRuntimeModes = Schema.decodeUnknownOption(RememberedRuntimeModes);
const encodeRememberedRuntimeModes = Schema.encodeSync(RememberedRuntimeModes);
const UsageQuarantineFile = Schema.fromJsonString(AntigravityCliUsageQuarantine);
const decodeUsageQuarantine = Schema.decodeUnknownOption(UsageQuarantineFile);
const encodeUsageQuarantine = Schema.encodeSync(UsageQuarantineFile);
const AccountRestrictionFile = Schema.fromJsonString(Schema.Struct({ restricted: Schema.Boolean }));
const decodeAccountRestriction = Schema.decodeUnknownOption(AccountRestrictionFile);
const encodeAccountRestriction = Schema.encodeSync(AccountRestrictionFile);
const REFRESH_FAILED =
  "Could not refresh Antigravity models. The previous model list is unchanged.";
const PYTHON_SOCKS_REQUIRED = "python-socks is required to use a SOCKS proxy";

const INSTALLING_PHASES: ReadonlySet<ProviderInstallState["phase"]> = new Set([
  "downloading",
  "extracting",
  "verifying",
]);

/**
 * The managed runtime can only move to the release the installation offers, so any other
 * version is behind it, the same rule as the setup section's update button.
 */
function antigravityMaintenanceCapabilities(
  state: ProviderInstallState | undefined,
  run: ProviderMaintenanceManagedAction["run"],
  manualFallback?: ProviderMaintenanceCapabilities,
): ProviderMaintenanceCapabilities {
  if (state?.installedVersion == null) {
    return (
      manualFallback ??
      makeManualOnlyProviderMaintenanceCapabilities({
        provider: DRIVER,
        packageName: null,
      })
    );
  }
  const manual = makeManualOnlyProviderMaintenanceCapabilities({
    provider: DRIVER,
    packageName: null,
  });
  return {
    ...manual,
    latestVersion: state.version,
    compareVersions: (current, latest) => (current === latest ? 0 : -1),
    managedUpdate: { lockKey: `${DRIVER}-managed`, run },
  };
}

// The install state names the active runtime; the snapshot's version waits for the next probe.
function withVersionAdvisory(
  snapshot: ServerProvider,
  state: ProviderInstallState | undefined,
  run: ProviderMaintenanceManagedAction["run"],
): ServerProvider {
  if (state?.installedVersion == null || state.version === null) return snapshot;
  return {
    ...snapshot,
    versionAdvisory: createProviderVersionAdvisory({
      driver: DRIVER,
      currentVersion: state.installedVersion,
      latestVersion: state.version,
      checkedAt: snapshot.checkedAt,
      maintenanceCapabilities: antigravityMaintenanceCapabilities(state, run),
    }),
  };
}

// Keep upstream diagnostics in cause; only recognized, fixed text reaches clients.
function refreshFailureDetail(cause: unknown) {
  return isAcpRequestError(cause) &&
    cause.operation === "receive-response" &&
    isAcpErrorDetails(cause.data) &&
    cause.data.details.includes(PYTHON_SOCKS_REQUIRED)
    ? `${REFRESH_FAILED} Antigravity reported: ${PYTHON_SOCKS_REQUIRED}`
    : REFRESH_FAILED;
}

export type AntigravityDriverEnv =
  | AntigravityInstallation.AntigravityInstallation
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | Digest.Digest
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ModelCatalog.ModelCatalog
  | Path.Path
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderLatestVersions.ProviderLatestVersions;

export const AntigravityDriver: ProviderDriver<
  AntigravitySettings,
  AntigravityDriverEnv,
  AntigravityUsage.AntigravityUsage
> = {
  driverKind: DRIVER,
  metadata: { displayName: "Antigravity", supportsMultipleInstances: true },
  configSchema: AntigravitySettings,
  defaultConfig: () => decodeSettings({}),
  usage: AntigravityUsage.antigravityUsageReader,
  create: Effect.fn("AntigravityDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const digest = yield* Digest.Digest;
    const random = yield* SecureRandom.SecureRandom;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const host = yield* ProviderHost.ProviderHost;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const selfInvocation = yield* resolveSelfInvocation();
    const driverScope = yield* Effect.scope;
    const installation = yield* AntigravityInstallation.AntigravityInstallation;
    const loggers = yield* ProviderEventLoggers.ProviderEventLoggers;
    const modelCatalog = yield* ModelCatalog.ModelCatalog;
    const currentCatalog = modelCatalog.current(DRIVER);
    const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
    const settings = { ...config, enabled } satisfies AntigravitySettings;
    const auth: AntigravityAuthConfig = {
      authMethod: settings.authMethod,
      // The instance registry has already read a referenced key from its secret provider.
      apiKey: settingsSecretLiteral(settings.apiKey),
      gcpProject: settings.gcpProject,
      gcpLocation: settings.gcpLocation,
    };
    const authConfigIssue = antigravityAuthConfigIssue(auth);
    const processEnvironment = yield* mergeProviderInstanceEnvironment(environment);
    const agentEnvironment = yield* mergeAgentProviderEnvironment(environment);
    const userHome = resolveAntigravityUserHome(
      yield* HostProcess.Platform,
      processEnvironment,
      yield* HostProcess.HomeDirectory,
    );
    const directories = yield* resolveAntigravityInstanceDirectories(
      host.paths.stateDir,
      instanceId,
    ).pipe(
      Effect.provideService(Digest.Digest, digest),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER,
            instanceId,
            detail: "Could not resolve the Antigravity profile directory.",
            cause,
          }),
      ),
    );
    const profileDirectory = directories.profile;
    // Only a session reports whether agy offers Auto, so keep the last answer across restarts.
    const runtimeModesPath = path.join(profileDirectory, "t3-runtime-modes.json");
    const rememberedRuntimeModes = yield* fileSystem.readFileString(runtimeModesPath).pipe(
      Effect.map((contents) =>
        decodeRememberedRuntimeModes(contents).pipe(
          Option.filter((saved) => saved.authMethod === auth.authMethod),
          Option.map((saved) => saved.modes),
          Option.getOrUndefined,
        ),
      ),
      Effect.orElseSucceed(() => undefined),
    );
    const usageQuarantinePath = path.join(profileDirectory, "t3-usage-quarantine.json");
    const persistedQuarantine = yield* fileSystem.readFileString(usageQuarantinePath).pipe(
      Effect.map((contents) => Option.getOrNull(decodeUsageQuarantine(contents))),
      Effect.orElseSucceed(() => null),
    );
    const accountRestrictionPath = path.join(profileDirectory, "t3-account-restriction.json");
    const persistedRestricted = yield* fileSystem.readFileString(accountRestrictionPath).pipe(
      Effect.map((contents) =>
        decodeAccountRestriction(contents).pipe(
          Option.map((saved) => saved.restricted),
          Option.getOrElse(() => false),
        ),
      ),
      Effect.orElseSucceed(() => false),
    );
    // The health check does not run a PATH agy, so start from the version and commands last saved.
    const cachedStatus = yield* resolveProviderStatusCachePath({
      cacheDir: host.paths.providerStatusCacheDir,
      instanceId,
    }).pipe(
      Effect.flatMap(readProviderStatusCache),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    const rememberedMetadata =
      cachedStatus?.instanceId === instanceId &&
      cachedStatus.driver === DRIVER &&
      cachedStatus.auth.type === auth.authMethod
        ? { version: cachedStatus.version, slashCommands: cachedStatus.slashCommands }
        : undefined;
    for (const directory of [
      directories.runtimeTemp,
      path.join(profileDirectory, "antigravity-acp", "tmp"),
    ]) {
      const removeRetired = yield* retireAntigravityRuntimeTempDirs(directory).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
      yield* Effect.forkScoped(removeRetired);
    }
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER,
      instanceId,
    });
    const stampIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    // A custom executable path takes precedence over the managed runtime.
    const managedRuntimeState = installation.state.pipe(
      Effect.map((state) => (settings.binaryPath.trim() === "" ? state : undefined)),
    );
    const updateChecksEnabled = host.settings.get.pipe(
      Effect.map((current) => current.enableProviderUpdateChecks),
      Effect.orElseSucceed(() => true),
    );
    const updateManagedRuntime: ProviderMaintenanceManagedAction["run"] = Effect.fn(
      "AntigravityDriver.updateManagedRuntime",
    )(function* (onProgress) {
      const started = yield* installation.start;
      // Download progress repeats one state many times, so each phase reports once.
      const finished = yield* installation.changes.pipe(
        Stream.takeUntil(
          (state) =>
            state.operationId !== started.operationId || !INSTALLING_PHASES.has(state.phase),
        ),
        Stream.changesWith(
          (previous, next) => previous.phase === next.phase && previous.message === next.message,
        ),
        Stream.tap((state) =>
          state.message !== null && INSTALLING_PHASES.has(state.phase)
            ? onProgress(state.message)
            : Effect.void,
        ),
        Stream.runLast,
        Effect.map(Option.getOrElse(() => started)),
      );
      if (finished.phase !== "succeeded") {
        return yield* new AntigravityInstallation.AntigravityInstallationError({
          operation: "update",
          detail: finished.message ?? "Could not update the Antigravity runtime.",
        });
      }
    });
    const manualMaintenanceCapabilities = makeManualOnlyProviderMaintenanceCapabilities({
      provider: DRIVER,
      packageName: null,
      latestVersionCacheKey: "antigravity-cli-manifest",
      lookupLatestVersion: installation.lookupLatestVersion,
      ...(settings.binaryPath ? { installPath: settings.binaryPath } : {}),
    });
    const resolveMaintenance = managedRuntimeState.pipe(
      Effect.map((state) =>
        antigravityMaintenanceCapabilities(
          state,
          updateManagedRuntime,
          manualMaintenanceCapabilities,
        ),
      ),
    );
    const classifyModels = (draft: ServerProviderDraft) =>
      Effect.all([currentCatalog, managedRuntimeState, updateChecksEnabled]).pipe(
        Effect.map(([catalog, state, checksEnabled]) =>
          withVersionAdvisory(
            stampIdentity(ModelCatalog.applyModelCatalog(draft, catalog)),
            checksEnabled ? state : undefined,
            updateManagedRuntime,
          ),
        ),
      );

    const prepareSpawn = Effect.fn("AntigravityDriver.prepareSpawn")(function* (
      cwd: string,
      baseEnv: NodeJS.ProcessEnv,
      options?: { readonly isolateHelperProfile?: boolean },
    ): Effect.fn.Return<
      {
        readonly executable: AntigravityInstallation.AntigravityExecutable;
        readonly spawn: AcpSessionRuntime.AcpSpawnInput;
      },
      AcpErrors.AcpError | ProviderSetupError,
      Scope.Scope
    > {
      if (authConfigIssue !== null) {
        return yield* new ProviderSetupError({
          instanceId,
          operation: "configure",
          detail: authConfigIssue,
        });
      }
      const executable = yield* installation.acquire(settings.binaryPath, processEnvironment).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderSetupError({
              instanceId,
              operation: "resolve",
              detail: cause.detail,
              cause,
            }),
        ),
      );
      const baseProfile = yield* prepareAntigravityProfile({
        profileDirectory,
        baseEnv: processEnvironment,
        auth,
        userHome,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.mapError((cause) =>
          isNodeRuntimeUnavailableError(cause.cause)
            ? new ProviderSetupError({
                instanceId,
                operation: "start",
                detail: nodeRuntimeUnavailableMessage("Antigravity sign-in"),
                cause,
              })
            : cause,
        ),
      );
      const profile =
        options?.isolateHelperProfile === true
          ? yield* prepareAntigravityHelperProfile({ profile: baseProfile }).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
            )
          : baseProfile;
      return {
        executable,
        spawn: buildAntigravityAcpSpawnInput({
          installation: executable,
          profile,
          cwd,
          baseEnv,
          auth,
        }),
      };
    });

    const makeRuntime = Effect.fn("AntigravityDriver.makeRuntime")(function* (
      input: AntigravityAdapterV2RuntimeInput & { readonly isolateHelperProfile?: boolean },
    ): Effect.fn.Return<
      AcpSessionRuntime.AcpSessionRuntime["Service"],
      AcpErrors.AcpError | ProviderSetupError,
      Scope.Scope
    > {
      // `buildAntigravityAcpSpawnInput` sets `extendEnv: false`, so thread variables only reach the
      // agent's shell through `baseEnv`.
      const {
        processEnvironment: threadEnvironment,
        isolateHelperProfile,
        ...runtimeInput
      } = input;
      const { executable, spawn } = yield* prepareSpawn(
        runtimeInput.cwd,
        threadEnvironment === undefined
          ? agentEnvironment
          : { ...agentEnvironment, ...threadEnvironment },
        isolateHelperProfile === true ? { isolateHelperProfile: true } : undefined,
      );
      const runtime = yield* makeAntigravityAcpRuntime({
        ...runtimeInput,
        authMethod: auth.authMethod,
        childProcessSpawner: spawner,
        spawn,
      }).pipe(Effect.provideService(SecureRandom.SecureRandom, random));
      // A custom or PATH executable has no version until it answers initialize.
      const startCompatible = Effect.fn("AntigravityDriver.startCompatible")(function* () {
        const version = (yield* runtime.initialize()).agentInfo?.version;
        const advisory = version ? yield* installation.compatibility(version) : undefined;
        const action =
          executable.source === "managed"
            ? "Update it in Antigravity setup"
            : `Update the Antigravity executable at ${executable.executablePath}`;
        const refused = !version
          ? undefined
          : (brokenRuntimeError({ instanceId, name: "Antigravity", version, advisory, action }) ??
            (antigravityServesT3Code(version)
              ? undefined
              : new ProviderSetupError({
                  instanceId,
                  operation: "runtime",
                  detail: `Antigravity ${version} only serves allowlisted editors, not T4 Code. ${action} to ${OPEN_MODEL_ACCESS_RELEASE.join(".")} or newer, then retry.`,
                })));
        if (refused) {
          return yield* new AcpErrors.AcpTransportError({ detail: refused.detail, cause: refused });
        }
        return yield* runtime.start();
      });
      return {
        ...runtime,
        setMode: (modeId: string) =>
          runtime.getModeState.pipe(
            Effect.flatMap((modeState) =>
              runtime.setMode(antigravitySessionMode(modeId, modeState)),
            ),
          ),
        start: () =>
          startCompatible().pipe(
            Effect.tapError((cause): Effect.Effect<void> =>
              runtimeInput.onAuthorizationUrl === undefined &&
              isAntigravitySignInRequiredError(cause)
                ? provider.onAuthRequired
                : Effect.void,
            ),
          ),
      };
    });

    const makeDisposableRuntime = Effect.fn("AntigravityDriver.makeDisposableRuntime")(function* (
      input: Pick<AntigravityAcpRuntimeInput, "onAuthorizationUrl">,
    ) {
      const cwd = yield* fileSystem
        .makeTempDirectoryScoped({ prefix: "t3-antigravity-setup-" })
        .pipe(
          Effect.mapError(
            () =>
              new ProviderSetupError({
                instanceId,
                operation: "start",
                detail: "Could not create an Antigravity setup workspace.",
              }),
          ),
        );
      let sessionId: string | undefined;
      yield* Effect.addFinalizer(() =>
        removeAntigravitySessionFiles({
          profileDirectory,
          sessionId,
          cwd,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        ),
      );
      const runtime = yield* makeRuntime({
        cwd,
        mcpServers: [],
        ...(input.onAuthorizationUrl ? { onAuthorizationUrl: input.onAuthorizationUrl } : {}),
      });
      return {
        ...runtime,
        start: () =>
          runtime.start().pipe(
            Effect.tap((started) =>
              Effect.sync(() => {
                sessionId = started.sessionId;
              }),
            ),
          ),
      };
    });

    // The agy CLI ignores T3's browser helper during ACP `authenticate`, so Google sign-in runs its
    // remote-friendly `--login`, which stores the sign-in where the ACP process reads it.
    const codeLogin = Effect.fn("AntigravityDriver.codeLogin")(function* (input: {
      readonly onAuthorizationUrl: (url: string) => Effect.Effect<void, AcpErrors.AcpError>;
    }) {
      if (auth.authMethod !== "oauth-personal") return undefined;
      const cwd = yield* fileSystem
        .makeTempDirectoryScoped({ prefix: "t3-antigravity-login-" })
        .pipe(
          Effect.mapError(
            () =>
              new ProviderSetupError({
                instanceId,
                operation: "start",
                detail: "Could not create an Antigravity setup workspace.",
              }),
          ),
        );
      const { spawn } = yield* prepareSpawn(cwd, processEnvironment);
      const failed = (detail: string, cause?: unknown) =>
        new ProviderSetupError({ instanceId, operation: "start", detail, cause });
      // Without a display it prints the link only, instead of opening a browser on this machine.
      const { DISPLAY: _display, WAYLAND_DISPLAY: _wayland, ...spawnEnv } = spawn.env ?? {};
      // Store the new sign-in in this profile's file; later sessions force file storage once it exists.
      const env = { ...spawnEnv, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" };
      const child = yield* spawner
        .spawn(
          ChildProcess.make(spawn.command, [...spawn.args, "--login"], {
            cwd,
            env,
            extendEnv: false,
            shell: false,
          }),
        )
        .pipe(Effect.mapError((cause) => failed("Could not start Antigravity sign-in.", cause)));
      const code = yield* Deferred.make<string>();
      yield* Stream.fromEffect(Deferred.await(code)).pipe(
        Stream.map((response) => `${response}\n`),
        Stream.encodeText,
        Stream.run(child.stdin),
        Effect.ignore,
        Effect.forkScoped,
      );
      const output = yield* child.stdout.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.map((line) => line.trim()),
        Stream.runForEach((line) =>
          line.startsWith("https://accounts.google.com/")
            ? input.onAuthorizationUrl(line)
            : Effect.void,
        ),
        Effect.forkScoped,
      );
      yield* Stream.runDrain(child.stderr).pipe(Effect.ignore, Effect.forkScoped);
      return {
        submit: (response: string) => Deferred.succeed(code, response).pipe(Effect.asVoid),
        completed: Effect.gen(function* () {
          // Stdout closes when the process exits, or this fails first on an unusable link.
          yield* Fiber.join(output).pipe(
            Effect.mapError((cause) =>
              failed("Antigravity returned an invalid Google sign-in link.", cause),
            ),
          );
          const exitCode = yield* child.exitCode.pipe(
            Effect.mapError((cause) => failed("Antigravity sign-in stopped unexpectedly.", cause)),
          );
          if (Number(exitCode) !== 0) {
            return yield* failed(
              "Antigravity could not finish Google sign-in. Start sign-in again.",
            );
          }
        }),
      };
    });

    const publishCatalog = Effect.fn("AntigravityDriver.publishCatalog")(function* (
      started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
      runtime: Pick<
        AcpSessionRuntime.AcpSessionRuntime["Service"],
        "getEvents" | "drainEvents" | "setModel"
      >,
    ) {
      yield* provider.onSessionStarted(started);
      yield* authFlow.onSignedInElsewhere;
      yield* Stream.runForEach(runtime.getEvents(), (event) => {
        if (event._tag === "EventStreamBarrier") {
          return Deferred.succeed(event.acknowledge, undefined).pipe(Effect.asVoid);
        }
        if (event._tag === "ConfigOptionsUpdated") {
          return provider.onConfigOptionsUpdated(event.configOptions);
        }
        return event._tag === "AvailableCommandsUpdated"
          ? provider.onAvailableCommands(event.availableCommands)
          : Effect.void;
      }).pipe(Effect.forkScoped);
      // Thinking levels differ per model and are reported only for the selected one.
      const configOptions = started.sessionSetupResult.configOptions ?? [];
      const current = configOptions.find((option) => option.id === "model")?.currentValue;
      if (antigravityThinkingConfig(configOptions) !== undefined && typeof current === "string") {
        for (const model of [...antigravityModelOptions(configOptions), { value: current }]) {
          yield* runtime.setModel(model.value).pipe(Effect.ignore);
        }
      }
      yield* runtime.drainEvents;
    }, Effect.scoped);

    const authFlow: AntigravityAuth = yield* makeAntigravityAuth({
      instanceId,
      makeRuntime: makeDisposableRuntime,
      // A new sign-in may be another account; drop any in-flight quota read first.
      onAuthenticated: (started, runtime) =>
        Effect.suspend(() => provider.onSignedIn).pipe(
          Effect.andThen(publishCatalog(started, runtime)),
        ),
      onSignedOut: Effect.suspend(() => provider.onSignedOut),
      usesBrowser: antigravityAuthUsesBrowser(auth.authMethod),
      codeLogin,
    });

    // The probe must not spawn. The agent is a PyInstaller one-file bundle
    // that unpacks about 1 GB per launch, and the health check runs every
    // minute.
    const probe = Effect.gen(function* () {
      yield* modelCatalog.refreshInBackground;
      if (authConfigIssue !== null) {
        return yield* new ProviderSetupError({
          instanceId,
          operation: "configure",
          detail: authConfigIssue,
        });
      }
      // Rate-limited and gated on the update-checks setting inside the installation. Runs before
      // resolution, so a runtime this release refuses is still offered its update.
      if ((yield* managedRuntimeState)?.installedVersion != null) {
        yield* Effect.forkIn(installation.checkForUpdate, driverScope);
      }
      const executable = yield* installation.resolve(settings.binaryPath, processEnvironment).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderSetupError({
              instanceId,
              operation: "resolve",
              detail: cause.detail,
              cause,
            }),
        ),
      );
      return {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: true, embeddedContext: true },
          sessionCapabilities: { list: {}, resume: {} },
        },
        authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
        agentInfo: {
          name: "antigravity-acp",
          title: "Google Antigravity",
          version: executable.version ?? "unknown",
        },
      };
    });

    const prepareCliUsageSpawn = Effect.gen(function* () {
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-antigravity-usage-",
      });
      const executable = yield* installation.acquire(settings.binaryPath, processEnvironment);
      const profile = yield* prepareAntigravityProfile({
        profileDirectory,
        baseEnv: processEnvironment,
        auth,
        userHome,
        tempDirectory: directories.runtimeTemp,
        skipBrowserPreflight: true,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      yield* prepareAntigravityCliUsageWorkspace(cwd, profile.platform).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
      const runtimeTempDirectory = yield* Effect.acquireRelease(
        fileSystem.makeTempDirectory({ directory: profile.tempDirectory, prefix: "usage-" }),
        (directory) =>
          fileSystem
            .remove(directory, { recursive: true, force: true })
            .pipe(
              Effect.catch(() =>
                Effect.logWarning("Could not remove an Antigravity usage temp directory."),
              ),
            ),
      );
      return {
        ...buildAntigravityCliUsageSpawnInput({
          installation: executable,
          profile,
          cwd,
          baseEnv: agentEnvironment,
          auth,
          runtimeTempDirectory,
        }),
        version: executable.version,
      };
    });
    const persistUsageQuarantine = (quarantine: AntigravityCliUsageQuarantine | null) =>
      (quarantine === null
        ? fileSystem.remove(usageQuarantinePath, { force: true })
        : writeFileStringAtomically({
            filePath: usageQuarantinePath,
            contents: encodeUsageQuarantine(quarantine),
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          )
      ).pipe(Effect.catch(() => Effect.logWarning("Could not save Antigravity quota quarantine.")));
    const persistAccountRestriction = (restricted: boolean) =>
      (restricted
        ? writeFileStringAtomically({
            filePath: accountRestrictionPath,
            contents: encodeAccountRestriction({ restricted: true }),
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          )
        : fileSystem.remove(accountRestrictionPath, { force: true })
      ).pipe(
        Effect.catch(() => Effect.logWarning("Could not save Antigravity restriction state.")),
      );
    const usage = yield* makeAntigravityCliUsageProbe({
      usageProbeMode: settings.usageProbeMode,
      usageProbeIntervalMinutes: settings.usageProbeIntervalMinutes,
      authMethod: auth.authMethod,
      prepareSpawn: prepareCliUsageSpawn,
      withProcess: authFlow.withProcess,
      persistedQuarantine,
      persistQuarantine: persistUsageQuarantine,
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
    const provider = yield* makeAntigravityProvider(settings, {
      environment: processEnvironment,
      stampIdentity: classifyModels,
      resolveMaintenance,
      snapshotInputChanges: Stream.merge(
        installation.changes.pipe(
          Stream.changesWith(
            (previous, next) =>
              previous.version === next.version &&
              previous.installedVersion === next.installedVersion,
          ),
        ),
        host.settings.changes.pipe(
          Stream.map((current) => current.enableProviderUpdateChecks),
          Stream.changes,
          Stream.tap((checksEnabled) =>
            checksEnabled
              ? managedRuntimeState.pipe(
                  Effect.flatMap((state) =>
                    state?.installedVersion != null
                      ? Effect.forkIn(installation.checkForUpdate, driverScope)
                      : Effect.void,
                  ),
                )
              : Effect.void,
          ),
        ),
      ),
      probe,
      probeUsage: usage.probe,
      clearUsage: usage.clear,
      quarantineUsage: usage.quarantineSuspended,
      persistedRestricted,
      persistRestricted: persistAccountRestriction,
      enrichVersionAdvisory: (snapshot) =>
        Effect.all([managedRuntimeState, updateChecksEnabled]).pipe(
          Effect.flatMap(([state, checksEnabled]) =>
            state?.installedVersion != null
              ? Effect.succeed(snapshot)
              : enrichProviderSnapshotWithVersionAdvisory(snapshot, manualMaintenanceCapabilities, {
                  enableProviderUpdateChecks: checksEnabled,
                }),
          ),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
        ),
      auth: { type: auth.authMethod, label: antigravityAuthLabel(auth.authMethod) },
      ...(rememberedRuntimeModes ? { rememberedRuntimeModes } : {}),
      rememberRuntimeModes: (modes) =>
        writeFileStringAtomically({
          filePath: runtimeModesPath,
          contents: encodeRememberedRuntimeModes({ authMethod: auth.authMethod, modes }),
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.catch(() => Effect.logWarning("Could not save Antigravity permission modes.")),
        ),
      ...(rememberedMetadata ? { rememberedMetadata } : {}),
      supportsTextGeneration: isAntigravityTextGenerationAvailable(profileDirectory, {
        ignoreMcpConfig: true,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.orElseSucceed(() => false),
      ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER,
            instanceId,
            detail: "Could not prepare the Antigravity provider status.",
            cause,
          }),
      ),
    );
    const defaultModel = currentCatalog.pipe(Effect.map((catalog) => catalog?.defaultChatModel));
    const isolatedHelperOptions = {
      profileDirectory,
      ignoreProfileMcpConfig: true,
      defaultModel,
      withProcess: authFlow.withProcess,
      makeRuntime: Effect.fn("AntigravityDriver.makeHelperRuntime")(function* (cwd: string) {
        if (yield* provider.isRestricted) {
          return yield* new ProviderSetupError({
            instanceId,
            operation: "start",
            detail:
              "Antigravity helper requests are paused because Google restricted this account.",
          });
        }
        return yield* makeRuntime({
          cwd,
          mcpServers: [],
          isolateHelperProfile: true,
        });
      }),
    };
    const samplePromptSuggestion =
      yield* makeAntigravityPromptSuggestionSampler(isolatedHelperOptions);
    const orchestrationAdapter = yield* makeAntigravityAdapterV2({
      instanceId,
      selfInvocation,
      makeRuntime,
      withProcess: authFlow.withProcess,
      defaultModel,
      samplePromptSuggestion,
      onAccountRestricted: () => provider.onAccountRestricted,
      supportsNativeGoals: provider.snapshot.getSnapshot.pipe(
        Effect.map(
          (snapshot) => snapshot.slashCommands?.some((command) => command.name === "goal") === true,
        ),
      ),
      profileDirectory,
      onSessionStarted: (started, cwd) =>
        provider.onSessionStarted(started, cwd).pipe(Effect.andThen(authFlow.onSignedInElsewhere)),
      onSessionEvent: (event, cwd) => {
        if (event._tag === "ConfigOptionsUpdated") {
          return provider.onConfigOptionsUpdated(event.configOptions);
        }
        return event._tag === "AvailableCommandsUpdated"
          ? provider.onAvailableCommands(event.availableCommands, cwd)
          : Effect.void;
      },
      continuationRequests,
      nativeLogging: (threadId) =>
        makeNativeLogger({
          nativeEventLogger: loggers.native,
          provider: DRIVER,
          threadId,
        }),
    });
    const textGeneration = yield* makeAntigravityTextGeneration(isolatedHelperOptions);

    const refreshModels = Effect.fn("AntigravityDriver.refreshModels")(
      function* () {
        yield* provider.clearAccountRestriction;
        const processScope = yield* Scope.make();
        yield* Effect.addFinalizer((exit) => Scope.close(processScope, exit));
        yield* authFlow
          .withProcess(
            Scope.close(processScope, Exit.void),
            Effect.gen(function* () {
              const runtime = yield* makeDisposableRuntime({});
              const started = yield* runtime.start();
              yield* publishCatalog(started, runtime);
            }),
          )
          .pipe(Effect.provideService(Scope.Scope, processScope));
      },
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: "90 seconds",
        orElse: () =>
          Effect.fail(
            new ProviderDriverError({
              driver: DRIVER,
              instanceId,
              detail: "Antigravity model refresh timed out. Try again or check Google sign-in.",
            }),
          ),
      }),
      Effect.tapError((cause) =>
        isAntigravitySignInRequiredError(cause) ? provider.onAuthRequired : Effect.void,
      ),
      Effect.mapError((cause) =>
        cause._tag === "ProviderDriverError"
          ? cause
          : new ProviderDriverError({
              driver: DRIVER,
              instanceId,
              detail: isAntigravitySignInRequiredError(cause)
                ? "Sign in to Antigravity in provider settings before refreshing models."
                : cause._tag === "ProviderSetupError" &&
                    (cause.operation === "configure" ||
                      cause.operation === "resolve" ||
                      cause.operation === "start")
                  ? cause.detail
                  : cause._tag === "AcpTransportError" &&
                      isProviderSetupError(cause.cause) &&
                      cause.cause.operation === "runtime"
                    ? cause.cause.detail
                    : refreshFailureDetail(cause),
              cause,
            }),
      ),
    );

    return {
      instanceId,
      driverKind: DRIVER,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot: provider.snapshot,
      snapshotForCwd: (cwd) =>
        !enabled
          ? provider.snapshot.getSnapshot
          : discoverAntigravitySkills({ cwd, userHome, profileDirectory }).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
              Effect.flatMap((skills) => provider.snapshotForCwd(cwd, skills)),
              Effect.mapError(
                (cause) =>
                  new ProviderDriverError({
                    driver: DRIVER,
                    instanceId,
                    detail: "Could not read Antigravity workspace skills.",
                    cause,
                  }),
              ),
            ),
      orchestrationAdapter,
      textGeneration,
      auth: authFlow.controller,
      invalidateCaches: installation.invalidateUpdateCheck,
      invalidateVersionCaches: installation.invalidateUpdateCheck,
      refreshModels,
      refreshUsageLimits: () => provider.refreshUsage(),
    } satisfies ProviderInstance;
  }),
};
