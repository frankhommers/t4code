import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_AUTO_UPDATE_SETTINGS,
  ServerSelfUpdateError,
  type ServerSelfUpdateInput,
  type ServerSelfUpdateOutcome,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as NpmRelease from "./npmRelease.ts";
import {
  evaluateAutoUpdateApply,
  fetchNpmReleaseForAutoUpdate,
  resolveAutoUpdateReleaseSpec,
  runServerAutoUpdater,
  type PersistedAutoUpdateState,
  type ServerAutoUpdateActivitySnapshot,
  type ServerAutoUpdaterRuntimeSettings,
} from "./ServerAutoUpdater.ts";
import {
  formatServerAutoUpdateOneLine,
  readServerAutoUpdateFromSettingsFile,
  resolveEffectiveServerAutoUpdateSettings,
  SERVER_AUTO_UPDATE_DEFER_TERMINALS_ENV,
  SERVER_AUTO_UPDATE_IDLE_MINUTES_ENV,
  SERVER_AUTO_UPDATE_INTERVAL_MINUTES_ENV,
  SERVER_AUTO_UPDATE_MODE_ENV,
  updateServerAutoUpdateInSettingsFile,
} from "./serverAutoUpdateConfig.ts";

const IDLE_ACTIVITY: ServerAutoUpdateActivitySnapshot = {
  hasActiveWork: false,
  hasBlockingUserRequests: false,
  hasActiveTerminalSubprocess: false,
};

describe("evaluateAutoUpdateApply", () => {
  const baseSettings = DEFAULT_SERVER_AUTO_UPDATE_SETTINGS;
  const sixHoursMs = 6 * 60 * 60_000;

  it("returns none when mode is off", () => {
    const decision = evaluateAutoUpdateApply({
      settings: { ...baseSettings, mode: "off" },
      continueThreadsAfterServerUpdate: true,
      activity: IDLE_ACTIVITY,
      idleSinceMs: 0,
      stagedAtMs: 0,
      nowMs: 10 * 60_000,
      autoGraceDeadlineMs: sixHoursMs,
    });
    assert.deepEqual(decision, { action: "none" });
  });

  it("waits for continuous idle delay then applies in idle mode", () => {
    const first = evaluateAutoUpdateApply({
      settings: { ...baseSettings, mode: "idle", idleDelayMinutes: 5 },
      continueThreadsAfterServerUpdate: false,
      activity: IDLE_ACTIVITY,
      idleSinceMs: null,
      stagedAtMs: 1_000,
      nowMs: 1_000,
      autoGraceDeadlineMs: sixHoursMs,
    });
    assert.deepEqual(first, { action: "wait_idle", idleSinceMs: 1_000 });

    const beforeWindow = evaluateAutoUpdateApply({
      settings: { ...baseSettings, mode: "idle", idleDelayMinutes: 5 },
      continueThreadsAfterServerUpdate: false,
      activity: IDLE_ACTIVITY,
      idleSinceMs: 1_000,
      stagedAtMs: 1_000,
      nowMs: 1_000 + 4 * 60_000,
      autoGraceDeadlineMs: sixHoursMs,
    });
    assert.deepEqual(beforeWindow, { action: "wait_idle", idleSinceMs: 1_000 });

    const ready = evaluateAutoUpdateApply({
      settings: { ...baseSettings, mode: "idle", idleDelayMinutes: 5 },
      continueThreadsAfterServerUpdate: false,
      activity: IDLE_ACTIVITY,
      idleSinceMs: 1_000,
      stagedAtMs: 1_000,
      nowMs: 1_000 + 5 * 60_000,
      autoGraceDeadlineMs: sixHoursMs,
    });
    assert.deepEqual(ready, { action: "apply", reason: "idle" });
  });

  it("defers while terminal subprocesses are active when configured, and ignores them when disabled", () => {
    const busyTerminal: ServerAutoUpdateActivitySnapshot = {
      hasActiveWork: false,
      hasBlockingUserRequests: false,
      hasActiveTerminalSubprocess: true,
    };
    assert.deepEqual(
      evaluateAutoUpdateApply({
        settings: { ...baseSettings, mode: "idle", deferWhileTerminalsActive: true },
        continueThreadsAfterServerUpdate: true,
        activity: busyTerminal,
        idleSinceMs: 0,
        stagedAtMs: 0,
        nowMs: sixHoursMs + 1,
        autoGraceDeadlineMs: sixHoursMs,
      }),
      { action: "busy", reason: "active_terminal" },
    );
    assert.deepEqual(
      evaluateAutoUpdateApply({
        settings: { ...baseSettings, mode: "idle", deferWhileTerminalsActive: false },
        continueThreadsAfterServerUpdate: false,
        activity: busyTerminal,
        idleSinceMs: 0,
        stagedAtMs: 0,
        nowMs: 5 * 60_000,
        autoGraceDeadlineMs: sixHoursMs,
      }),
      { action: "apply", reason: "idle" },
    );
  });

  it("never interrupts blocking user requests even in auto mode past grace deadline", () => {
    const decision = evaluateAutoUpdateApply({
      settings: { ...baseSettings, mode: "auto" },
      continueThreadsAfterServerUpdate: true,
      activity: {
        hasActiveWork: true,
        hasBlockingUserRequests: true,
        hasActiveTerminalSubprocess: false,
      },
      idleSinceMs: null,
      stagedAtMs: 0,
      nowMs: sixHoursMs * 2,
      autoGraceDeadlineMs: sixHoursMs,
    });
    assert.deepEqual(decision, { action: "busy", reason: "blocking_request" });
  });

  it("applies after grace deadline in auto mode only when continueThreadsAfterServerUpdate is enabled", () => {
    const activeWork: ServerAutoUpdateActivitySnapshot = {
      hasActiveWork: true,
      hasBlockingUserRequests: false,
      hasActiveTerminalSubprocess: false,
    };
    assert.deepEqual(
      evaluateAutoUpdateApply({
        settings: { ...baseSettings, mode: "auto" },
        continueThreadsAfterServerUpdate: false,
        activity: activeWork,
        idleSinceMs: null,
        stagedAtMs: 0,
        nowMs: sixHoursMs,
        autoGraceDeadlineMs: sixHoursMs,
      }),
      { action: "busy", reason: "active_work" },
    );
    assert.deepEqual(
      evaluateAutoUpdateApply({
        settings: { ...baseSettings, mode: "auto" },
        continueThreadsAfterServerUpdate: true,
        activity: activeWork,
        idleSinceMs: null,
        stagedAtMs: 0,
        nowMs: sixHoursMs,
        autoGraceDeadlineMs: sixHoursMs,
      }),
      { action: "apply", reason: "grace_deadline" },
    );
  });
});

describe("serverAutoUpdateConfig", () => {
  it("resolves valid environment overrides and ignores invalid ones", () => {
    const resolved = resolveEffectiveServerAutoUpdateSettings(DEFAULT_SERVER_AUTO_UPDATE_SETTINGS, {
      [SERVER_AUTO_UPDATE_MODE_ENV]: "auto",
      [SERVER_AUTO_UPDATE_INTERVAL_MINUTES_ENV]: "30",
      [SERVER_AUTO_UPDATE_IDLE_MINUTES_ENV]: "10",
      [SERVER_AUTO_UPDATE_DEFER_TERMINALS_ENV]: "false",
    });
    assert.deepEqual(resolved.effective, {
      mode: "auto",
      checkIntervalMinutes: 30,
      idleDelayMinutes: 10,
      deferWhileTerminalsActive: false,
    });
    assert.equal(resolved.overrides.length, 4);
    assert.include(formatServerAutoUpdateOneLine(resolved), "auto · check every 30m · idle 10m");

    const invalid = resolveEffectiveServerAutoUpdateSettings(DEFAULT_SERVER_AUTO_UPDATE_SETTINGS, {
      [SERVER_AUTO_UPDATE_MODE_ENV]: "invalid",
      [SERVER_AUTO_UPDATE_INTERVAL_MINUTES_ENV]: "1",
      [SERVER_AUTO_UPDATE_IDLE_MINUTES_ENV]: "9999",
      [SERVER_AUTO_UPDATE_DEFER_TERMINALS_ENV]: "maybe",
    });
    assert.deepEqual(invalid.effective, DEFAULT_SERVER_AUTO_UPDATE_SETTINGS);
    assert.deepEqual(invalid.overrides, []);
  });

  it.effect("reads and patches serverAutoUpdate in settings.json while preserving other keys", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t4-auto-update-cfg-" });
      const settingsPath = path.join(dir, "settings.json");

      yield* fs.writeFileString(
        settingsPath,
        JSON.stringify({ customKey: "keep-me", continueThreadsAfterServerUpdate: false }, null, 2),
      );

      assert.deepEqual(
        yield* readServerAutoUpdateFromSettingsFile(settingsPath),
        DEFAULT_SERVER_AUTO_UPDATE_SETTINGS,
      );

      const updated = yield* updateServerAutoUpdateInSettingsFile(settingsPath, {
        mode: "auto",
        checkIntervalMinutes: 20,
        idleDelayMinutes: 3,
        deferWhileTerminalsActive: false,
      });
      assert.deepEqual(updated, {
        mode: "auto",
        checkIntervalMinutes: 20,
        idleDelayMinutes: 3,
        deferWhileTerminalsActive: false,
      });

      const raw = JSON.parse(yield* fs.readFileString(settingsPath)) as Record<string, unknown>;
      assert.equal(raw["customKey"], "keep-me");
      assert.equal(raw["continueThreadsAfterServerUpdate"], false);
      assert.deepEqual(raw["serverAutoUpdate"], updated);
    }).pipe(
      Effect.provide(NodeServices.layer),
      Effect.provideService(HostProcess.Platform, "linux"),
    ),
  );
});

describe("runServerAutoUpdater", () => {
  it.effect("does nothing when server capability is not boot-service", () =>
    Effect.gen(function* () {
      let checks = 0;
      yield* runServerAutoUpdater({
        currentVersion: "0.1.13-t4.23",
        capability: "desktop-managed",
        getSettings: Effect.succeed({
          serverAutoUpdate: DEFAULT_SERVER_AUTO_UPDATE_SETTINGS,
          continueThreadsAfterServerUpdate: true,
        }),
        settingsChanges: Stream.empty,
        checkLatestVersion: () =>
          Effect.sync(() => {
            checks += 1;
            return { version: "0.1.13-t4.25" };
          }),
        stageUpdate: () => Effect.die("unexpected stage"),
        applyUpdate: () => Effect.die("unexpected apply"),
        readActivity: Effect.succeed(IDLE_ACTIVITY),
        readInitialUpdateOutcome: Effect.undefined,
        isManagedUpdateRefused: () => undefined,
        readPersistedState: Effect.succeed({
          blockedVersion: null,
          blockedReason: null,
          blockedAt: null,
        }),
        writePersistedState: () => Effect.void,
      });
      assert.equal(checks, 0);
    }),
  );

  it.effect("stages a newer release and applies only after continuous idle window", () =>
    Effect.gen(function* () {
      const stagedInputs: Array<ServerSelfUpdateInput> = [];
      const appliedInputs: Array<ServerSelfUpdateInput> = [];
      const activityRef = yield* Ref.make<ServerAutoUpdateActivitySnapshot>({
        hasActiveWork: true,
        hasBlockingUserRequests: false,
        hasActiveTerminalSubprocess: false,
      });
      const stagedSignal = yield* Deferred.make<void>();
      const appliedSignal = yield* Deferred.make<void>();

      const fiber = yield* runServerAutoUpdater({
        currentVersion: "0.1.13-t4.23",
        capability: "boot-service",
        getSettings: Effect.succeed({
          serverAutoUpdate: {
            mode: "idle",
            checkIntervalMinutes: 60,
            idleDelayMinutes: 5,
            deferWhileTerminalsActive: true,
          },
          continueThreadsAfterServerUpdate: true,
        }),
        settingsChanges: Stream.empty,
        checkLatestVersion: () => Effect.succeed({ version: "0.1.13-t4.25" }),
        stageUpdate: (input) =>
          Effect.sync(() => {
            stagedInputs.push(input);
            return { targetVersion: input.targetVersion, method: "boot-service" as const };
          }).pipe(Effect.tap(() => Deferred.succeed(stagedSignal, undefined))),
        applyUpdate: (input) =>
          Effect.sync(() => {
            appliedInputs.push(input);
            return {
              targetVersion: input.targetVersion,
              method: "boot-service" as const,
              updateId: "upd-1",
            };
          }).pipe(Effect.tap(() => Deferred.succeed(appliedSignal, undefined))),
        readActivity: Ref.get(activityRef),
        readInitialUpdateOutcome: Effect.undefined,
        isManagedUpdateRefused: () => undefined,
        readPersistedState: Effect.succeed({
          blockedVersion: null,
          blockedReason: null,
          blockedAt: null,
        }),
        writePersistedState: () => Effect.void,
        startupDelay: Duration.minutes(1),
        startupJitterMs: 0,
        idlePollInterval: Duration.minutes(1),
      }).pipe(Effect.forkScoped);

      yield* TestClock.adjust(Duration.minutes(1));
      yield* Deferred.await(stagedSignal);
      assert.equal(stagedInputs.length, 1);
      assert.equal(stagedInputs[0]?.targetVersion, "0.1.13-t4.25");
      assert.equal(stagedInputs[0]?.stageOnly, true);
      assert.equal(appliedInputs.length, 0);

      // Become idle, advance 4 minutes (still under 5m idle window), then become busy again.
      yield* Ref.set(activityRef, IDLE_ACTIVITY);
      yield* TestClock.adjust(Duration.minutes(4));
      assert.equal(appliedInputs.length, 0);

      yield* Ref.set(activityRef, {
        hasActiveWork: false,
        hasBlockingUserRequests: false,
        hasActiveTerminalSubprocess: true,
      });
      yield* TestClock.adjust(Duration.minutes(2));
      assert.equal(appliedInputs.length, 0);

      // Become idle for full 5+ minutes -> applies update and exits loop.
      yield* Ref.set(activityRef, IDLE_ACTIVITY);
      yield* TestClock.adjust(Duration.minutes(6));
      yield* Deferred.await(appliedSignal);
      yield* Fiber.join(fiber);

      assert.equal(appliedInputs.length, 1);
      assert.equal(appliedInputs[0]?.targetVersion, "0.1.13-t4.25");
    }),
  );

  it.effect("blocks a previously rolled-back version until a newer release is published", () =>
    Effect.gen(function* () {
      let persisted: PersistedAutoUpdateState = {
        blockedVersion: null,
        blockedReason: null,
        blockedAt: null,
      };
      const latestRef = yield* Ref.make("0.1.13-t4.25");
      const stagedVersions: Array<string> = [];
      const appliedSignal = yield* Deferred.make<void>();
      const failedOutcome: ServerSelfUpdateOutcome = {
        id: "upd-bad",
        status: "failed",
        fromVersion: "0.1.13-t4.23",
        targetVersion: "0.1.13-t4.25",
        reason: "trial timed out",
      };

      const fiber = yield* runServerAutoUpdater({
        currentVersion: "0.1.13-t4.23",
        capability: "boot-service",
        getSettings: Effect.succeed({
          serverAutoUpdate: {
            mode: "idle",
            checkIntervalMinutes: 10,
            idleDelayMinutes: 1,
            deferWhileTerminalsActive: true,
          },
          continueThreadsAfterServerUpdate: true,
        }),
        settingsChanges: Stream.empty,
        checkLatestVersion: () => Ref.get(latestRef).pipe(Effect.map((version) => ({ version }))),
        stageUpdate: (input) =>
          Effect.sync(() => {
            stagedVersions.push(input.targetVersion);
            return { targetVersion: input.targetVersion, method: "boot-service" as const };
          }),
        applyUpdate: (input) =>
          Effect.sync(() => ({
            targetVersion: input.targetVersion,
            method: "boot-service" as const,
            updateId: "upd-26",
          })).pipe(Effect.tap(() => Deferred.succeed(appliedSignal, undefined))),
        readActivity: Effect.succeed(IDLE_ACTIVITY),
        readInitialUpdateOutcome: Effect.succeed(failedOutcome),
        isManagedUpdateRefused: () => undefined,
        readPersistedState: Effect.sync(() => persisted),
        writePersistedState: (next) =>
          Effect.sync(() => {
            persisted = next;
          }),
        startupDelay: Duration.minutes(1),
        startupJitterMs: 0,
        idlePollInterval: Duration.seconds(30),
      }).pipe(Effect.forkScoped);

      // First check sees rolled-back 0.1.13-t4.25 -> must NOT stage it.
      yield* TestClock.adjust(Duration.minutes(1));
      assert.equal(persisted.blockedVersion, "0.1.13-t4.25");
      assert.deepEqual(stagedVersions, []);

      // Newer release 0.1.13-t4.26 publishes -> next check stages and applies it.
      yield* Ref.set(latestRef, "0.1.13-t4.26");
      yield* TestClock.adjust(Duration.minutes(12));
      yield* Deferred.await(appliedSignal);
      yield* Fiber.join(fiber);

      assert.deepEqual(stagedVersions, ["0.1.13-t4.26"]);
    }),
  );

  it.effect("wakes immediately when settings change from off to idle", () =>
    Effect.gen(function* () {
      const settingsRef = yield* Ref.make<ServerAutoUpdaterRuntimeSettings>({
        serverAutoUpdate: {
          ...DEFAULT_SERVER_AUTO_UPDATE_SETTINGS,
          mode: "off",
          idleDelayMinutes: 1,
        },
        continueThreadsAfterServerUpdate: true,
      });
      const changesQueue = yield* Queue.unbounded<ServerAutoUpdaterRuntimeSettings>();
      const appliedSignal = yield* Deferred.make<void>();
      let checks = 0;

      const fiber = yield* runServerAutoUpdater({
        currentVersion: "0.1.13-t4.23",
        capability: "boot-service",
        getSettings: Ref.get(settingsRef),
        settingsChanges: Stream.fromQueue(changesQueue),
        checkLatestVersion: () =>
          Effect.sync(() => {
            checks += 1;
            return { version: "0.1.13-t4.25" };
          }),
        stageUpdate: (input) =>
          Effect.succeed({ targetVersion: input.targetVersion, method: "boot-service" as const }),
        applyUpdate: (input) =>
          Effect.succeed({
            targetVersion: input.targetVersion,
            method: "boot-service" as const,
            updateId: "upd-wake",
          }).pipe(Effect.tap(() => Deferred.succeed(appliedSignal, undefined))),
        readActivity: Effect.succeed(IDLE_ACTIVITY),
        readInitialUpdateOutcome: Effect.undefined,
        isManagedUpdateRefused: () => undefined,
        readPersistedState: Effect.succeed({
          blockedVersion: null,
          blockedReason: null,
          blockedAt: null,
        }),
        writePersistedState: () => Effect.void,
        startupDelay: Duration.seconds(1),
        startupJitterMs: 0,
        idlePollInterval: Duration.seconds(30),
      }).pipe(Effect.forkScoped);

      yield* TestClock.adjust(Duration.minutes(10));
      assert.equal(checks, 0);

      const enabled: ServerAutoUpdaterRuntimeSettings = {
        serverAutoUpdate: {
          ...DEFAULT_SERVER_AUTO_UPDATE_SETTINGS,
          mode: "idle",
          idleDelayMinutes: 1,
        },
        continueThreadsAfterServerUpdate: true,
      };
      yield* Ref.set(settingsRef, enabled);
      yield* Queue.offer(changesQueue, enabled);
      yield* TestClock.adjust(Duration.minutes(2));
      yield* Deferred.await(appliedSignal);
      yield* Fiber.join(fiber);

      assert.equal(checks, 1);
    }),
  );

  it.effect("backs off staging the same version after a stage failure", () =>
    Effect.gen(function* () {
      let stageAttempts = 0;
      const fiber = yield* runServerAutoUpdater({
        currentVersion: "0.1.13-t4.23",
        capability: "boot-service",
        getSettings: Effect.succeed({
          serverAutoUpdate: {
            mode: "idle",
            checkIntervalMinutes: 10,
            idleDelayMinutes: 1,
            deferWhileTerminalsActive: true,
          },
          continueThreadsAfterServerUpdate: true,
        }),
        settingsChanges: Stream.empty,
        checkLatestVersion: () => Effect.succeed({ version: "0.1.13-t4.25" }),
        stageUpdate: () =>
          Effect.suspend(() => {
            stageAttempts += 1;
            return Effect.fail(new ServerSelfUpdateError({ reason: "checksum mismatch" }));
          }),
        applyUpdate: () => Effect.die("should not apply failed stage"),
        readActivity: Effect.succeed(IDLE_ACTIVITY),
        readInitialUpdateOutcome: Effect.undefined,
        isManagedUpdateRefused: () => undefined,
        readPersistedState: Effect.succeed({
          blockedVersion: null,
          blockedReason: null,
          blockedAt: null,
        }),
        writePersistedState: () => Effect.void,
        startupDelay: Duration.minutes(1),
        startupJitterMs: 0,
        stageFailureCooldown: Duration.hours(2),
      }).pipe(Effect.forkScoped);

      // Check at 1m (fails stage), check at 11m and 21m (still in 2h cooldown -> no retry).
      yield* TestClock.adjust(Duration.minutes(30));
      assert.equal(stageAttempts, 1);

      // After 2h cooldown expires, next check retries staging once.
      yield* TestClock.adjust(Duration.hours(2));
      assert.equal(stageAttempts, 2);

      yield* Fiber.interrupt(fiber);
    }),
  );

  it("maps release channels to valid ServerNpmReleaseInput specs", () => {
    assert.equal(resolveAutoUpdateReleaseSpec("stable"), "latest");
    assert.equal(resolveAutoUpdateReleaseSpec("nightly"), "nightly");
    assert.equal(resolveAutoUpdateReleaseSpec("preview"), null);
  });

  it.effect(
    "checks GitHub releases through NpmRelease using spec='latest' for stable and stages 0.1.13-t4.27",
    () =>
      Effect.gen(function* () {
        const requestedUrls: Array<string> = [];
        const npmRelease = yield* NpmRelease.make().pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((request) => {
              requestedUrls.push(request.url);
              const body = JSON.stringify([
                {
                  tag_name: "v0.1.13-t4.27",
                  draft: false,
                  body: "Release notes\nt3code-database-migration: 73\n",
                },
                {
                  tag_name: "v0.1.13-nightly.20261202.1",
                  draft: false,
                  body: "Nightly notes",
                },
              ]);
              return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body)));
            }),
          ),
        );

        assert.deepEqual(yield* fetchNpmReleaseForAutoUpdate(npmRelease, "stable"), {
          version: "0.1.13-t4.27",
          databaseMigration: 73,
        });
        assert.deepEqual(yield* fetchNpmReleaseForAutoUpdate(npmRelease, "nightly"), {
          version: "0.1.13-nightly.20261202.1",
          databaseMigration: undefined,
        });
        const urlsBeforePreview = requestedUrls.length;
        assert.equal(yield* fetchNpmReleaseForAutoUpdate(npmRelease, "preview"), null);
        assert.equal(requestedUrls.length, urlsBeforePreview);

        const stagedInputs: Array<ServerSelfUpdateInput> = [];
        const stagedSignal = yield* Deferred.make<void>();
        const fiber = yield* runServerAutoUpdater({
          currentVersion: "0.1.13-t4.26",
          capability: "boot-service",
          getSettings: Effect.succeed({
            serverAutoUpdate: {
              mode: "idle",
              checkIntervalMinutes: 60,
              idleDelayMinutes: 5,
              deferWhileTerminalsActive: true,
            },
            continueThreadsAfterServerUpdate: true,
          }),
          settingsChanges: Stream.empty,
          checkLatestVersion: (channel) => fetchNpmReleaseForAutoUpdate(npmRelease, channel),
          stageUpdate: (input) =>
            Effect.sync(() => {
              stagedInputs.push(input);
              return { targetVersion: input.targetVersion, method: "boot-service" as const };
            }).pipe(Effect.tap(() => Deferred.succeed(stagedSignal, undefined))),
          applyUpdate: () => Effect.die("should not apply while busy"),
          readActivity: Effect.succeed({
            hasActiveWork: true,
            hasBlockingUserRequests: false,
            hasActiveTerminalSubprocess: false,
          }),
          readInitialUpdateOutcome: Effect.undefined,
          isManagedUpdateRefused: () => undefined,
          readPersistedState: Effect.succeed({
            blockedVersion: null,
            blockedReason: null,
            blockedAt: null,
          }),
          writePersistedState: () => Effect.void,
          startupDelay: Duration.minutes(1),
          startupJitterMs: 0,
          idlePollInterval: Duration.minutes(1),
        }).pipe(Effect.forkScoped);

        yield* TestClock.adjust(Duration.minutes(1));
        yield* Deferred.await(stagedSignal);
        assert.equal(stagedInputs.length, 1);
        assert.equal(stagedInputs[0]?.targetVersion, "0.1.13-t4.27");
        assert.equal(stagedInputs[0]?.targetDatabaseMigration, 73);
        assert.equal(stagedInputs[0]?.stageOnly, true);

        yield* Fiber.interrupt(fiber);
      }),
  );
});
