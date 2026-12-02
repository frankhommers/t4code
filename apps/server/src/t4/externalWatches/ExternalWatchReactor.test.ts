import { expect, it } from "@effect/vitest";
import { CommandId, NonNegativeInt } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as Receipts from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import { updateRun } from "../threadTasks/ThreadTask.testkit.ts";
import * as ExternalWatchReactor from "./ExternalWatchReactor.ts";
import * as ExternalWatchService from "./ExternalWatchService.ts";
import {
  awaitWake,
  coldSweep,
  createThread,
  decodePayload,
  makeController,
  makeExternalWatchLayer,
  makeRun,
  providerError,
  sendMessage,
  sqlClient,
  wakeMessages,
} from "./ExternalWatch.testkit.ts";

it.effect(
  "polls 200 -> 304 (ETag forwarded, no wake) -> 200 completed with single terminal wake",
  () => {
    let step = 0;
    const seenEtags: Array<string | undefined> = [];
    const controller = makeController({
      readRunImpl: (input) => {
        seenEtags.push(input.ifNoneMatch);
        step++;
        if (step === 1) {
          return Effect.succeed({
            kind: "ok",
            etag: '"v1"',
            run: makeRun({ id: input.runId, runAttempt: 1 }),
          });
        }
        if (step === 2) {
          return Effect.succeed({ kind: "not_modified", etag: '"v1"' });
        }
        return Effect.succeed({
          kind: "ok",
          etag: '"v2"',
          run: makeRun({
            id: input.runId,
            runAttempt: 2,
            status: "completed",
            conclusion: "success",
            updatedAt: "2026-11-30T11:00:00.000Z",
          }),
        });
      },
    });
    return Effect.gen(function* () {
      const caller = yield* createThread("caller");
      const service = yield* ExternalWatchService.ExternalWatchService;
      const reactor = yield* ExternalWatchReactor.ExternalWatchReactor;

      const watch = yield* service.watchCi(caller, { repository: "acme/app", runId: 101 });
      expect(watch.watchId).not.toBeNull();

      // 304 poll -> stays active, no wake
      yield* reactor.reconcileWatch(watch.watchId!);
      expect(yield* wakeMessages(caller.id)).toEqual([]);

      // 200 completed -> single wake with runAttempt & updatedAt
      yield* reactor.reconcileWatch(watch.watchId!);
      const wakes = yield* wakeMessages(caller.id);
      expect(wakes).toHaveLength(1);
      expect(seenEtags).toEqual([undefined, '"v1"', '"v1"']);
      expect(yield* decodePayload(wakes[0]!.text)).toMatchObject({
        watchId: watch.watchId,
        runId: 101,
        runAttempt: 2,
        outcome: "completed",
        conclusion: "success",
        updatedAt: "2026-11-30T11:00:00.000Z",
      });

      // Reconciling again is a no-op (no duplicate wake)
      yield* reactor.reconcileWatch(watch.watchId!);
      expect(yield* wakeMessages(caller.id)).toHaveLength(1);
    }).pipe(Effect.provide(makeExternalWatchLayer({ controller })));
  },
);

it.effect(
  "failed run fetches failedJobs, includes gh run view guidance, and enforces 8KB payload cap",
  () => {
    let done = false;
    const hugeJobs = Array.from({ length: 10 }, (_, i) => ({
      id: 9000 + i,
      name: `build-and-sign-job-${i}-${"a".repeat(100)}`,
      conclusion: "failure",
      htmlUrl: `https://github.com/acme/app/runs/${9000 + i}`,
      failedSteps: Array.from({ length: 5 }, (_, s) => `step-${s}-${"b".repeat(110)}`),
    }));
    const controller = makeController({
      readRunImpl: (input) =>
        Effect.succeed({
          kind: "ok",
          etag: done ? '"fail"' : '"run"',
          run: makeRun({
            id: input.runId,
            status: done ? "completed" : "in_progress",
            conclusion: done ? "failure" : null,
          }),
        }),
      readFailedJobsImpl: () => Effect.succeed(hugeJobs),
    });
    return Effect.gen(function* () {
      const caller = yield* createThread("caller");
      const service = yield* ExternalWatchService.ExternalWatchService;
      const reactor = yield* ExternalWatchReactor.ExternalWatchReactor;
      const watch = yield* service.watchCi(caller, { repository: "acme/app", runId: 202 });

      done = true;
      yield* reactor.reconcileWatch(watch.watchId!);
      const wakes = yield* wakeMessages(caller.id);
      expect(wakes).toHaveLength(1);
      expect(Buffer.byteLength(wakes[0]!.text, "utf8")).toBeLessThanOrEqual(8192);
      const payload = yield* decodePayload(wakes[0]!.text);
      expect(payload).toMatchObject({
        outcome: "failed",
        conclusion: "failure",
        failedJobsTruncated: true,
      });
      expect(String(payload.guidance)).toContain("gh run view 202 --log-failed");
    }).pipe(Effect.provide(makeExternalWatchLayer({ controller })));
  },
);

it.effect(
  "discovery binds run when it appears, cancels on target_key collision, and expires after 3m",
  () => {
    const controller = makeController();
    return Effect.gen(function* () {
      const caller = yield* createThread("caller");
      const service = yield* ExternalWatchService.ExternalWatchService;
      const reactor = yield* ExternalWatchReactor.ExternalWatchReactor;
      const sql = yield* sqlClient;

      // Case 1: collision -> existing active watch owns run 301, discovery finds 301 and cancels silently
      controller.readRunImpl = (input) =>
        Effect.succeed({ kind: "ok", etag: '"e"', run: makeRun({ id: input.runId }) });
      const direct = yield* service.watchCi(caller, { repository: "acme/app", runId: 301 });
      const disc1 = yield* service.watchCi(caller, {
        repository: "acme/app",
        workflow: "release.yml",
      });
      expect(disc1.status).toBe("discovering");

      const nowMs = yield* Clock.currentTimeMillis;
      const createdAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
      controller.listRunsImpl = () =>
        Effect.succeed([makeRun({ id: 301, createdAt, headRepositoryFullName: "acme/app" })]);
      yield* reactor.reconcileWatch(disc1.watchId!);

      const [row1] = yield* sql<{ state: string; terminal_reason: string | null }>`
      SELECT state, terminal_reason FROM t4_external_watches WHERE id=${disc1.watchId!}`;
      expect(row1).toEqual({ state: "cancelled", terminal_reason: "superseded_by_existing_watch" });
      expect(yield* wakeMessages(caller.id)).toEqual([]);
      expect(reactor.hasActiveWatch(caller.id)).toBe(true);
      yield* service.unwatch(caller.id, { watchId: direct.watchId! });

      // Case 2: discovery finds nothing for 3 minutes -> fails with run_not_found and wakes once
      controller.listRunsImpl = () => Effect.succeed([]);
      const disc2 = yield* service.watchCi(caller, {
        repository: "acme/app",
        workflow: "nightly.yml",
      });
      yield* TestClock.adjust("4 minutes");
      yield* reactor.reconcileWatch(disc2.watchId!);

      const [row2] = yield* sql<{ state: string; terminal_reason: string | null }>`
      SELECT state, terminal_reason FROM t4_external_watches WHERE id=${disc2.watchId!}`;
      expect(row2).toEqual({ state: "failed", terminal_reason: "run_not_found" });
      const wakes = yield* wakeMessages(caller.id);
      expect(wakes).toHaveLength(1);
      expect(yield* decodePayload(wakes[0]!.text)).toMatchObject({
        watchId: disc2.watchId,
        outcome: "failed",
        reason: "run_not_found",
      });
    }).pipe(Effect.provide(makeExternalWatchLayer({ controller })));
  },
);

it.effect(
  "failure policy: rate-limited & transport are uncounted; auth/404 kills after 3 consecutive",
  () => {
    let mode: "ok" | "rate-limited" | "transport" | "auth" = "ok";
    const controller = makeController({
      readRunImpl: (input) => {
        if (mode === "rate-limited") {
          return Effect.fail(providerError("rate-limited", "below 10% reserve"));
        }
        if (mode === "transport") {
          return Effect.fail(providerError("failed", "502 bad gateway"));
        }
        if (mode === "auth") {
          return Effect.fail(providerError("unauthenticated", "401 token expired"));
        }
        return Effect.succeed({ kind: "ok", etag: '"ok"', run: makeRun({ id: input.runId }) });
      },
    });
    return Effect.gen(function* () {
      const caller = yield* createThread("caller");
      const service = yield* ExternalWatchService.ExternalWatchService;
      const reactor = yield* ExternalWatchReactor.ExternalWatchReactor;
      const sql = yield* sqlClient;

      const watch = yield* service.watchCi(caller, { repository: "acme/app", runId: 404 });

      // 10 consecutive rate-limited errors -> stays active, consecutiveAuthErrors === 0
      mode = "rate-limited";
      for (let i = 0; i < 10; i++) {
        yield* reactor.reconcileWatch(watch.watchId!);
      }
      const readState = () =>
        sql<{ state: string; cursor_json: string }>`
        SELECT state, cursor_json FROM t4_external_watches WHERE id=${watch.watchId!}`.pipe(
          Effect.flatMap(([row]) =>
            decodePayload(row!.cursor_json).pipe(
              Effect.map((cursor) => ({
                state: row!.state,
                authErrors: cursor.consecutiveAuthErrors,
                transientErrors: cursor.consecutiveTransientErrors,
              })),
            ),
          ),
        );
      expect(yield* readState()).toMatchObject({ state: "active", authErrors: 0 });

      // 10 consecutive transport errors -> stays active, consecutiveAuthErrors === 0
      mode = "transport";
      for (let i = 0; i < 10; i++) {
        yield* reactor.reconcileWatch(watch.watchId!);
      }
      expect(yield* readState()).toMatchObject({ state: "active", authErrors: 0 });

      // 2 auth failures then recovery resets consecutiveAuthErrors back to 0
      mode = "auth";
      yield* reactor.reconcileWatch(watch.watchId!);
      yield* reactor.reconcileWatch(watch.watchId!);
      expect(yield* readState()).toMatchObject({ state: "active", authErrors: 2 });

      mode = "ok";
      yield* reactor.reconcileWatch(watch.watchId!);
      expect(yield* readState()).toMatchObject({ state: "active", authErrors: 0 });

      // 3 consecutive auth failures -> transitions to unreadable and wakes once
      mode = "auth";
      yield* reactor.reconcileWatch(watch.watchId!);
      yield* reactor.reconcileWatch(watch.watchId!);
      expect(yield* wakeMessages(caller.id)).toEqual([]);
      yield* reactor.reconcileWatch(watch.watchId!);

      const [finalRow] = yield* sql<{ state: string; terminal_reason: string | null }>`
      SELECT state, terminal_reason FROM t4_external_watches WHERE id=${watch.watchId!}`;
      expect(finalRow).toEqual({ state: "unreadable", terminal_reason: "unauthenticated" });
      const wakes = yield* wakeMessages(caller.id);
      expect(wakes).toHaveLength(1);
      expect(yield* decodePayload(wakes[0]!.text)).toMatchObject({
        watchId: watch.watchId,
        outcome: "unreadable",
        reason: "unauthenticated",
      });
    }).pipe(Effect.provide(makeExternalWatchLayer({ controller })));
  },
);

it.effect(
  "waiting approval wakes once per (runId, runAttempt) and terminal voids queued waiting wake",
  () => {
    let runStatus: "in_progress" | "waiting" | "completed" = "in_progress";
    let runAttempt = 1;
    const controller = makeController({
      readRunImpl: (input) =>
        Effect.succeed({
          kind: "ok",
          etag: `"${runStatus}-${runAttempt}"`,
          run: makeRun({
            id: input.runId,
            runAttempt,
            status: runStatus,
            conclusion: runStatus === "completed" ? "success" : null,
          }),
        }),
    });
    return Effect.gen(function* () {
      const caller = yield* createThread("caller");
      // Occupy subscriber with an active run so wakes queue behind it
      yield* sendMessage(caller.id, "busy-run", "web");
      const service = yield* ExternalWatchService.ExternalWatchService;
      const reactor = yield* ExternalWatchReactor.ExternalWatchReactor;
      const orch = yield* Orchestrator.OrchestratorV2;
      const watch = yield* service.watchCi(caller, { repository: "acme/app", runId: 505 });

      // Transition to waiting (attempt 1) -> 1 waiting wake queued
      runStatus = "waiting";
      yield* reactor.reconcileWatch(watch.watchId!);
      yield* reactor.reconcileWatch(watch.watchId!); // duplicate poll same attempt -> no 2nd wake
      // Even if status briefly leaves waiting and returns on the SAME runAttempt=1, do NOT re-wake
      runStatus = "in_progress";
      yield* reactor.reconcileWatch(watch.watchId!);
      runStatus = "waiting";
      yield* reactor.reconcileWatch(watch.watchId!);
      const wakesAfterWait1 = yield* wakeMessages(caller.id);
      expect(wakesAfterWait1).toHaveLength(1);
      expect(yield* decodePayload(wakesAfterWait1[0]!.text)).toMatchObject({
        outcome: "waiting",
        runAttempt: 1,
      });

      // When workflow is re-run (runAttempt advances to 2) and waits again -> wakes once for attempt 2
      runAttempt = 2;
      yield* reactor.reconcileWatch(watch.watchId!);
      const wakesAfterWait2 = yield* wakeMessages(caller.id);
      expect(wakesAfterWait2).toHaveLength(2);
      expect(yield* decodePayload(wakesAfterWait2[1]!.text)).toMatchObject({
        outcome: "waiting",
        runAttempt: 2,
      });

      // Now run completes while waiting wakes are still queued -> stale queued waiting run gets cancelled
      runStatus = "completed";
      yield* reactor.reconcileWatch(watch.watchId!);

      const { runs } = yield* orch.getThreadRecords(caller.id, ["runs"]);
      const waitingRun = runs.find((r) => r.userMessageId === wakesAfterWait2[1]!.id);
      expect(waitingRun?.status).toBe("cancelled");

      const allWakes = yield* wakeMessages(caller.id);
      expect(allWakes).toHaveLength(3);
      expect(yield* decodePayload(allWakes[2]!.text)).toMatchObject({
        outcome: "completed",
        conclusion: "success",
      });
    }).pipe(Effect.provide(makeExternalWatchLayer({ controller })));
  },
);

it.effect(
  "performs one final read on expiry so a run completed during downtime wakes as completed",
  () => {
    let finished = false;
    const controller = makeController({
      readRunImpl: (input) =>
        Effect.succeed({
          kind: "ok",
          etag: finished ? '"done"' : '"run"',
          run: makeRun({
            id: input.runId,
            status: finished ? "completed" : "in_progress",
            conclusion: finished ? "success" : null,
          }),
        }),
    });
    return Effect.gen(function* () {
      const caller = yield* createThread("caller");
      const service = yield* ExternalWatchService.ExternalWatchService;
      const reactor = yield* ExternalWatchReactor.ExternalWatchReactor;

      // Watch 1: finishes during downtime before expiry check -> wakes as completed!
      const w1 = yield* service.watchCi(caller, {
        repository: "acme/app",
        runId: 601,
        timeoutMinutes: 5,
      });
      yield* TestClock.adjust("10 minutes");
      finished = true;
      yield* reactor.reconcileWatch(w1.watchId!);
      const wakes1 = yield* wakeMessages(caller.id);
      expect(wakes1).toHaveLength(1);
      expect(yield* decodePayload(wakes1[0]!.text)).toMatchObject({
        watchId: w1.watchId,
        outcome: "completed",
      });

      // Watch 2: still running past expiry -> transitions to expired and wakes once
      finished = false;
      const w2 = yield* service.watchCi(caller, {
        repository: "acme/app",
        runId: 602,
        timeoutMinutes: 5,
      });
      yield* TestClock.adjust("10 minutes");
      yield* reactor.reconcileWatch(w2.watchId!);
      const wakes2 = yield* wakeMessages(caller.id);
      expect(wakes2).toHaveLength(2);
      expect(yield* decodePayload(wakes2[1]!.text)).toMatchObject({
        watchId: w2.watchId,
        outcome: "expired",
        reason: "ttl_expired",
      });
    }).pipe(Effect.provide(makeExternalWatchLayer({ controller })));
  },
);

it.effect(
  "Stop discipline: thread.stop, holdQueue interrupt, and archive cancel; plain interrupt keeps watch",
  () => {
    const controller = makeController();
    return Effect.gen(function* () {
      const reactor = yield* ExternalWatchReactor.ExternalWatchReactor;
      yield* reactor.start();
      const orch = yield* Orchestrator.OrchestratorV2;
      const service = yield* ExternalWatchService.ExternalWatchService;

      // 1) Plain run.interrupt keeps watch active
      const t1 = yield* createThread("plain-interrupt");
      const activeRun = yield* sendMessage(t1.id, "run-1", "web");
      const w1 = yield* service.watchCi(t1, { repository: "acme/app", runId: 701 });
      yield* orch.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("int-plain"),
        threadId: t1.id,
        runId: activeRun.id,
      });
      expect(reactor.hasActiveWatch(t1.id)).toBe(true);

      // 2) run.interrupt({ holdQueue: true }) on an active run cancels watch
      const tHold = yield* createThread("hold-interrupt");
      const activeRun2 = yield* sendMessage(tHold.id, "run-2", "web");
      const wHold = yield* service.watchCi(tHold, { repository: "acme/app", runId: 703 });
      yield* orch.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("int-hold"),
        threadId: tHold.id,
        runId: activeRun2.id,
        holdQueue: true,
      });
      yield* Effect.yieldNow;
      yield* reactor.lock.withLock(tHold.id, Effect.void);
      expect(reactor.hasActiveWatch(tHold.id)).toBe(false);
      const sql = yield* sqlClient;
      const [r1] = yield* sql<{ state: string; terminal_reason: string | null }>`
      SELECT state, terminal_reason FROM t4_external_watches WHERE id=${wHold.watchId!}`;
      expect(r1).toEqual({ state: "cancelled", terminal_reason: "subscriber_stopped" });
      expect(reactor.hasActiveWatch(t1.id)).toBe(true);
      void w1;

      // 3) Real thread.archived and thread.deleted domain events cancel active watches automatically
      const t2 = yield* createThread("archive-me");
      const w2 = yield* service.watchCi(t2, { repository: "acme/app", runId: 702 });
      yield* orch.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("arch-t2"),
        threadId: t2.id,
      });
      yield* Effect.yieldNow;
      yield* reactor.lock.withLock(t2.id, Effect.void);
      const [r2] = yield* sql<{ state: string; terminal_reason: string | null }>`
      SELECT state, terminal_reason FROM t4_external_watches WHERE id=${w2.watchId!}`;
      expect(r2).toEqual({ state: "cancelled", terminal_reason: "subscriber_archived" });

      const t3 = yield* createThread("delete-me");
      const w3 = yield* service.watchCi(t3, { repository: "acme/app", runId: 704 });
      yield* orch.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("del-t3"),
        threadId: t3.id,
      });
      yield* Effect.yieldNow;
      yield* reactor.lock.withLock(t3.id, Effect.void);
      const [r3] = yield* sql<{ state: string; terminal_reason: string | null }>`
      SELECT state, terminal_reason FROM t4_external_watches WHERE id=${w3.watchId!}`;
      expect(r3).toEqual({ state: "cancelled", terminal_reason: "subscriber_deleted" });
    }).pipe(Effect.provide(makeExternalWatchLayer({ controller })));
  },
);

it.effect(
  "discovery without headSha ignores stale pre-registration completed runs until new run appears",
  () => {
    const controller = makeController();
    return Effect.gen(function* () {
      const caller = yield* createThread("caller");
      const service = yield* ExternalWatchService.ExternalWatchService;
      const reactor = yield* ExternalWatchReactor.ExternalWatchReactor;

      const nowMs = yield* Clock.currentTimeMillis;
      const staleCompleted = makeRun({
        id: 950,
        status: "completed",
        conclusion: "failure",
        createdAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - 2 * 60_000)),
      });
      controller.listRunsImpl = () => Effect.succeed([staleCompleted]);

      // Registration sees staleCompleted -> enters discovery (does NOT bind staleCompleted)
      const watch = yield* service.watchCi(caller, {
        repository: "acme/app",
        workflow: "release.yml",
        branch: "main",
      });
      expect(watch.runId).toBeNull();
      expect(watch.status).toBe("discovering");

      // First reactor poll 10s later still only sees staleCompleted -> MUST NOT bind or wake!
      yield* TestClock.adjust("10 seconds");
      yield* reactor.reconcileWatch(watch.watchId!);
      expect(yield* wakeMessages(caller.id)).toEqual([]);
      expect(reactor.hasActiveWatch(caller.id)).toBe(true);

      // New run appears and completes -> binds new run 951 and wakes with success!
      const newRun = makeRun({
        id: 951,
        status: "completed",
        conclusion: "success",
        createdAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs + 15_000)),
      });
      controller.listRunsImpl = () => Effect.succeed([newRun, staleCompleted]);
      yield* TestClock.adjust("10 seconds");
      yield* reactor.reconcileWatch(watch.watchId!);

      const wakes = yield* wakeMessages(caller.id);
      expect(wakes).toHaveLength(1);
      expect(yield* decodePayload(wakes[0]!.text)).toMatchObject({
        watchId: watch.watchId,
        runId: 951,
        outcome: "completed",
        conclusion: "success",
      });
    }).pipe(Effect.provide(makeExternalWatchLayer({ controller })));
  },
);

it.effect(
  "sweep(false) honors next_poll_at, schedules rate-limit retryAt, and skips when idle",
  () => {
    let pollMode: "in_progress" | "rate_limited" | "completed" = "in_progress";
    let currentRetryAt = 0;
    const controller = makeController({
      readRunImpl: (input) => {
        if (pollMode === "rate_limited") {
          return Effect.fail(providerError("rate-limited", "primary quota", currentRetryAt));
        }
        return Effect.succeed({
          kind: "ok",
          etag: `"${pollMode}"`,
          run: makeRun({
            id: input.runId,
            status: pollMode === "completed" ? "completed" : "in_progress",
            conclusion: pollMode === "completed" ? "success" : null,
          }),
        });
      },
    });
    return Effect.gen(function* () {
      const caller = yield* createThread("sweep-caller");
      const service = yield* ExternalWatchService.ExternalWatchService;
      const reactor = yield* ExternalWatchReactor.ExternalWatchReactor;
      const sql = yield* sqlClient;
      yield* reactor.sweep(true);

      const watch = yield* service.watchCi(caller, { repository: "acme/app", runId: 960 });
      const callsAfterRegister = controller.calls.length;

      // Before next_poll_at (+30s): sweep(false) does not poll GitHub
      yield* TestClock.adjust("10 seconds");
      yield* reactor.sweep(false);
      expect(controller.calls.length).toBe(callsAfterRegister);

      // Past next_poll_at: sweep(false) polls and gets rate-limited with retryAt = now + 5m
      yield* TestClock.adjust("25 seconds");
      const rlNowMs = yield* Clock.currentTimeMillis;
      currentRetryAt = rlNowMs + 5 * 60_000;
      pollMode = "rate_limited";
      yield* reactor.sweep(false);
      expect(controller.calls.length).toBe(callsAfterRegister + 1);
      const [rowAfterRl] = yield* sql<{ next_poll_at: string }>`
      SELECT next_poll_at FROM t4_external_watches WHERE id=${watch.watchId!}`;
      expect(rowAfterRl!.next_poll_at).toBe(
        DateTime.formatIso(DateTime.makeUnsafe(currentRetryAt)),
      );

      // 4m later (still before retryAt): sweep(false) does NOT poll
      yield* TestClock.adjust("4 minutes");
      yield* reactor.sweep(false);
      expect(controller.calls.length).toBe(callsAfterRegister + 1);

      // Past retryAt: sweep(false) polls, completes, delivers wake, and subsequent sweeps are idle
      yield* TestClock.adjust("2 minutes");
      pollMode = "completed";
      yield* reactor.sweep(false);
      expect(yield* wakeMessages(caller.id)).toHaveLength(1);
      expect(reactor.hasActiveWatch(caller.id)).toBe(false);

      const callsAfterDone = controller.calls.length;
      yield* TestClock.adjust("1 minute");
      yield* reactor.sweep(false);
      expect(controller.calls.length).toBe(callsAfterDone);
    }).pipe(Effect.provide(makeExternalWatchLayer({ controller })));
  },
);

it.effect(
  "cold-start Stop recovery cancels watches after missed thread.stop and prunes 7-day-old rows",
  () => {
    const controller = makeController();
    return Effect.gen(function* () {
      const orch = yield* Orchestrator.OrchestratorV2;
      const service = yield* ExternalWatchService.ExternalWatchService;
      const sql = yield* sqlClient;

      // Do NOT start reactor -> simulates reactor down during thread.stop
      const caller = yield* createThread("cold-stop");
      const watch = yield* service.watchCi(caller, { repository: "acme/app", runId: 801 });
      yield* TestClock.adjust("5 seconds");
      yield* orch.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop-while-down"),
        threadId: caller.id,
        reason: "user_stop",
      });

      // Fresh reactor starts and sweeps persisted command_receipts_v2
      yield* coldSweep;
      const [row] = yield* sql<{ state: string; terminal_reason: string | null }>`
      SELECT state, terminal_reason FROM t4_external_watches WHERE id=${watch.watchId!}`;
      expect(row).toEqual({ state: "cancelled", terminal_reason: "subscriber_stopped" });
      expect(yield* wakeMessages(caller.id)).toEqual([]);

      // Advance 8 days and sweep -> 7-day retention prune removes terminal watch
      yield* TestClock.adjust("8 days");
      yield* (yield* ExternalWatchReactor.ExternalWatchReactor).sweep(true);
      expect(yield* sql`SELECT id FROM t4_external_watches WHERE id=${watch.watchId!}`).toEqual([]);
    }).pipe(Effect.provide(makeExternalWatchLayer({ controller })));
  },
);

it.effect(
  "wake outbox retries transient previously-rejected command with re-mint and stops on permanent rejection",
  () => {
    let done = false;
    const controller = makeController({
      readRunImpl: (input) =>
        Effect.succeed({
          kind: "ok",
          etag: done ? '"done"' : '"run"',
          run: makeRun({
            id: input.runId,
            status: done ? "completed" : "in_progress",
            conclusion: done ? "success" : null,
          }),
        }),
    });
    return Effect.gen(function* () {
      const caller = yield* createThread("retry-thread");
      const orch = yield* Orchestrator.OrchestratorV2;
      const receipts = yield* Receipts.CommandReceiptStoreV2;
      const service = yield* ExternalWatchService.ExternalWatchService;
      const reactor = yield* ExternalWatchReactor.ExternalWatchReactor;
      const sql = yield* sqlClient;

      const watch = yield* service.watchCi(caller, { repository: "acme/app", runId: 901 });
      done = true;

      // First attempt fails with transient SQLITE_BUSY and records a rejected receipt -> second attempt sees previously-rejected and re-mints!
      const origDispatch = orch.dispatch;
      let calls = 0;
      using spy = vi.spyOn(orch, "dispatch").mockImplementation((cmd) => {
        if (
          cmd.type === "message.dispatch" &&
          cmd.messageId.startsWith("message:t4-extwatch-wake:")
        ) {
          calls++;
          if (calls === 1) {
            return receipts
              .upsert({
                commandId: cmd.commandId,
                commandType: cmd.type,
                threadId: caller.id,
                resultSequence: NonNegativeInt.make(0),
                status: "rejected",
                error: "SQLITE_BUSY: database is locked",
                acceptedAt: DateTime.makeUnsafe(0),
              })
              .pipe(
                Effect.orDie,
                Effect.andThen(Effect.fail(new Error("SQLITE_BUSY: database is locked") as never)),
              );
          }
          if (calls === 2) {
            return Effect.fail(
              new Orchestrator.OrchestratorCommandPreviouslyRejectedError({
                commandId: cmd.commandId,
                commandType: cmd.type,
                detail: "previously rejected after SQLITE_BUSY",
              }) as never,
            );
          }
        }
        return origDispatch(cmd);
      });

      const seq = yield* orch.getLatestEventSequence();
      yield* reactor.reconcileWatch(watch.watchId!); // attempt 1 -> SQLITE_BUSY (recorded as transient)
      yield* reactor.sweep(false); // attempt 2 -> previously rejected -> re-mints new wake row
      yield* reactor.sweep(false); // attempt 3 -> succeeds with new commandId!
      yield* awaitWake(caller.id, seq);

      expect(spy).toHaveBeenCalled();
      const wakes = yield* wakeMessages(caller.id);
      expect(wakes).toHaveLength(1);
      const wakeRows = yield* sql<{ delivery_status: string }>`
      SELECT delivery_status FROM t4_external_watch_wakes WHERE watch_id=${watch.watchId!} ORDER BY wake_seq`;
      expect(wakeRows.map((w) => w.delivery_status)).toEqual(["rejected", "committed"]);

      // Permanent rejection (no transient receipt) marks wake rejected without re-minting
      done = false;
      const watch2 = yield* service.watchCi(caller, { repository: "acme/app", runId: 902 });
      done = true;
      const permSpy = vi.spyOn(orch, "dispatch").mockImplementation((cmd) => {
        if (
          cmd.type === "message.dispatch" &&
          cmd.messageId.startsWith("message:t4-extwatch-wake:")
        ) {
          return Effect.fail(
            new Orchestrator.OrchestratorCommandPreviouslyRejectedError({
              commandId: cmd.commandId,
              commandType: cmd.type,
              detail: "permanent refusal",
            }) as never,
          );
        }
        return origDispatch(cmd);
      });
      try {
        yield* reactor.reconcileWatch(watch2.watchId!);
        yield* reactor.sweep(false);
      } finally {
        permSpy.mockRestore();
      }
      const permRows = yield* sql<{ delivery_status: string }>`
      SELECT delivery_status FROM t4_external_watch_wakes WHERE watch_id=${watch2.watchId!} ORDER BY wake_seq`;
      expect(permRows.map((w) => w.delivery_status)).toEqual(["rejected"]);
    }).pipe(Effect.provide(makeExternalWatchLayer({ controller })));
  },
);

it.effect.each(
  (["unwatch", "approved", "terminal", "cold stop", "cold drain"] as const).flatMap((action) =>
    (["pending", "queued", "running", "completed"] as const)
      .filter((wake) => action !== "cold drain" || wake !== "pending")
      .map((wake) => ({ action, wake })),
  ),
)("$action records what happened to a $wake waiting wake", ({ action, wake }) => {
  let status: "waiting" | "in_progress" | "completed" = "in_progress";
  const controller = makeController({
    readRunImpl: (input) =>
      Effect.succeed({
        kind: "ok",
        etag: `"${status}"`,
        run: makeRun({
          id: input.runId,
          status,
          conclusion: status === "completed" ? "success" : null,
        }),
      }),
  });
  return Effect.gen(function* () {
    const caller = yield* createThread("caller");
    const orch = yield* Orchestrator.OrchestratorV2;
    const service = yield* ExternalWatchService.ExternalWatchService;
    const reactor = yield* ExternalWatchReactor.ExternalWatchReactor;
    const sql = yield* sqlClient;
    yield* sendMessage(caller.id, "busy-run");
    const watch = yield* service.watchCi(caller, { repository: "acme/app", runId: 1101 });
    status = "waiting";
    yield* reactor.reconcileWatch(watch.watchId!);
    const [message] = yield* wakeMessages(caller.id);
    if (wake === "pending")
      yield* sql`UPDATE t4_external_watch_wakes SET delivery_status='pending', message_id='message:unsent'`;
    else if (wake !== "queued")
      yield* updateRun(caller.id, message!.runId!, {
        status: wake,
        startedAt: yield* DateTime.now,
      });
    yield* TestClock.adjust("1 second");
    if (action === "unwatch") yield* reactor.cancel(caller.id, "unwatched", watch.watchId!);
    else if (action === "approved" || action === "terminal") {
      status = action === "approved" ? "in_progress" : "completed";
      yield* reactor.reconcileWatch(watch.watchId!);
    } else {
      if (action === "cold stop")
        yield* orch.dispatch({
          type: "thread.stop",
          threadId: caller.id,
          commandId: CommandId.make("stop-while-down"),
        });
      else yield* sql`UPDATE t4_external_watch_wakes SET error_reason='cancel_queued'`;
      yield* coldSweep;
    }
    const kept = wake !== "pending" && wake !== "queued";
    expect(
      yield* sql`SELECT delivery_status, error_reason FROM t4_external_watch_wakes WHERE kind='waiting'`,
    ).toEqual([
      {
        delivery_status: kept ? "committed" : "voided",
        error_reason: kept ? "executed" : null,
      },
    ]);
    if (wake === "queued")
      expect(
        (yield* orch.getThreadRecords(caller.id, ["runs"])).runs.find(
          (r) => r.id === message!.runId,
        )?.status,
      ).toBe("cancelled");
  }).pipe(Effect.provide(makeExternalWatchLayer({ controller })));
});

it.effect(
  "does not re-withdraw or re-drain an executed waiting wake on later polls or cancel",
  () => {
    let status: "waiting" | "in_progress" = "waiting";
    let poll = 0;
    const controller = makeController({
      readRunImpl: (input) =>
        Effect.succeed({
          kind: "ok",
          etag: `"${status}-${++poll}"`,
          run: makeRun({ id: input.runId, status, conclusion: null }),
        }),
    });
    const spans: string[] = [];
    const tracer = Tracer.make({
      span: (options) => {
        spans.push(options.name);
        return new Tracer.NativeSpan(options);
      },
    });
    return Effect.gen(function* () {
      const caller = yield* createThread("caller");
      const service = yield* ExternalWatchService.ExternalWatchService;
      const reactor = yield* ExternalWatchReactor.ExternalWatchReactor;
      const sql = yield* sqlClient;
      yield* sendMessage(caller.id, "busy-run");
      const watch = yield* service.watchCi(caller, { repository: "acme/app", runId: 1103 });
      yield* reactor.reconcileWatch(watch.watchId!);
      const [message] = yield* wakeMessages(caller.id);
      yield* updateRun(caller.id, message!.runId!, {
        status: "completed",
        startedAt: yield* DateTime.now,
      });
      status = "in_progress";
      yield* TestClock.adjust("1 second");
      yield* reactor.reconcileWatch(watch.watchId!);
      const [settled] = yield* sql<{
        delivery_status: string;
        error_reason: string | null;
        updated_at: string;
      }>`SELECT delivery_status, error_reason, updated_at FROM t4_external_watch_wakes WHERE kind='waiting'`;
      expect(settled).toMatchObject({ delivery_status: "committed", error_reason: "executed" });

      spans.length = 0;
      yield* TestClock.adjust("1 minute");
      yield* reactor.reconcileWatch(watch.watchId!).pipe(Effect.withTracer(tracer));
      yield* reactor.cancel(caller.id, "unwatched", watch.watchId!).pipe(Effect.withTracer(tracer));
      expect(spans.filter((name) => name === "WakeCancellation.settleWithdrawnWake")).toEqual([]);
      expect(
        yield* sql`SELECT delivery_status, error_reason, updated_at FROM t4_external_watch_wakes WHERE kind='waiting'`,
      ).toEqual([settled]);
    }).pipe(Effect.provide(makeExternalWatchLayer({ controller })));
  },
);

it.effect.each(["queued", "running", "completed"] as const)(
  "an unwatch racing an accepted wake settles its %s run",
  (runStatus) => {
    let done = false;
    const controller = makeController({
      readRunImpl: (input) =>
        Effect.succeed({
          kind: "ok",
          etag: `"${done}"`,
          run: makeRun({
            id: input.runId,
            status: done ? "completed" : "in_progress",
            conclusion: done ? "success" : null,
          }),
        }),
    });
    return Effect.gen(function* () {
      const caller = yield* createThread("caller");
      const orch = yield* Orchestrator.OrchestratorV2;
      const service = yield* ExternalWatchService.ExternalWatchService;
      const reactor = yield* ExternalWatchReactor.ExternalWatchReactor;
      const sql = yield* sqlClient;
      const context = yield* Effect.context<Orchestrator.OrchestratorV2 | EventSink.EventSinkV2>();
      yield* sendMessage(caller.id, "busy-run");
      const watch = yield* service.watchCi(caller, { repository: "acme/app", runId: 1102 });
      done = true;
      const send = orch.dispatch;
      let wakeRunId: string | undefined;
      using _race = vi.spyOn(orch, "dispatch").mockImplementation((command) =>
        command.type !== "message.dispatch"
          ? send(command)
          : send(command).pipe(
              Effect.tap(() =>
                Effect.gen(function* () {
                  const [message] = yield* wakeMessages(caller.id);
                  wakeRunId = message!.runId!;
                  if (runStatus !== "queued")
                    yield* updateRun(caller.id, message!.runId!, {
                      status: runStatus,
                      startedAt: yield* DateTime.now,
                    });
                  yield* reactor.cancel(caller.id, "unwatched", watch.watchId!);
                }).pipe(Effect.provideContext(context), Effect.orDie),
              ),
            ),
      );
      yield* reactor.reconcileWatch(watch.watchId!);
      expect(yield* sql`SELECT delivery_status, error_reason FROM t4_external_watch_wakes`).toEqual(
        [
          {
            delivery_status: runStatus === "completed" ? "committed" : "voided",
            error_reason: runStatus === "completed" ? "executed" : null,
          },
        ],
      );
      if (runStatus === "running") {
        expect(
          (yield* orch.getThreadRecords(caller.id, ["runs"])).runs.find((r) => r.id === wakeRunId)
            ?.status,
        ).toBe("interrupted");
      }
    }).pipe(Effect.provide(makeExternalWatchLayer({ controller })));
  },
);

it.effect(
  "the background loop is silent while idle and resumes for new, missed and daily work",
  () => {
    let done = false;
    const controller = makeController({
      readRunImpl: (input) =>
        Effect.succeed({
          kind: "ok",
          etag: `"${done}"`,
          run: makeRun({
            id: input.runId,
            status: done ? "completed" : "in_progress",
            conclusion: done ? "success" : null,
          }),
        }),
    });
    const spans: string[] = [];
    const tracer = Tracer.make({
      span: (options) => {
        spans.push(options.name);
        return new Tracer.NativeSpan(options);
      },
    });
    return Effect.gen(function* () {
      const caller = yield* createThread("idle-caller");
      const service = yield* ExternalWatchService.ExternalWatchService;
      const reactor = yield* ExternalWatchReactor.ExternalWatchReactor;
      const sql = yield* sqlClient;
      const sweeps = () => spans.filter((name) => name === "ExternalWatchReactor.sweep").length;
      yield* reactor.start().pipe(Effect.withTracer(tracer));
      yield* TestClock.adjust("1 second");
      spans.length = 0;
      yield* TestClock.adjust("21 minutes");
      expect(spans).toEqual([]);

      const watch = yield* service.watchCi(caller, { repository: "acme/app", runId: 1201 });
      yield* TestClock.adjust("15 seconds");
      expect(sweeps()).toBe(1);
      done = true;
      yield* TestClock.adjust("15 seconds");
      expect(sweeps()).toBe(2);
      expect(yield* wakeMessages(caller.id)).toHaveLength(1);
      yield* TestClock.adjust("1 minute");
      spans.length = 0;
      yield* TestClock.adjust("21 minutes");
      expect(spans).toEqual([]);

      // A row the in-memory sets never saw, as when registration races a hydrate.
      done = false;
      yield* sql`UPDATE t4_external_watches SET state='active', expires_at='2999-01-01T00:00:00.000Z' WHERE id=${watch.watchId!}`;
      yield* TestClock.adjust("2 minutes");
      expect(reactor.hasActiveWatch(caller.id)).toBe(true);
      yield* reactor.cancel(caller.id, "unwatched");
      yield* TestClock.adjust("1 minute");

      yield* sql`UPDATE t4_external_watches SET updated_at='1960-01-01T00:00:00.000Z'`;
      spans.length = 0;
      yield* TestClock.adjust("25 hours");
      expect(sweeps()).toBe(1);
      expect(yield* sql`SELECT id FROM t4_external_watches`).toEqual([]);
    }).pipe(Effect.provide(makeExternalWatchLayer({ controller })));
  },
);
