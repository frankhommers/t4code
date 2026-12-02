import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  IsoDateTime,
  MessageId,
  NodeId,
  NonNegativeInt,
  ProviderSessionId,
  RuntimeRequestId,
  type OrchestrationV2RuntimeRequest,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import type * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import { vi } from "vite-plus/test";
import * as Receipts from "../../orchestration-v2/CommandReceiptStore.ts";
import * as Outbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import {
  coldSweep,
  awaitWake,
  instanceId,
  layer,
  sendMessage,
  sqlClient,
  decodePayload,
  taskPair,
  updateRun,
  wakeMessages,
} from "./ThreadTask.testkit.ts";
import * as Reactor from "./ThreadTaskReactor.ts";

it.effect("a cold sweep flushes the frozen, pending outbox entry exactly once", () =>
  Effect.gen(function* () {
    const { caller, target, dispatch } = yield* taskPair;
    const task = yield* dispatch();
    const orch = yield* Orchestrator.OrchestratorV2;
    const reactor = yield* Reactor.ThreadTaskReactor;
    const sql = yield* sqlClient;
    yield* updateRun(target.id, task.targetRunId, { status: "completed" });
    const entered = yield* Deferred.make<void>();
    {
      using _crash = vi
        .spyOn(orch, "dispatch")
        .mockImplementationOnce(() =>
          Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
        );
      const flushing = yield* reactor.reconcileTask(task.threadTaskId).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      yield* Fiber.interrupt(flushing);
    }
    const [wake] = yield* sql<{
      message_id: string;
      payload_text: string;
      notification_json: string;
      delivery_status: string;
    }>`SELECT * FROM t4_thread_task_wakes`;
    expect(wake?.delivery_status).toBe("pending");
    expect(yield* wakeMessages(caller.id)).toHaveLength(0);
    yield* sql`UPDATE t4_thread_tasks SET resume_hint='changed after enqueue' WHERE id=${task.threadTaskId}`;
    yield* coldSweep;
    yield* coldSweep;
    expect(yield* wakeMessages(caller.id)).toMatchObject([
      {
        id: wake!.message_id,
        text: wake!.payload_text,
        notification: yield* decodePayload(wake!.notification_json),
      },
    ]);
    expect(yield* sql`SELECT delivery_status FROM t4_thread_task_wakes`).toEqual([
      { delivery_status: "committed" },
    ]);
  }).pipe(Effect.provide(layer)),
);

it.effect.each([
  ["SQLITE_BUSY: database temporarily unavailable", 3],
  ["Permanent refusal: subscriber cannot accept this message", 1],
] as const)("bounds re-minting for a previously rejected receipt (%s)", ([detail, count]) =>
  Effect.gen(function* () {
    const { caller, target, dispatch } = yield* taskPair;
    const task = yield* dispatch();
    const orch = yield* Orchestrator.OrchestratorV2;
    const reactor = yield* Reactor.ThreadTaskReactor;
    const receipts = yield* Receipts.CommandReceiptStoreV2;
    const sql = yield* sqlClient;
    const send = orch.dispatch;
    using attempts = vi.spyOn(orch, "dispatch").mockImplementation((command) =>
      Effect.gen(function* () {
        yield* receipts
          .upsert({
            commandId: command.commandId,
            threadId: caller.id,
            commandType: command.type,
            status: "rejected",
            error: detail,
            resultSequence: NonNegativeInt.make(0),
            acceptedAt: yield* DateTime.now,
          })
          .pipe(Effect.orDie);
        return yield* send(command);
      }),
    );
    yield* updateRun(target.id, task.targetRunId, { status: "completed" });
    for (let i = 0; i < 4; i++) yield* reactor.reconcileTask(task.threadTaskId);
    expect(attempts).toHaveBeenCalledTimes(count);
    const rows = yield* sql<{
      command_id: string;
      message_id: string;
      attempt_count: number;
      delivery_status: string;
      error_reason: string;
      payload_text: string;
    }>`SELECT * FROM t4_thread_task_wakes ORDER BY wake_seq`;
    expect(rows.map((row) => row.attempt_count)).toEqual(count === 1 ? [0] : [0, 1, 2]);
    expect(new Set(rows.map((row) => row.command_id)).size).toBe(count);
    expect(new Set(rows.map((row) => row.message_id)).size).toBe(count);
    expect(new Set(rows.map((row) => row.payload_text)).size).toBe(1);
    for (const row of rows)
      expect(row).toMatchObject({ delivery_status: "rejected", error_reason: "receipt_rejected" });
    expect(yield* wakeMessages(caller.id)).toHaveLength(0);
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["permanent", "opaque", "committed transient"] as const)(
  "attributes a transient cause only to its own durable rejection (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const { target, dispatch, caller } = yield* taskPair;
      const task = yield* dispatch();
      const reactor = yield* Reactor.ThreadTaskReactor;
      const orch = yield* Orchestrator.OrchestratorV2;
      const receipts = yield* Receipts.CommandReceiptStoreV2;
      const sql = yield* sqlClient;
      yield* updateRun(target.id, task.targetRunId, { status: "completed" });
      const rejectReceipt = (commandId: CommandId, error: string) =>
        Effect.gen(function* () {
          yield* receipts.insertIfAbsent({
            commandId,
            commandType: "message.dispatch",
            threadId: caller.id,
            status: "rejected",
            error,
            resultSequence: NonNegativeInt.make(0),
            acceptedAt: yield* DateTime.now,
          });
        });
      const busy = (commandId: CommandId) =>
        new Orchestrator.OrchestratorDispatchError({
          commandId,
          commandType: "message.dispatch",
          cause: "SQLITE_BUSY",
        });
      using sends = vi.spyOn(orch, "dispatch").mockImplementationOnce((command) => {
        const failure = busy(command.commandId);
        return (
          scenario === "committed transient"
            ? rejectReceipt(command.commandId, failure.message)
            : Effect.void
        ).pipe(Effect.orDie, Effect.andThen(Effect.fail(failure)));
      });
      yield* reactor.reconcileTask(task.threadTaskId);
      const [wake] = yield* sql<{
        command_id: CommandId;
        delivery_status: string;
      }>`SELECT command_id,delivery_status FROM t4_thread_task_wakes`;
      expect(wake?.delivery_status).toBe("pending");
      if (scenario !== "committed transient") {
        expect((yield* receipts.getByCommandId(wake!.command_id))._tag).toBe("None");
        yield* rejectReceipt(
          wake!.command_id,
          scenario === "opaque"
            ? busy(wake!.command_id).message
            : "Cannot queue messages behind an active run.",
        );
      }
      yield* reactor.reconcileTask(task.threadTaskId);
      yield* reactor.reconcileTask(task.threadTaskId);
      const reminted = scenario === "committed transient";
      expect(
        yield* sql`SELECT delivery_status,attempt_count FROM t4_thread_task_wakes ORDER BY wake_seq`,
      ).toEqual([
        { delivery_status: "rejected", attempt_count: 0 },
        ...(reminted ? [{ delivery_status: "committed", attempt_count: 1 }] : []),
      ]);
      expect(sends).toHaveBeenCalledTimes(reminted ? 3 : 2);
      expect(yield* wakeMessages(caller.id)).toHaveLength(reminted ? 1 : 0);
    }).pipe(Effect.provide(layer)),
);

it.effect.each(["queued", "running", "completed"] as const)(
  "R2 %s cannot settle or delay R1",
  (status) =>
    Effect.gen(function* () {
      const { caller, target, dispatch } = yield* taskPair;
      const task = yield* dispatch();
      const reactor = yield* Reactor.ThreadTaskReactor;
      const r2 = yield* sendMessage(target.id, "unrelated");
      expect(r2.status).toBe("queued");
      if (status !== "queued") yield* updateRun(target.id, r2.id, { status });
      yield* reactor.reconcileTask(task.threadTaskId);
      expect(yield* wakeMessages(caller.id)).toHaveLength(0);
      yield* updateRun(target.id, task.targetRunId, { status: "completed" });
      yield* reactor.reconcileTask(task.threadTaskId);
      const wakes = yield* wakeMessages(caller.id);
      expect(wakes).toHaveLength(1);
      expect(yield* decodePayload(wakes[0]!.text)).toMatchObject({
        effectiveRunId: task.targetRunId,
        outcome: "completed",
      });
    }).pipe(Effect.provide(layer)),
);

const submitOutput = Effect.fn("ThreadTasksTest.submitOutput")(function* (
  threadId: ThreadId,
  runId: RunId,
  value: Schema.Json,
) {
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  yield* sink.write({
    events: [
      {
        id: EventId.make("output:" + runId),
        type: "run.output-submitted",
        threadId,
        runId,
        providerInstanceId: instanceId,
        occurredAt: now,
        payload: {
          runId,
          output: { value, submittedAt: IsoDateTime.make(DateTime.formatIso(now)) },
        },
      },
    ],
  });
});

it.effect(
  "a restart that replaced the bound prompt reports a redirect and excludes its output",
  () =>
    Effect.gen(function* () {
      const { caller, target, request, service } = yield* taskPair;
      const task = yield* service.dispatch(
        caller,
        { ...request, outputSchema: { type: "object" } },
        target.title,
      );
      const reactor = yield* Reactor.ThreadTaskReactor;
      yield* updateRun(target.id, task.targetRunId, {
        userMessageId: MessageId.make("replacement"),
      });
      yield* submitOutput(target.id, task.targetRunId, {
        reply: "Answer to the replacement prompt.",
      });
      yield* reactor.reconcileTask(task.threadTaskId);
      yield* updateRun(target.id, task.targetRunId, { status: "completed" });
      yield* reactor.reconcileTask(task.threadTaskId);
      const wakes = yield* wakeMessages(caller.id);
      expect(wakes).toHaveLength(1);
      const payload = yield* decodePayload(wakes[0]!.text);
      expect(payload).toMatchObject({
        effectiveRunId: task.targetRunId,
        outcome: "redirected",
        reason: "run_redirected",
      });
      expect(payload).not.toHaveProperty("output");
    }).pipe(Effect.provide(layer)),
);

const writeRequest = Effect.fn("ThreadTasksTest.writeRequest")(function* (
  threadId: ThreadId,
  runId: RunId,
  key: string,
  kind: OrchestrationV2RuntimeRequest["kind"],
  status: "resolved" | "pending" = "pending",
  live = true,
) {
  const now = yield* DateTime.now;
  const sink = yield* EventSink.EventSinkV2;
  const nodeId = NodeId.make("node:" + key);
  const id = RuntimeRequestId.make(key);
  const base = { threadId, runId, nodeId, providerInstanceId: instanceId, occurredAt: now };
  yield* sink.write({
    events: [
      ...(status === "pending"
        ? [
            {
              ...base,
              id: EventId.make("node:" + key),
              type: "node.updated" as const,
              payload: {
                id: nodeId,
                threadId,
                runId,
                rootNodeId: nodeId,
                parentNodeId: null,
                kind: "tool_call" as const,
                status: "waiting" as const,
                countsForRun: true,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                runtimeRequestId: id,
                checkpointScopeId: null,
                startedAt: now,
                completedAt: null,
              },
            },
          ]
        : []),
      {
        ...base,
        id: EventId.make(key + ":" + status),
        type: "runtime-request.updated",
        payload: {
          id,
          nodeId,
          kind,
          status,
          providerTurnId: null,
          nativeRequestRef: null,
          createdAt: now,
          resolvedAt: status === "resolved" ? now : null,
          responseCapability: live
            ? { type: "live", providerSessionId: ProviderSessionId.make("session") }
            : { type: "message" },
        },
      },
    ],
  });
});

it.effect.each(["resolve", "complete"] as const)(
  "retires queued blocked wakes independently on %s",
  (ending) =>
    Effect.gen(function* () {
      const { caller, target, dispatch, service } = yield* taskPair;
      const busy = yield* sendMessage(caller.id, "subscriber busy");
      const task = yield* dispatch();
      const r2 = yield* sendMessage(target.id, "unrelated");
      const reactor = yield* Reactor.ThreadTaskReactor;
      const reconcile = () => reactor.reconcileTask(task.threadTaskId);
      const state = () =>
        service.list(caller.id, { state: "all" }).pipe(Effect.map((r) => r.items[0]!.state));
      const orch = yield* Orchestrator.OrchestratorV2;
      const sql = yield* sqlClient;
      yield* writeRequest(target.id, task.targetRunId, "q1", "user_input");
      yield* writeRequest(target.id, task.targetRunId, "q2", "permission");
      yield* writeRequest(target.id, r2.id, "other", "permission");
      yield* writeRequest(target.id, task.targetRunId, "tool", "dynamic_tool_call");
      yield* writeRequest(
        target.id,
        task.targetRunId,
        "message-only",
        "permission",
        "pending",
        false,
      );
      yield* reconcile();
      yield* reconcile();
      const messages = yield* wakeMessages(caller.id);
      const wakes = yield* Effect.forEach(messages, (m) =>
        decodePayload(m.text).pipe(Effect.map((payload) => ({ payload, runId: m.runId }))),
      );
      expect(wakes.map((w) => [w.payload.requestId, w.payload.kind]).sort()).toEqual([
        ["q1", "user_input"],
        ["q2", "permission"],
      ]);
      const [q1, q2] = ["q1", "q2"].map((id) => wakes.find((w) => w.payload.requestId === id)!);
      const runStates = () =>
        orch
          .getThreadRecords(caller.id, ["runs"])
          .pipe(
            Effect.map(({ runs }) =>
              [q1!.runId, q2!.runId].map((id) => runs.find((r) => r.id === id)?.status),
            ),
          );
      expect(yield* runStates()).toEqual(["queued", "queued"]);
      expect(yield* state()).toBe("blocked");
      yield* writeRequest(target.id, task.targetRunId, "q1", "user_input", "resolved");
      yield* reconcile();
      expect(yield* state()).toBe("blocked");
      expect(yield* runStates()).toEqual(["cancelled", "queued"]);
      if (ending === "resolve")
        yield* writeRequest(target.id, task.targetRunId, "q2", "permission", "resolved");
      else yield* updateRun(target.id, task.targetRunId, { status: "completed" });
      yield* reconcile();
      yield* reconcile();
      expect(yield* state()).toBe(ending === "resolve" ? "working" : "completed");
      expect(yield* runStates()).toEqual(["cancelled", "cancelled"]);
      expect(
        yield* sql`SELECT delivery_status,error_reason FROM t4_thread_task_wakes WHERE kind='blocked'`,
      ).toEqual([
        { delivery_status: "voided", error_reason: null },
        { delivery_status: "voided", error_reason: null },
      ]);
      expect(yield* sql`SELECT kind FROM t4_thread_task_wakes WHERE kind='terminal'`).toHaveLength(
        ending === "complete" ? 1 : 0,
      );
      expect(
        (yield* orch.getThreadRecords(caller.id, ["runs"])).runs.find((r) => r.id === busy.id)
          ?.status,
      ).toBe(busy.status);
    }).pipe(Effect.provide(layer)),
);

it.effect("a held target queue notifies the subscriber once", () =>
  Effect.gen(function* () {
    const { caller, target, dispatch } = yield* taskPair;
    yield* sendMessage(target.id, "busy");
    const task = yield* dispatch();
    expect(task.delivery).toBe("queued");
    yield* updateRun(target.id, task.targetRunId, { queueHeld: true });
    const reactor = yield* Reactor.ThreadTaskReactor;
    yield* reactor.reconcileTask(task.threadTaskId);
    yield* reactor.reconcileTask(task.threadTaskId);
    const wakes = yield* wakeMessages(caller.id);
    expect(wakes).toHaveLength(1);
    expect(yield* decodePayload(wakes[0]!.text)).toMatchObject({
      kind: "queue_held",
      outcome: "blocked",
      effectiveRunId: task.targetRunId,
    });
  }).pipe(Effect.provide(layer)),
);

it.effect.each([8000, 8001])(
  "waits for structured output and respects its encoded size (%i bytes)",
  (size) =>
    Effect.gen(function* () {
      const { caller, target, request, service } = yield* taskPair;
      const task = yield* service.dispatch(
        caller,
        { ...request, outputSchema: { type: "object" } },
        target.title,
      );
      const reactor = yield* Reactor.ThreadTaskReactor;
      const sink = yield* EventSink.EventSinkV2;
      yield* updateRun(target.id, task.targetRunId, { status: "completed" });
      yield* reactor.reconcileTask(task.threadTaskId);
      expect((yield* service.list(caller.id, {})).items[0]?.state).toBe("working");
      expect(yield* wakeMessages(caller.id)).toHaveLength(0);
      yield* reactor.start();
      const cursor = yield* sink.latestSequence();
      const value = { text: "界".repeat(2600) };
      value.text += "x".repeat(
        size - Buffer.byteLength(value.text) - Buffer.byteLength('{"text":""}'),
      );
      yield* submitOutput(target.id, task.targetRunId, value);
      yield* awaitWake(caller.id, cursor);
      yield* reactor.reconcileTask(task.threadTaskId);
      const wakes = yield* wakeMessages(caller.id);
      expect(wakes).toHaveLength(1);
      const payload = yield* decodePayload(wakes[0]!.text);
      expect(payload).toMatchObject({
        outcome: "completed",
        ...(size === 8000 ? { output: value } : { outputOmitted: true }),
      });
      expect(payload).not.toHaveProperty(size === 8000 ? "outputOmitted" : "output");
    }).pipe(Effect.provide(layer)),
);

it.effect("follows a two-hop restart chain until the last continuation finishes", () =>
  Effect.gen(function* () {
    const { caller, target, dispatch, service } = yield* taskPair;
    const task = yield* dispatch();
    const reactor = yield* Reactor.ThreadTaskReactor;
    let parent = task.targetRunId;
    for (let i = 0; i < 2; i++) {
      yield* updateRun(target.id, parent, { status: "interrupted" });
      const continuation = yield* sendMessage(
        target.id,
        "message:restart-continuation:" + parent,
        "server",
      );
      yield* updateRun(target.id, continuation.id, { restartContinuationOfRunId: parent });
      yield* reactor.reconcileTask(task.threadTaskId);
      expect(yield* wakeMessages(caller.id)).toHaveLength(0);
      expect((yield* service.list(caller.id, {})).items[0]?.state).toBe("working");
      parent = continuation.id;
    }
    yield* updateRun(target.id, parent, { status: "completed" });
    yield* reactor.reconcileTask(task.threadTaskId);
    yield* reactor.reconcileTask(task.threadTaskId);
    const wakes = yield* wakeMessages(caller.id);
    expect(wakes).toHaveLength(1);
    expect(yield* decodePayload(wakes[0]!.text)).toMatchObject({
      effectiveRunId: parent,
      outcome: "completed",
    });
  }).pipe(Effect.provide(layer)),
);

it.effect("a declined restart wakes its waiter even when settlement emits no domain event", () =>
  Effect.gen(function* () {
    const { caller, target, dispatch } = yield* taskPair;
    const task = yield* dispatch();
    const outbox = yield* Outbox.EffectOutboxV2;
    const reactor = yield* Reactor.ThreadTaskReactor;
    const orch = yield* Orchestrator.OrchestratorV2;
    const effectId = "effect:restart-continuation:" + task.targetRunId;
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("restart"),
        threadId: target.id,
        request: { type: "provider-runtime.continue", sourceRunId: task.targetRunId },
      },
    ]);
    yield* updateRun(target.id, task.targetRunId, { status: "interrupted" });
    const waiting = yield* Deferred.make<void>();
    const awaitRestart = orch.awaitRestartContinuation;
    using wait = vi
      .spyOn(orch, "awaitRestartContinuation")
      .mockImplementation((run) =>
        Deferred.succeed(waiting, undefined).pipe(Effect.andThen(awaitRestart(run))),
      );
    const cursor = yield* orch.getLatestEventSequence();
    yield* reactor.reconcileTask(task.threadTaskId);
    yield* Deferred.await(waiting);
    yield* reactor.reconcileTask(task.threadTaskId);
    expect(wait).toHaveBeenCalledTimes(1);
    expect(yield* wakeMessages(caller.id)).toHaveLength(0);
    const cancelled = yield* outbox.cancelUnsettled({
      threadId: target.id,
      effectTypes: ["provider-runtime.continue"],
      reason: "Restart declined",
    });
    expect(cancelled).toEqual([effectId]);
    yield* outbox.signalCancellations(cancelled);
    yield* awaitWake(caller.id, cursor);
    const wakes = yield* wakeMessages(caller.id);
    expect(wakes).toHaveLength(1);
    expect(yield* decodePayload(wakes[0]!.text)).toMatchObject({
      effectiveRunId: task.targetRunId,
      outcome: "failed",
      reason: "interrupted",
    });
  }).pipe(Effect.provide(layer)),
);

it.effect("a cold sweep expires the task at 24 hours and sends one terminal wake", () =>
  Effect.gen(function* () {
    const { caller, dispatch, service } = yield* taskPair;
    const task = yield* dispatch();
    yield* TestClock.adjust(86_399_999);
    yield* coldSweep;
    expect((yield* service.list(caller.id, {})).items[0]?.state).toBe("working");
    expect(yield* wakeMessages(caller.id)).toHaveLength(0);
    yield* TestClock.adjust(1);
    yield* coldSweep;
    yield* coldSweep;
    expect((yield* service.list(caller.id, { state: "all" })).items[0]).toMatchObject({
      state: "expired",
      terminalReason: "ttl_expired",
    });
    const wakes = yield* wakeMessages(caller.id);
    expect(wakes).toHaveLength(1);
    expect(yield* decodePayload(wakes[0]!.text)).toMatchObject({
      threadTaskId: task.threadTaskId,
      outcome: "expired",
      reason: "ttl_expired",
    });
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "prunes only terminal tasks strictly older than seven days and all their child rows",
  () =>
    Effect.gen(function* () {
      const { caller, target, request, service } = yield* taskPair;
      const reactor = yield* Reactor.ThreadTaskReactor;
      const sql = yield* sqlClient;
      const dispatch = (clientRequestId: string) =>
        service.dispatch(caller, { ...request, clientRequestId }, target.title);
      const finish = Effect.fnUntraced(function* (key: string) {
        const task = yield* dispatch(key);
        yield* updateRun(target.id, task.targetRunId, { status: "completed" });
        yield* reactor.reconcileTask(task.threadTaskId);
        return task.threadTaskId;
      });
      const old = yield* finish("old");
      yield* TestClock.adjust(1);
      const boundary = yield* finish("boundary");
      yield* TestClock.adjust("7 days");
      const active = (yield* dispatch("active")).threadTaskId;
      // An active row's last modification time alone must never make it eligible for deletion.
      yield* sql`UPDATE t4_thread_tasks SET updated_at=(SELECT updated_at FROM t4_thread_tasks WHERE id=${old}) WHERE id=${active}`;
      const taskIds = (table: string, column: string) =>
        sql<{ id: string }>`SELECT ${sql(column)} AS id FROM ${sql(table)} ORDER BY id`.pipe(
          Effect.map((rows) => rows.map((r) => r.id)),
        );
      const tables = [
        ["t4_thread_tasks", "id"],
        ["t4_thread_task_rounds", "task_id"],
        ["t4_thread_task_wakes", "task_id"],
        ["t4_thread_causal_budget", "task_id"],
      ] as const;
      const before = yield* Effect.forEach(tables, ([table, col]) => taskIds(table, col));
      for (const ids of before) expect(ids).toContain(old);
      yield* coldSweep;
      for (const [i, [table, col]] of tables.entries()) {
        expect(yield* taskIds(table, col)).toEqual(before[i]!.filter((id) => id !== old));
      }
      expect((yield* service.list(caller.id, { state: "all" })).items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ threadTaskId: boundary, state: "completed" }),
          expect.objectContaining({ threadTaskId: active, state: "working" }),
        ]),
      );
    }).pipe(Effect.provide(layer)),
);

it.effect.each(
  (["unwatch", "next round", "cold stop", "cold drain"] as const).flatMap((action) =>
    (["pending", "queued", "running", "completed"] as const)
      .filter((wake) => action !== "cold drain" || wake !== "pending")
      .map((wake) => ({ action, wake })),
  ),
)("$action records what happened to a $wake wake", ({ action, wake }) =>
  Effect.gen(function* () {
    const { caller, target, request, dispatch, service } = yield* taskPair;
    const orch = yield* Orchestrator.OrchestratorV2;
    const reactor = yield* Reactor.ThreadTaskReactor;
    const sql = yield* sqlClient;
    yield* sendMessage(caller.id, "subscriber busy");
    const task = yield* dispatch();
    yield* updateRun(target.id, task.targetRunId, { status: "completed" });
    yield* reactor.reconcileTask(task.threadTaskId);
    const [message] = yield* wakeMessages(caller.id);
    if (wake === "pending")
      yield* sql`UPDATE t4_thread_task_wakes SET delivery_status='pending',message_id='message:unsent'`;
    else if (wake !== "queued")
      yield* updateRun(caller.id, message!.runId!, {
        status: wake,
        startedAt: yield* DateTime.now,
      });
    yield* TestClock.adjust("1 second");
    if (action === "unwatch") yield* reactor.cancel(caller.id, "unwatched", task.threadTaskId);
    else if (action === "next round")
      yield* service.dispatch(
        caller,
        { ...request, clientRequestId: "second", threadTaskId: task.threadTaskId },
        target.title,
      );
    else {
      if (action === "cold stop")
        yield* orch.dispatch({
          type: "thread.stop",
          threadId: caller.id,
          commandId: CommandId.make("stop-while-down"),
        });
      else yield* sql`UPDATE t4_thread_task_wakes SET error_reason='cancel_queued'`;
      yield* coldSweep;
    }
    const kept = wake !== "pending" && wake !== "queued";
    expect(
      yield* sql`SELECT delivery_status,error_reason FROM t4_thread_task_wakes WHERE round=1`,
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
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps an executed blocked wake committed once its request is answered", () =>
  Effect.gen(function* () {
    const { caller, target, dispatch } = yield* taskPair;
    const reactor = yield* Reactor.ThreadTaskReactor;
    const sql = yield* sqlClient;
    yield* sendMessage(caller.id, "subscriber busy");
    const task = yield* dispatch();
    yield* writeRequest(target.id, task.targetRunId, "q1", "user_input");
    yield* reactor.reconcileTask(task.threadTaskId);
    const [message] = yield* wakeMessages(caller.id);
    yield* updateRun(caller.id, message!.runId!, {
      status: "completed",
      startedAt: yield* DateTime.now,
    });
    yield* writeRequest(target.id, task.targetRunId, "q1", "user_input", "resolved");
    yield* reactor.reconcileTask(task.threadTaskId);
    const [settled] = yield* sql<{
      delivery_status: string;
      error_reason: string | null;
      updated_at: string;
    }>`SELECT delivery_status,error_reason,updated_at FROM t4_thread_task_wakes`;
    expect(settled).toMatchObject({ delivery_status: "committed", error_reason: "executed" });

    // Subsequent target reconciliation and cancels must not re-withdraw or rewrite the settled row.
    yield* TestClock.adjust("1 minute");
    yield* reactor.reconcileTask(task.threadTaskId);
    yield* reactor.cancel(caller.id, "unwatched", task.threadTaskId);
    expect(
      yield* sql`SELECT delivery_status,error_reason,updated_at FROM t4_thread_task_wakes`,
    ).toEqual([settled]);
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["queued", "running", "completed"] as const)(
  "an unwatch racing an accepted wake settles its %s run",
  (status) =>
    Effect.gen(function* () {
      const { caller, target, dispatch } = yield* taskPair;
      const orch = yield* Orchestrator.OrchestratorV2;
      const reactor = yield* Reactor.ThreadTaskReactor;
      const sql = yield* sqlClient;
      yield* sendMessage(caller.id, "subscriber busy");
      const task = yield* dispatch();
      yield* updateRun(target.id, task.targetRunId, { status: "completed" });
      const send = orch.dispatch;
      let wakeRunId: RunId | undefined;
      using _race = vi.spyOn(orch, "dispatch").mockImplementation((command) =>
        command.type !== "message.dispatch"
          ? send(command)
          : send(command).pipe(
              Effect.tap(() =>
                Effect.gen(function* () {
                  const [message] = yield* wakeMessages(caller.id);
                  wakeRunId = message!.runId!;
                  if (status !== "queued")
                    yield* updateRun(caller.id, message!.runId!, {
                      status,
                      startedAt: yield* DateTime.now,
                    });
                  yield* reactor.cancel(caller.id, "unwatched", task.threadTaskId);
                }).pipe(Effect.provideContext(context), Effect.orDie),
              ),
            ),
      );
      const context = yield* Effect.context<Orchestrator.OrchestratorV2 | EventSink.EventSinkV2>();
      yield* reactor.reconcileTask(task.threadTaskId);
      expect(yield* sql`SELECT delivery_status,error_reason FROM t4_thread_task_wakes`).toEqual([
        {
          delivery_status: status === "completed" ? "committed" : "voided",
          error_reason: status === "completed" ? "executed" : null,
        },
      ]);
      if (status === "running") {
        expect(
          (yield* orch.getThreadRecords(caller.id, ["runs"])).runs.find((r) => r.id === wakeRunId)
            ?.status,
        ).toBe("interrupted");
      }
    }).pipe(Effect.provide(layer)),
);

it.effect("keeps cancel_queued when queued-run.cancel fails and settles it on the next sweep", () =>
  Effect.gen(function* () {
    const { caller, target, dispatch } = yield* taskPair;
    const orch = yield* Orchestrator.OrchestratorV2;
    const reactor = yield* Reactor.ThreadTaskReactor;
    const sql = yield* sqlClient;
    yield* sendMessage(caller.id, "subscriber busy");
    const task = yield* dispatch();
    yield* updateRun(target.id, task.targetRunId, { status: "completed" });
    yield* reactor.reconcileTask(task.threadTaskId);
    const [message] = yield* wakeMessages(caller.id);
    const send = orch.dispatch;
    {
      using _failOnce = vi
        .spyOn(orch, "dispatch")
        .mockImplementation((command) =>
          command.type === "queued-run.cancel"
            ? Effect.fail(new Error("transient cancel error") as never)
            : send(command),
        );
      yield* reactor.cancel(caller.id, "unwatched", task.threadTaskId);
    }
    expect(yield* sql`SELECT delivery_status,error_reason FROM t4_thread_task_wakes`).toEqual([
      { delivery_status: "committed", error_reason: "cancel_queued" },
    ]);
    yield* coldSweep;
    expect(yield* sql`SELECT delivery_status,error_reason FROM t4_thread_task_wakes`).toEqual([
      { delivery_status: "voided", error_reason: null },
    ]);
    expect(
      (yield* orch.getThreadRecords(caller.id, ["runs"])).runs.find((r) => r.id === message!.runId)
        ?.status,
    ).toBe("cancelled");
  }).pipe(Effect.provide(layer)),
);

it.effect.each([
  { label: "started", started: true },
  { label: "unstarted", started: false },
] as const)(
  "treats a $label cancelled wake run as executed vs voided and keeps live thread.stop idempotent",
  ({ started }) =>
    Effect.gen(function* () {
      const { caller, target, dispatch } = yield* taskPair;
      const orch = yield* Orchestrator.OrchestratorV2;
      const reactor = yield* Reactor.ThreadTaskReactor;
      const sql = yield* sqlClient;
      let cancelDone = yield* Deferred.make<void>();
      let settleCount = 0;
      const tracer = Tracer.make({
        span: (options) => {
          if (options.name === "WakeCancellation.settleWithdrawnWake") settleCount += 1;
          const span = new Tracer.NativeSpan(options);
          if (options.name !== "ThreadTaskReactor.cancel") return span;
          const end = span.end.bind(span);
          span.end = (...args) => {
            end(...args);
            Deferred.doneUnsafe(cancelDone, Exit.void);
          };
          return span;
        },
      });
      yield* sendMessage(caller.id, "subscriber busy");
      const task = yield* dispatch();
      yield* updateRun(target.id, task.targetRunId, { status: "completed" });
      yield* reactor.reconcileTask(task.threadTaskId);
      const [message] = yield* wakeMessages(caller.id);
      yield* updateRun(caller.id, message!.runId!, {
        status: "cancelled",
        startedAt: started ? yield* DateTime.now : null,
      });
      yield* reactor.start().pipe(Effect.withTracer(tracer));
      yield* TestClock.adjust("1 second");
      yield* orch
        .dispatch({
          type: "thread.stop",
          threadId: caller.id,
          commandId: CommandId.make("live-stop-1"),
        })
        .pipe(Effect.withTracer(tracer));
      yield* Deferred.await(cancelDone);
      const [settled] = yield* sql<{
        delivery_status: string;
        error_reason: string | null;
        updated_at: string;
      }>`SELECT delivery_status,error_reason,updated_at FROM t4_thread_task_wakes`;
      expect(settled).toMatchObject({
        delivery_status: started ? "committed" : "voided",
        error_reason: started ? "executed" : null,
      });
      expect(settleCount).toBe(1);

      cancelDone = yield* Deferred.make<void>();
      yield* TestClock.adjust("1 minute");
      yield* orch
        .dispatch({
          type: "thread.stop",
          threadId: caller.id,
          commandId: CommandId.make("live-stop-2"),
        })
        .pipe(Effect.withTracer(tracer));
      yield* Deferred.await(cancelDone);
      expect(settleCount).toBe(1);
      expect(
        yield* sql`SELECT delivery_status,error_reason,updated_at FROM t4_thread_task_wakes`,
      ).toEqual([settled]);
    }).pipe(Effect.provide(layer)),
);
