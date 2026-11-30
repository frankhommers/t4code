import { expect, it } from "@effect/vitest";
import { CommandId, ProjectId, type T4ExternalWatchId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as PullRequestService from "../../pullRequest/PullRequestService.ts";
import * as ThreadTaskReactor from "../threadTasks/ThreadTaskReactor.ts";
import * as ThreadTaskService from "../threadTasks/ThreadTaskService.ts";
import { updateRun } from "../threadTasks/ThreadTask.testkit.ts";
import * as ExternalWatchReactor from "./ExternalWatchReactor.ts";
import * as ExternalWatchService from "./ExternalWatchService.ts";
import {
  createThread,
  decodePayload,
  makeController,
  makeExternalWatchLayer,
  makeExternalWatchWithThreadTasksLayer,
  makeRun,
  sendMessage,
  sqlClient,
  wakeMessages,
} from "./ExternalWatch.testkit.ts";

it.effect("parses runUrl (including GHE & attempts) and rejects conflicting arguments", () => {
  const controller = makeController({
    readRunImpl: (input) =>
      Effect.succeed({
        kind: "ok",
        etag: '"e1"',
        run: makeRun({
          id: input.runId,
          htmlUrl: `https://${input.host}/${input.repository}/actions/runs/${input.runId}`,
        }),
      }),
  });
  return Effect.gen(function* () {
    const caller = yield* createThread("caller");
    const service = yield* ExternalWatchService.ExternalWatchService;

    const ok = yield* service.watchCi(caller, {
      runUrl: "https://ghe.corp.example/org/repo/actions/runs/987654/attempts/2",
    });
    expect(ok).toMatchObject({
      alreadyTerminal: false,
      status: "in_progress",
      host: "ghe.corp.example",
      repository: "org/repo",
      runId: 987654,
      runUrl: "https://ghe.corp.example/org/repo/actions/runs/987654",
    });

    const mismatchId = yield* service
      .watchCi(caller, {
        runUrl: "https://github.com/acme/app/actions/runs/100",
        runId: 200,
      })
      .pipe(Effect.flip);
    expect(mismatchId.code).toBe("invalid_request");

    const mismatchRepo = yield* service
      .watchCi(caller, {
        runUrl: "https://github.com/acme/app/actions/runs/100",
        repository: "other/repo",
      })
      .pipe(Effect.flip);
    expect(mismatchRepo.code).toBe("invalid_request");

    const mismatchHost = yield* service
      .watchCi(caller, {
        runUrl: "https://github.com/acme/app/actions/runs/100",
        host: "ghe.corp.example",
      })
      .pipe(Effect.flip);
    expect(mismatchHost.code).toBe("invalid_request");

    // Accepts singular /job/<id>, rejects http: and malformed percent-encoding cleanly
    const jobUrl = yield* service.watchCi(caller, {
      runUrl: "https://github.com/acme/app/actions/runs/123456/job/999",
    });
    expect(jobUrl).toMatchObject({ repository: "acme/app", runId: 123456 });

    const httpUrl = yield* service
      .watchCi(caller, { runUrl: "http://github.com/acme/app/actions/runs/100" })
      .pipe(Effect.flip);
    expect(httpUrl.code).toBe("invalid_request");

    const badPct = yield* service
      .watchCi(caller, { runUrl: "https://github.com/ac%ZZme/app/actions/runs/100" })
      .pipe(Effect.flip);
    expect(badPct.code).toBe("invalid_request");
  }).pipe(Effect.provide(makeExternalWatchLayer({ controller })));
});

it.effect("returns already_terminal without writing DB rows when run already finished", () => {
  const controller = makeController({
    readRunImpl: (input) =>
      Effect.succeed({
        kind: "ok",
        etag: '"done"',
        run: makeRun({
          id: input.runId,
          status: "completed",
          conclusion: "success",
        }),
      }),
  });
  return Effect.gen(function* () {
    const caller = yield* createThread("caller");
    const service = yield* ExternalWatchService.ExternalWatchService;
    const result = yield* service.watchCi(caller, {
      repository: "acme/app",
      runId: 555,
    });
    expect(result).toMatchObject({
      watchId: null,
      alreadyTerminal: true,
      runId: 555,
      status: "completed",
      conclusion: "success",
    });
    const sql = yield* sqlClient;
    expect(yield* sql`SELECT id FROM t4_external_watches`).toEqual([]);
  }).pipe(Effect.provide(makeExternalWatchLayer({ controller })));
});

it.effect(
  "resolves default repository from PullRequestService.addressedProject when omitted",
  () => {
    const controller = makeController();
    const pullRequests = Layer.mock(PullRequestService.PullRequestService)({
      addressedProject: (projectId: ProjectId) =>
        Effect.succeed({
          projectId,
          workspaceRoot: "/tmp/repo",
          repositoryIdentity: {
            provider: "github",
            canonicalKey: "github.com/acme/default-repo",
            displayName: "acme/default-repo",
            owner: "acme",
            name: "default-repo",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "https://github.com/acme/default-repo.git",
            },
          },
        } as never),
    });
    return Effect.gen(function* () {
      const caller = yield* createThread("caller");
      const service = yield* ExternalWatchService.ExternalWatchService;
      const res = yield* service.watchCi(caller, { runId: 888 });
      expect(res.repository).toBe("acme/default-repo");
      expect(res.runId).toBe(888);
    }).pipe(Effect.provide(makeExternalWatchLayer({ controller, pullRequests })));
  },
);

it.effect(
  "workflow discovery rejects fork PR runs, filters by triggeredAfter, and picks newest match",
  () => {
    const controller = makeController();
    return Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      const iso = (deltaMs: number) => DateTime.formatIso(DateTime.makeUnsafe(nowMs + deltaMs));
      controller.listRunsImpl = () =>
        Effect.succeed([
          makeRun({
            id: 901,
            headRepositoryFullName: "attacker-fork/app",
            createdAt: iso(10_000),
            status: "in_progress",
          }),
          makeRun({
            id: 902,
            headRepositoryFullName: "acme/app",
            createdAt: iso(-30 * 60_000),
            status: "in_progress",
          }),
          makeRun({
            id: 903,
            headRepositoryFullName: "acme/app",
            createdAt: iso(-60_000),
            status: "in_progress",
          }),
          makeRun({
            id: 904,
            headRepositoryFullName: "acme/app",
            createdAt: iso(-10_000),
            status: "in_progress",
          }),
        ]);

      const caller = yield* createThread("caller");
      const service = yield* ExternalWatchService.ExternalWatchService;
      const res = yield* service.watchCi(caller, {
        repository: "acme/app",
        workflow: "release.yml",
        branch: "main",
      });
      expect(res).toMatchObject({
        alreadyTerminal: false,
        status: "in_progress",
        runId: 904,
        candidateCount: 2,
      });

      // Exact headSha skips default 10m lookback so an older matching commit run is still found
      const exactSha = "c".repeat(40);
      controller.listRunsImpl = () =>
        Effect.succeed([
          makeRun({
            id: 905,
            headSha: exactSha,
            headRepositoryFullName: "acme/app",
            createdAt: iso(-2 * 60 * 60_000),
            status: "in_progress",
          }),
        ]);
      const shaRes = yield* service.watchCi(caller, {
        repository: "acme/app",
        workflow: "release.yml",
        headSha: exactSha,
      });
      expect(shaRes).toMatchObject({ runId: 905, status: "in_progress" });
    }).pipe(Effect.provide(makeExternalWatchLayer({ controller })));
  },
);

it.effect("enforces clientRequestId replay/mismatch and active target_key dedupe", () => {
  const controller = makeController();
  return Effect.gen(function* () {
    const caller = yield* createThread("caller");
    const service = yield* ExternalWatchService.ExternalWatchService;

    const first = yield* service.watchCi(caller, {
      repository: "acme/app",
      runId: 400,
      clientRequestId: "req-1",
      timeoutMinutes: 30,
    });
    const replay = yield* service.watchCi(caller, {
      repository: "acme/app",
      runId: 400,
      clientRequestId: "req-1",
      timeoutMinutes: 30,
    });
    expect(replay.watchId).toBe(first.watchId);

    const mismatch = yield* service
      .watchCi(caller, {
        repository: "acme/app",
        runId: 401,
        clientRequestId: "req-1",
      })
      .pipe(Effect.flip);
    expect(mismatch.code).toBe("invalid_request");

    // Different clientRequestId targeting the same run dedupes into existing active watch
    const sql = yield* sqlClient;
    const [beforeDedupe] = yield* sql<{ expires_at: string }>`
      SELECT expires_at FROM t4_external_watches WHERE id=${first.watchId!}`;
    const deduped = yield* service.watchCi(caller, {
      repository: "acme/app",
      runId: 400,
      clientRequestId: "req-2",
      resumeHint: "updated hint",
      timeoutMinutes: 120,
    });
    expect(deduped.watchId).toBe(first.watchId);

    const rows = yield* sql<{
      id: T4ExternalWatchId;
      resume_hint: string | null;
      expires_at: string;
    }>`
      SELECT id, resume_hint, expires_at FROM t4_external_watches WHERE subscriber_thread_id=${caller.id}`;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.resume_hint).toBe("updated hint");
    expect(rows[0]!.expires_at > beforeDedupe!.expires_at).toBe(true);
  }).pipe(Effect.provide(makeExternalWatchLayer({ controller })));
});

it.effect("Stop during initial GitHub read rejects watch via stop fence with 0 active rows", () => {
  const controller = makeController();
  return Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    controller.readRunImpl = (input) =>
      Effect.gen(function* () {
        yield* Deferred.succeed(entered, undefined);
        yield* Deferred.await(release);
        return { kind: "ok" as const, etag: '"e"', run: makeRun({ id: input.runId }) };
      });

    const reactor = yield* ExternalWatchReactor.ExternalWatchReactor;
    yield* reactor.start();
    const caller = yield* createThread("caller");
    const service = yield* ExternalWatchService.ExternalWatchService;
    const orch = yield* Orchestrator.OrchestratorV2;

    const fiber = yield* Effect.forkChild(
      service.watchCi(caller, { repository: "acme/app", runId: 777 }).pipe(Effect.flip),
    );
    yield* Deferred.await(entered);
    yield* orch.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-mid-read"),
      threadId: caller.id,
      reason: "user_stop",
    });
    yield* Deferred.succeed(release, undefined);

    const err = yield* Fiber.join(fiber);
    expect(err.code).toBe("invalid_request");
    expect(err.message).toContain("stopped");
    const sql = yield* sqlClient;
    expect(yield* sql`SELECT id FROM t4_external_watches`).toEqual([]);
  }).pipe(Effect.provide(makeExternalWatchLayer({ controller })));
});

it.effect(
  "enforces 10-per-loop cap (both with client user message and 24h fallback) and 16-active cap",
  () => {
    const controller = makeController();
    return Effect.gen(function* () {
      const caller = yield* createThread("caller");
      const service = yield* ExternalWatchService.ExternalWatchService;

      // 1) No client user message yet -> rolling 24h fallback enforces 10 watches
      for (let i = 1; i <= 10; i++) {
        yield* service.watchCi(caller, { repository: "acme/app", runId: 1000 + i });
      }
      const eleventh = yield* service
        .watchCi(caller, { repository: "acme/app", runId: 1011 })
        .pipe(Effect.flip);
      expect(eleventh.code).toBe("invalid_request");
      expect(eleventh.message).toContain("10");

      // 2) Client user message resets the autonomous loop counter; active count is 10, so 6 more reach 16-active cap
      yield* TestClock.adjust("1 second");
      yield* sendMessage(caller.id, "human-reset", "web");
      for (let i = 11; i <= 16; i++) {
        yield* service.watchCi(caller, { repository: "acme/app", runId: 1000 + i });
      }
      const seventeenth = yield* service
        .watchCi(caller, { repository: "acme/app", runId: 1017 })
        .pipe(Effect.flip);
      expect(seventeenth.code).toBe("invalid_request");
      expect(seventeenth.message).toContain("16");

      // Unwatching 5 frees active slots, then creating 4 more hits 10-per-loop since human-reset (6 + 4 = 10)
      const listed = yield* service.list(caller.id, { state: "active", limit: 20 });
      for (const item of listed.items.slice(0, 5)) {
        yield* service.unwatch(caller.id, { watchId: item.watchId });
      }
      for (let i = 17; i <= 20; i++) {
        yield* service.watchCi(caller, { repository: "acme/app", runId: 1000 + i });
      }
      const loopCapAgain = yield* service
        .watchCi(caller, { repository: "acme/app", runId: 1021 })
        .pipe(Effect.flip);
      expect(loopCapAgain.code).toBe("invalid_request");
      expect(loopCapAgain.message).toContain("10");
    }).pipe(Effect.provide(makeExternalWatchLayer({ controller })));
  },
);

it.effect(
  "interop with Phase 1 ThreadTaskReactor: sets targetStillWaiting and preserves chainDepth",
  () => {
    let ciDone = false;
    const controller = makeController({
      readRunImpl: (input) =>
        Effect.succeed({
          kind: "ok",
          etag: ciDone ? '"done"' : '"run"',
          run: makeRun({
            id: input.runId,
            status: ciDone ? "completed" : "in_progress",
            conclusion: ciDone ? "success" : null,
          }),
        }),
    });
    return Effect.gen(function* () {
      const subscriber = yield* createThread("sub");
      const target = yield* createThread("target");
      const third = yield* createThread("third");
      yield* sendMessage(subscriber.id, "start", "web");

      const tasks = yield* ThreadTaskService.ThreadTaskService;
      const taskReactor = yield* ThreadTaskReactor.ThreadTaskReactor;
      const watches = yield* ExternalWatchService.ExternalWatchService;
      const watchReactor = yield* ExternalWatchReactor.ExternalWatchReactor;

      // Subscriber dispatches a Phase 1 thread task to Target (chainDepth = 1)
      const dispatched = yield* tasks.dispatch(
        subscriber,
        { targetThreadId: target.id, message: "Deploy and watch CI", clientRequestId: "p1-1" },
        target.title,
      );
      expect(dispatched.chainDepth).toBe(1);

      // Target registers a CI watch and then completes its turn while still waiting on CI
      const ciWatch = yield* watches.watchCi(target, { repository: "acme/app", runId: 3001 });
      expect(ciWatch.watchId).not.toBeNull();
      yield* updateRun(target.id, dispatched.targetRunId, { status: "completed" });
      yield* taskReactor.reconcileTask(dispatched.threadTaskId);

      // Subscriber's Phase 1 wake reports targetStillWaiting: true!
      const subWakes = yield* wakeMessages(subscriber.id);
      expect(subWakes).toHaveLength(1);
      expect(yield* decodePayload(subWakes[0]!.text)).toMatchObject({
        threadTaskId: dispatched.threadTaskId,
        outcome: "completed",
        targetStillWaiting: true,
      });

      // Now CI finishes and wakes Target (creationSource: "server")
      ciDone = true;
      yield* watchReactor.reconcileWatch(ciWatch.watchId!);
      const targetWakes = yield* wakeMessages(target.id);
      expect(targetWakes).toHaveLength(1);

      // Verify CI wake did NOT write into t4_thread_causal_budget and did NOT reset Target's chainDepth
      const sql = yield* sqlClient;
      const budgetRows = yield* sql<{ message_id: string }>`
      SELECT message_id FROM t4_thread_causal_budget WHERE thread_id=${target.id}`;
      expect(budgetRows.every((r) => !r.message_id.startsWith("message:t4-extwatch-wake:"))).toBe(
        true,
      );

      // Target now dispatches a follow-up Phase 1 task to Third: chainDepth must advance to 2 (not reset to 1!)
      const followUp = yield* tasks.dispatch(
        target,
        { targetThreadId: third.id, message: "Verify release", clientRequestId: "p1-2" },
        third.title,
      );
      expect(followUp.chainDepth).toBe(2);
    }).pipe(Effect.provide(makeExternalWatchWithThreadTasksLayer({ controller })));
  },
);
