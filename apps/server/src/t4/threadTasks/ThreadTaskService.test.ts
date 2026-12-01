import { expect, it } from "@effect/vitest";
import { CommandId, EventId, MessageId } from "@t3tools/contracts";
import { vi } from "vite-plus/test";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as Receipts from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import * as Reactor from "./ThreadTaskReactor.ts";
import * as Service from "./ThreadTaskService.ts";
import {
  createThread,
  instanceId,
  layer,
  taskPair,
  updateRun,
  wakeMessages,
  sendMessage,
  sqlClient,
  decodePayload,
  coldSweep,
} from "./ThreadTask.testkit.ts";

it.effect(
  "dispatches once per round, rejects cycles, and delivers only the bound result to the subscriber",
  () =>
    Effect.gen(function* () {
      const orch = yield* Orchestrator.OrchestratorV2;
      const service = yield* Service.ThreadTaskService;
      const reactor = yield* Reactor.ThreadTaskReactor;
      const sink = yield* EventSink.EventSinkV2;
      const [a, b, c] = yield* Effect.forEach(["alpha", "beta", "gamma"], (title) =>
        createThread(title),
      );
      const send = {
        targetThreadId: b!.id,
        clientRequestId: "first",
        message: "Verify the checklist.",
      };
      const first = yield* service.dispatch(a!, send, "beta");
      expect(yield* service.dispatch(a!, send, "beta")).toEqual(first);
      expect(
        (yield* service.dispatch(a!, { ...send, message: "Other work" }, "beta").pipe(Effect.flip))
          .code,
      ).toBe("invalid_request");
      const downstream = yield* service.dispatch(
        b!,
        { targetThreadId: c!.id, message: "Verify a dependency." },
        "gamma",
      );
      expect(downstream.chainDepth).toBe(first.chainDepth + 1);
      expect(
        (yield* service
          .dispatch(c!, { targetThreadId: a!.id, message: "Cycle" }, "alpha")
          .pipe(Effect.flip)).message,
      ).toContain("cycle");
      const run = (yield* orch.getThreadRecords(b!.id, ["runs"])).runs.find(
        (r) => r.id === first.targetRunId,
      )!;
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:done"),
            type: "run.updated",
            threadId: b!.id,
            runId: run.id,
            providerInstanceId: instanceId,
            occurredAt: yield* DateTime.now,
            payload: { ...run, status: "completed" },
          },
        ],
      });
      yield* reactor.reconcileTask(first.threadTaskId);
      const wakes = (yield* orch.getThreadRecords(a!.id, ["messages"])).messages;
      expect(wakes).toHaveLength(1);
      expect(wakes[0]?.notification?.source).toEqual({ kind: "system" });
      expect(yield* decodePayload(wakes[0]!.text)).toMatchObject({
        outcome: "completed",
        effectiveRunId: run.id,
        targetStillWaiting: true,
      });
      const second = yield* service.dispatch(
        a!,
        { ...send, clientRequestId: "second", threadTaskId: first.threadTaskId },
        "beta",
      );
      expect(second.round).toBe(2);
      expect(yield* service.dispatch(a!, send, "beta")).toEqual(first);
      expect(yield* service.unwatch(a!.id, { threadTaskId: first.threadTaskId })).toEqual({
        cancelled: 1,
      });
      expect((yield* service.list(a!.id, { state: "all" })).items[0]).toMatchObject({
        round: 2,
        state: "cancelled",
      });
    }).pipe(Effect.provide(layer)),
);

it.effect.each(["idle-stop", "held-interrupt", "plain-interrupt", "unwatch"] as const)(
  "%s racing wake dispatch affects only its owned wake",
  (action) =>
    Effect.gen(function* () {
      const orch = yield* Orchestrator.OrchestratorV2;
      const tasks = yield* Service.ThreadTaskService;
      const reactor = yield* Reactor.ThreadTaskReactor;
      const sink = yield* EventSink.EventSinkV2;
      const a = yield* createThread("stop-subscriber");
      const b = yield* createThread("stop-target");
      if (action.endsWith("interrupt")) {
        yield* orch.dispatch({
          type: "message.dispatch",
          threadId: a.id,
          commandId: CommandId.make("user-start"),
          messageId: MessageId.make("user-prompt"),
          text: "Coordinate the release.",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "start_immediately" },
        });
      }
      const task = yield* tasks.dispatch(
        a,
        { targetThreadId: b.id, message: "Check the release." },
        "target",
      );
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const done = yield* Deferred.make<void>();
      const dispatch = orch.dispatch;
      using _wakeGate = vi.spyOn(orch, "dispatch").mockImplementation((command) => {
        if (command.type !== "message.dispatch" || command.notification?.source.kind !== "system")
          return dispatch(command);
        return Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(dispatch(command)),
          Effect.ensuring(Deferred.succeed(done, undefined)),
        );
      });
      yield* reactor.start();
      const [run] = (yield* orch.getThreadRecords(b.id, ["runs"])).runs;
      yield* sink.write({
        events: [
          {
            id: EventId.make("stop-target-finished"),
            type: "run.updated",
            threadId: b.id,
            runId: task.targetRunId,
            providerInstanceId: instanceId,
            occurredAt: yield* DateTime.now,
            payload: { ...run!, status: "completed" },
          },
        ],
      });
      yield* Deferred.await(entered);
      if (action === "unwatch") {
        yield* tasks.unwatch(a.id, { all: true });
      } else if (action === "idle-stop") {
        const stop = {
          type: "thread.stop" as const,
          threadId: a.id,
          commandId: CommandId.make("stop-subscriber-idle"),
        };
        yield* orch.dispatch(stop);
        yield* orch.dispatch(stop);
      } else {
        const [active] = (yield* orch.getThreadRecords(a.id, ["runs"])).runs;
        yield* orch.dispatch({
          type: "run.interrupt",
          threadId: a.id,
          runId: active!.id,
          holdQueue: action === "held-interrupt",
          commandId: CommandId.make("interrupt-subscriber"),
        });
      }
      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(done);
      const messages = (yield* orch.getThreadRecords(a.id, ["messages"])).messages;
      expect(
        messages.filter((message) => message.notification?.source.kind === "system"),
      ).toHaveLength(action === "plain-interrupt" ? 1 : 0);
    }).pipe(Effect.provide(layer)),
);

it.effect("replays a definite refusal after archiving its target without another send", () =>
  Effect.gen(function* () {
    const orch = yield* Orchestrator.OrchestratorV2;
    const tasks = yield* Service.ThreadTaskService;
    const threads = yield* Threads.ThreadManagementService;
    const a = yield* createThread("refusal-subscriber");
    const b = yield* createThread("refusal-target");
    using sends = vi.spyOn(threads, "sendToThread");
    const request = {
      targetThreadId: b.id,
      message: "/compact",
      outputSchema: { type: "object" },
      clientRequestId: "refused",
    };
    const first = yield* tasks.dispatch(a, request, "target").pipe(Effect.flip);
    expect(first.code).toBe("invalid_request");
    yield* orch.dispatch({
      type: "thread.archive",
      threadId: b.id,
      commandId: CommandId.make("archive-refused"),
    });
    const retry = yield* tasks.dispatch(a, request, "target").pipe(Effect.flip);
    expect([retry.code, retry.message]).toEqual([first.code, first.message]);
    expect(sends).toHaveBeenCalledTimes(1);
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["thread.stop", "held-interrupt", "plain-interrupt"] as const)(
  "hydrates the committed %s receipt when the reactor missed its callback",
  (kind) =>
    Effect.gen(function* () {
      const orch = yield* Orchestrator.OrchestratorV2;
      const service = yield* Service.ThreadTaskService;
      const reactor = yield* Reactor.ThreadTaskReactor;
      const caller = yield* createThread("cold-caller");
      const peer = yield* createThread("cold-peer");
      const task = yield* service.dispatch(
        caller,
        { targetThreadId: peer.id, message: "Check status." },
        "peer",
      );
      if (kind === "thread.stop") {
        yield* orch.dispatch({
          type: "thread.stop",
          threadId: caller.id,
          commandId: CommandId.make("cold-stop"),
        });
      } else {
        yield* orch.dispatch({
          type: "message.dispatch",
          threadId: caller.id,
          commandId: CommandId.make("cold-start"),
          messageId: MessageId.make("cold-message"),
          createdBy: "user",
          creationSource: "web",
          text: "Continue.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        const [run] = (yield* orch.getThreadRecords(caller.id, ["runs"])).runs;
        yield* orch.dispatch({
          type: "run.interrupt",
          threadId: caller.id,
          runId: run!.id,
          commandId: CommandId.make("cold-interrupt"),
          holdQueue: kind === "held-interrupt",
        });
      }
      yield* reactor.start();
      const { items } = yield* service.list(caller.id, { state: "all" });
      expect(items[0]).toMatchObject({
        threadTaskId: task.threadTaskId,
        state: kind === "plain-interrupt" ? "working" : "cancelled",
      });
    }).pipe(Effect.provide(layer)),
);

it.effect.each(["retry", "lost"] as const)("recovers a reservation before send (%s)", (path) =>
  Effect.gen(function* () {
    const { caller, target, dispatch } = yield* taskPair;
    const threads = yield* Threads.ThreadManagementService;
    const orch = yield* Orchestrator.OrchestratorV2;
    const receipts = yield* Receipts.CommandReceiptStoreV2;
    const sql = yield* sqlClient;
    using sends = vi.spyOn(threads, "sendToThread").mockImplementationOnce((input) =>
      Effect.fail(
        new Orchestrator.OrchestratorDispatchError({
          commandId: input.commandId,
          commandType: "message.dispatch",
          cause: "SQLITE_BUSY",
        }),
      ),
    );
    expect((yield* dispatch().pipe(Effect.flip)).code).toBe("orchestration_error");
    const [row] = yield* sql<{
      target_command_id: CommandId;
      state: string;
      target_run_id: string | null;
    }>`SELECT target_command_id,state,target_run_id FROM t4_thread_task_rounds`;
    expect(row).toMatchObject({ state: "dispatching", target_run_id: null });
    expect(Option.isNone(yield* receipts.getByCommandId(row!.target_command_id))).toBe(true);
    if (path === "retry") {
      const sent = yield* dispatch();
      expect(sends).toHaveBeenCalledTimes(2);
      expect(sends.mock.calls[1]?.[0]).toEqual(sends.mock.calls[0]?.[0]);
      expect((yield* orch.getThreadRecords(target.id, ["runs"])).runs).toMatchObject([
        { id: sent.targetRunId, userMessageId: sent.targetMessageId },
      ]);
      expect(yield* sql`SELECT target_run_id,state FROM t4_thread_task_rounds`).toEqual([
        { target_run_id: sent.targetRunId, state: "working" },
      ]);
    } else {
      yield* TestClock.adjust(59_999);
      yield* coldSweep;
      expect(yield* wakeMessages(caller.id)).toHaveLength(0);
      yield* TestClock.adjust(1);
      yield* coldSweep;
      yield* coldSweep;
      expect(yield* sql`SELECT state,terminal_reason FROM t4_thread_task_rounds`).toEqual([
        { state: "failed", terminal_reason: "dispatch_lost" },
      ]);
      const wakes = yield* wakeMessages(caller.id);
      expect(wakes).toHaveLength(1);
      expect(yield* decodePayload(wakes[0]!.text)).toMatchObject({
        outcome: "failed",
        reason: "dispatch_lost",
      });
      expect(sends).toHaveBeenCalledTimes(1);
    }
  }).pipe(Effect.provide(layer)),
);

it.effect("recovers the accepted run and its original delivery after bindRun fails to commit", () =>
  Effect.gen(function* () {
    const { caller, target, dispatch } = yield* taskPair;
    const sql = yield* sqlClient;
    const orch = yield* Orchestrator.OrchestratorV2;
    yield* sql`CREATE TRIGGER crash_bind BEFORE UPDATE OF target_run_id ON t4_thread_task_rounds BEGIN SELECT RAISE(ABORT,'injected bind failure'); END`;
    expect((yield* dispatch().pipe(Effect.flip)).code).toBe("orchestration_error");
    const [run] = (yield* orch.getThreadRecords(target.id, ["runs"])).runs;
    expect(
      yield* sql`SELECT state,target_run_id,target_message_id FROM t4_thread_task_rounds`,
    ).toEqual([
      { state: "dispatching", target_run_id: null, target_message_id: run!.userMessageId },
    ]);
    yield* sql`DROP TRIGGER crash_bind`;
    yield* updateRun(target.id, run!.id, { status: "completed" });
    yield* coldSweep;
    yield* coldSweep;
    expect(
      yield* sql`SELECT state,target_run_id,dispatch_status FROM t4_thread_task_rounds`,
    ).toEqual([{ state: "completed", target_run_id: run!.id, dispatch_status: run!.status }]);
    const wakes = yield* wakeMessages(caller.id);
    expect(wakes).toHaveLength(1);
    expect(yield* decodePayload(wakes[0]!.text)).toMatchObject({
      outcome: "completed",
      effectiveRunId: run!.id,
    });
  }).pipe(Effect.provide(layer)),
);

it.effect("observes a run which finishes inside sendToThread before the initial bind", () =>
  Effect.gen(function* () {
    const { caller, target, dispatch } = yield* taskPair;
    const threads = yield* Threads.ThreadManagementService;
    const send = threads.sendToThread;
    const context = yield* Effect.context<EventSink.EventSinkV2 | Orchestrator.OrchestratorV2>();
    using _finish = vi
      .spyOn(threads, "sendToThread")
      .mockImplementation((input) =>
        send(input).pipe(
          Effect.tap((result) =>
            updateRun(target.id, result.run.id, { status: "completed" }).pipe(
              Effect.provide(context),
              Effect.orDie,
            ),
          ),
        ),
      );
    const task = yield* dispatch();
    const wakes = yield* wakeMessages(caller.id);
    expect(wakes).toHaveLength(1);
    expect(yield* decodePayload(wakes[0]!.text)).toMatchObject({
      outcome: "completed",
      effectiveRunId: task.targetRunId,
    });
  }).pipe(Effect.provide(layer)),
);

it.effect("a competing follow-up cannot acquire round two while its owner is sending", () =>
  Effect.gen(function* () {
    const { caller, target, request, dispatch, service } = yield* taskPair;
    const task = yield* dispatch();
    yield* updateRun(target.id, task.targetRunId, { status: "completed" });
    yield* (yield* Reactor.ThreadTaskReactor).reconcileTask(task.threadTaskId);
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const threads = yield* Threads.ThreadManagementService;
    const send = threads.sendToThread;
    using sends = vi
      .spyOn(threads, "sendToThread")
      .mockImplementation((input) =>
        Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(send(input)),
        ),
      );
    const followUp = (clientRequestId: string) =>
      service.dispatch(
        caller,
        { ...request, threadTaskId: task.threadTaskId, clientRequestId },
        target.title,
      );
    const owner = yield* followUp("winner").pipe(Effect.forkChild);
    yield* Deferred.await(entered);
    expect((yield* followUp("contender").pipe(Effect.flip)).code).toBe("invalid_request");
    yield* Deferred.succeed(release, undefined);
    expect(yield* Fiber.join(owner)).toMatchObject({ round: 2, threadTaskId: task.threadTaskId });
    expect(sends).toHaveBeenCalledTimes(1);
    const sql = yield* sqlClient;
    expect(yield* sql`SELECT round,request_key FROM t4_thread_task_rounds ORDER BY round`).toEqual([
      { round: 1, request_key: "initial" },
      { round: 2, request_key: "winner" },
    ]);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "limits each subscriber to sixteen active tasks and releases capacity on cancellation",
  () =>
    Effect.gen(function* () {
      const { caller, target, request, service } = yield* taskPair;
      const first = yield* Effect.forEach(
        Array.from({ length: 16 }, (_, i) => i),
        (i) => service.dispatch(caller, { ...request, clientRequestId: String(i) }, target.title),
      );
      const threads = yield* Threads.ThreadManagementService;
      using sends = vi.spyOn(threads, "sendToThread");
      const overflow = () => service.dispatch(caller, request, target.title);
      expect(yield* overflow().pipe(Effect.flip)).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("16"),
      });
      expect(sends).not.toHaveBeenCalled();
      const other = yield* createThread("other subscriber");
      yield* service.dispatch(other, request, target.title);
      yield* service.unwatch(caller.id, { threadTaskId: first[0]!.threadTaskId });
      yield* overflow();
      expect((yield* service.list(caller.id, {})).items).toHaveLength(16);
    }).pipe(Effect.provide(layer)),
);

it.effect.each(["web", "mobile"] as const)(
  "preserves depth across a server wake and resets on %s input",
  (source) =>
    Effect.gen(function* () {
      const service = yield* Service.ThreadTaskService;
      const peers = yield* Effect.forEach(["a", "b", "c", "d", "e", "f", "g"], (name) =>
        createThread(name),
      );
      yield* sendMessage(peers[0]!.id, "human starts", source);
      const handoff = (i: number) =>
        service.dispatch(
          peers[i]!,
          {
            targetThreadId: peers[i + 1]!.id,
            message: "Continue.",
            clientRequestId: "next",
          },
          peers[i + 1]!.title,
        );
      for (let i = 0; i < 5; i++) {
        yield* TestClock.adjust(1);
        expect((yield* handoff(i)).chainDepth).toBe(i + 1);
      }
      yield* TestClock.adjust(1);
      yield* sendMessage(peers[5]!.id, "server finished background work", "server");
      expect(yield* handoff(5).pipe(Effect.flip)).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("depth"),
      });
      yield* TestClock.adjust(1);
      yield* sendMessage(peers[5]!.id, "human starts a new chain", source);
      expect((yield* handoff(5)).chainDepth).toBe(1);
    }).pipe(Effect.provide(layer)),
);

it.effect("does not falsely fail a slow in-flight sendToThread as dispatch_lost after 60s", () =>
  Effect.gen(function* () {
    const service = yield* Service.ThreadTaskService;
    const reactor = yield* Reactor.ThreadTaskReactor;
    const threads = yield* Threads.ThreadManagementService;
    const a = yield* createThread("slow-send-subscriber");
    const b = yield* createThread("slow-send-target");
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const original = threads.sendToThread;
    using _spy = vi
      .spyOn(threads, "sendToThread")
      .mockImplementation((input) =>
        Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(original(input)),
        ),
      );
    const fiber = yield* service
      .dispatch(a, { targetThreadId: b.id, message: "Slow worktree restore." }, "target")
      .pipe(Effect.forkChild);
    yield* Deferred.await(entered);
    const [pendingTask] = (yield* service.list(a.id, { state: "active" })).items;
    expect(pendingTask?.state).toBe("dispatching");
    yield* TestClock.adjust("65 seconds");
    yield* reactor.reconcileTask(pendingTask!.threadTaskId);
    expect((yield* service.list(a.id, { state: "all" })).items[0]).toMatchObject({
      threadTaskId: pendingTask!.threadTaskId,
      state: "dispatching",
    });
    expect(yield* wakeMessages(a.id)).toHaveLength(0);
    yield* Deferred.succeed(release, undefined);
    const result = yield* Fiber.join(fiber);
    expect(result.threadTaskId).toBe(pendingTask!.threadTaskId);
    expect((yield* service.list(a.id, { state: "active" })).items[0]).toMatchObject({
      threadTaskId: result.threadTaskId,
      state: "working",
      targetRunId: result.targetRunId,
    });
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "trips the circuit breaker after three consecutive failed rounds while preserving idempotent replay and fresh dispatches",
  () =>
    Effect.gen(function* () {
      const { caller, target, request, service } = yield* taskPair;
      const reactor = yield* Reactor.ThreadTaskReactor;
      const threads = yield* Threads.ThreadManagementService;
      const sql = yield* sqlClient;
      yield* sendMessage(caller.id, "start task", "web");

      const round1 = yield* service.dispatch(
        caller,
        { ...request, clientRequestId: "fail-1" },
        target.title,
      );
      yield* updateRun(target.id, round1.targetRunId, { status: "failed" });
      yield* reactor.reconcileTask(round1.threadTaskId);

      const round2 = yield* service.dispatch(
        caller,
        { ...request, threadTaskId: round1.threadTaskId, clientRequestId: "fail-2" },
        target.title,
      );
      yield* sql`UPDATE t4_thread_task_rounds SET state='redirected' WHERE task_id=${round1.threadTaskId} AND round=${round2.round}`;
      yield* sql`UPDATE t4_thread_tasks SET state='redirected',terminal_reason='redirected' WHERE id=${round1.threadTaskId}`;

      const round3 = yield* service.dispatch(
        caller,
        { ...request, threadTaskId: round1.threadTaskId, clientRequestId: "fail-3" },
        target.title,
      );
      yield* updateRun(target.id, round3.targetRunId, { status: "failed" });
      yield* reactor.reconcileTask(round1.threadTaskId);

      using sends = vi.spyOn(threads, "sendToThread");
      const blocked = yield* service
        .dispatch(
          caller,
          { ...request, threadTaskId: round1.threadTaskId, clientRequestId: "fail-4" },
          target.title,
        )
        .pipe(Effect.flip);
      expect(blocked).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("circuit breaker"),
      });
      expect(sends).not.toHaveBeenCalled();

      // Replaying an already-accepted request key still returns its original receipt.
      expect(
        yield* service.dispatch(
          caller,
          { ...request, threadTaskId: round1.threadTaskId, clientRequestId: "fail-3" },
          target.title,
        ),
      ).toEqual(round3);
      expect(sends).not.toHaveBeenCalled();

      // Starting a brand-new task (without reusing the tripped threadTaskId) remains allowed.
      const fresh = yield* service.dispatch(
        caller,
        { ...request, clientRequestId: "fresh-after-breaker" },
        target.title,
      );
      expect(fresh.threadTaskId).not.toBe(round1.threadTaskId);
      expect(fresh.round).toBe(1);
      expect(sends).toHaveBeenCalledTimes(1);
    }).pipe(Effect.provide(layer)),
);

it.effect("resets the consecutive failure streak when an intervening round completes", () =>
  Effect.gen(function* () {
    const { caller, target, request, service } = yield* taskPair;
    const reactor = yield* Reactor.ThreadTaskReactor;
    yield* sendMessage(caller.id, "start task", "web");

    const round1 = yield* service.dispatch(
      caller,
      { ...request, clientRequestId: "streak-1" },
      target.title,
    );
    yield* updateRun(target.id, round1.targetRunId, { status: "failed" });
    yield* reactor.reconcileTask(round1.threadTaskId);

    const round2 = yield* service.dispatch(
      caller,
      { ...request, threadTaskId: round1.threadTaskId, clientRequestId: "streak-2" },
      target.title,
    );
    yield* updateRun(target.id, round2.targetRunId, { status: "completed" });
    yield* reactor.reconcileTask(round1.threadTaskId);

    const round3 = yield* service.dispatch(
      caller,
      { ...request, threadTaskId: round1.threadTaskId, clientRequestId: "streak-3" },
      target.title,
    );
    yield* updateRun(target.id, round3.targetRunId, { status: "failed" });
    yield* reactor.reconcileTask(round1.threadTaskId);

    const round4 = yield* service.dispatch(
      caller,
      { ...request, threadTaskId: round1.threadTaskId, clientRequestId: "streak-4" },
      target.title,
    );
    yield* updateRun(target.id, round4.targetRunId, { status: "failed" });
    yield* reactor.reconcileTask(round1.threadTaskId);

    // Total failures = 3, but only 2 consecutive since round 2 completed, so round 5 is allowed.
    const round5 = yield* service.dispatch(
      caller,
      { ...request, threadTaskId: round1.threadTaskId, clientRequestId: "streak-5" },
      target.title,
    );
    expect(round5).toMatchObject({ threadTaskId: round1.threadTaskId, round: 5 });
  }).pipe(Effect.provide(layer)),
);
