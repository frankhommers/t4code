import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  ProjectTodoUnavailableError,
  type T4ActiveWaitEvent,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as Receipts from "../../orchestration-v2/CommandReceiptStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as Registry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import * as Replay from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import { ProjectService } from "../../project/ProjectService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import {
  adapter,
  createThread,
  makeController,
  makeDriversLayer,
  makeExternalWatchLayer,
  makeRun,
  sendMessage,
  wakeMessages,
  sqlClient,
  type FakeWorkflowRunsController,
} from "../externalWatches/ExternalWatch.testkit.ts";
import * as ExternalWatchReactor from "../externalWatches/ExternalWatchReactor.ts";
import * as ExternalWatchService from "../externalWatches/ExternalWatchService.ts";
import * as T4Sqlite from "../persistence/T4Sqlite.ts";
import * as T4Services from "../T4Services.ts";
import { updateRun } from "../threadTasks/ThreadTask.testkit.ts";
import * as ThreadTaskReactor from "../threadTasks/ThreadTaskReactor.ts";
import * as ThreadTaskService from "../threadTasks/ThreadTaskService.ts";
import * as ActiveWaitBus from "./ActiveWaitBus.ts";
import * as ActiveWaitService from "./ActiveWaitService.ts";

const makeControlledDatabase = () => {
  const control = { failNext: 0, beforeRead: Effect.void as Effect.Effect<void> };
  const database = Layer.effect(
    T4Sqlite.T4Sqlite,
    Effect.gen(function* () {
      const inner = yield* T4Sqlite.T4Sqlite;
      return T4Sqlite.T4Sqlite.of({
        getClient: Effect.suspend(() => {
          const hook = control.beforeRead;
          control.beforeRead = Effect.void;
          if (control.failNext > 0) {
            control.failNext -= 1;
            return Effect.fail(new ProjectTodoUnavailableError({ detail: "test outage" }));
          }
          return Effect.andThen(hook, inner.getClient);
        }),
      });
    }),
  ).pipe(Layer.provide(T4Sqlite.layerMemory));
  return { control, database };
};

const makeLayer = (options?: {
  readonly controller?: FakeWorkflowRunsController;
  readonly database?: Layer.Layer<T4Sqlite.T4Sqlite>;
}) =>
  ActiveWaitService.layer.pipe(
    Layer.provideMerge(ThreadTaskService.layer),
    Layer.provideMerge(ThreadTaskReactor.layer),
    Layer.provideMerge(makeExternalWatchLayer(options)),
  );

const recordNotifications = Effect.gen(function* () {
  const bus = yield* ActiveWaitBus.ActiveWaitBus;
  const subscription = yield* bus.subscribe;
  return Effect.flatMap(PubSub.remaining(subscription), (count) =>
    count === 0 ? Effect.succeed<ReadonlyArray<ThreadId>>([]) : PubSub.takeAll(subscription),
  );
});

const openStream = Effect.gen(function* () {
  const service = yield* ActiveWaitService.ActiveWaitService;
  const events = yield* Queue.unbounded<T4ActiveWaitEvent>();
  yield* service.subscribe().pipe(
    Stream.runForEach((event) => Queue.offer(events, event)),
    Effect.forkScoped,
  );
  const snapshot = yield* Queue.take(events);
  return { snapshot, next: Queue.take(events) };
});

const dispatchTask = Effect.fn("ActiveWaitTest.dispatchTask")(function* (
  callerTitle: string,
  targetTitle: string,
  clientRequestId = "initial",
) {
  const orch = yield* Orchestrator.OrchestratorV2;
  const caller =
    (yield* orch.getThreadShell(ThreadId.make(callerTitle))) ?? (yield* createThread(callerTitle));
  const target =
    (yield* orch.getThreadShell(ThreadId.make(targetTitle))) ?? (yield* createThread(targetTitle));
  const tasks = yield* ThreadTaskService.ThreadTaskService;
  const request = { targetThreadId: target.id, message: "Review this.", clientRequestId };
  const task = yield* tasks.dispatch(caller, request, target.title);
  return { caller, target, task, replay: () => tasks.dispatch(caller, request, target.title) };
});

const setCursorRunUrl = Effect.fn("ActiveWaitTest.setCursorRunUrl")(function* (
  watchId: string,
  runUrl: string,
) {
  const sql = yield* sqlClient;
  const [row] = yield* sql<{ cursor_json: string }>`
    SELECT cursor_json FROM t4_external_watches WHERE id=${watchId}`;
  const cursor = { ...JSON.parse(row!.cursor_json), runUrl };
  yield* sql`UPDATE t4_external_watches SET cursor_json=${JSON.stringify(cursor)} WHERE id=${watchId}`;
});

it.effect("snapshots running, blocked, and CI waits with sanitized run URLs", () => {
  const controller = makeController({
    readRunImpl: (input) =>
      Effect.succeed({
        kind: "ok",
        etag: '"e1"',
        run: makeRun({
          id: input.runId,
          htmlUrl: `https://github.com/acme/app/actions/runs/${input.runId}`,
        }),
      }),
  });
  return Effect.gen(function* () {
    const service = yield* ActiveWaitService.ActiveWaitService;
    const watches = yield* ExternalWatchService.ExternalWatchService;
    const sql = yield* sqlClient;
    const working = yield* dispatchTask("caller", "Peer A", "a");
    expect(yield* service.hasActiveWait(working.caller.id)).toBe(true);
    expect(yield* service.hasActiveWait(working.target.id)).toBe(false);
    yield* watches.watchCi(working.target, { repository: "acme/app", runId: 3003 });
    expect(yield* service.hasActiveWait(working.target.id)).toBe(true);
    const blocked = yield* dispatchTask("caller", "Peer B", "b");
    const dispatching = yield* dispatchTask("caller", "Peer C", "c");
    yield* sql`UPDATE t4_thread_tasks SET state='blocked' WHERE id=${blocked.task.threadTaskId}`;
    yield* sql`UPDATE t4_thread_tasks SET state='dispatching' WHERE id=${dispatching.task.threadTaskId}`;
    const ci = yield* watches.watchCi(working.caller, { repository: "acme/app", runId: 3001 });
    const unreadable = yield* watches.watchCi(working.caller, {
      repository: "acme/app",
      runId: 3002,
    });
    yield* sql`UPDATE t4_external_watches SET spec_json='{' WHERE id=${unreadable.watchId!}`;
    yield* dispatchTask("other", "Peer A", "other");

    const waits = yield* service.listActive(working.caller.id);
    expect(waits).toHaveLength(4);
    expect(waits[0]).toMatchObject({
      kind: "peer_thread",
      id: blocked.task.threadTaskId,
      status: "blocked",
      targetTitle: "Peer B",
      round: 1,
    });
    expect(waits.find((w) => w.id === working.task.threadTaskId)).toMatchObject({
      status: "running",
      targetThreadId: working.target.id,
      targetTitle: "Peer A",
    });
    expect(waits.find((w) => w.id === dispatching.task.threadTaskId)).toMatchObject({
      status: "running",
    });
    expect(waits.find((w) => w.id === ci.watchId)).toMatchObject({
      kind: "ci_run",
      repository: "acme/app",
      runId: 3001,
      runUrl: "https://github.com/acme/app/actions/runs/3001",
      workflowName: "Release",
      status: "in_progress",
    });
    expect(yield* service.listActive()).toHaveLength(6);

    const ciRunUrl = () =>
      service.listActive(working.caller.id).pipe(
        Effect.map((all) => all.find((w) => w.id === ci.watchId)),
        Effect.map((wait) => (wait?.kind === "ci_run" ? wait.runUrl : undefined)),
      );
    yield* setCursorRunUrl(ci.watchId!, "http://github.com/acme/app/actions/runs/3001");
    expect(yield* ciRunUrl()).toBeNull();
    yield* setCursorRunUrl(ci.watchId!, "https://evil.example/acme/app/actions/runs/3001");
    expect(yield* ciRunUrl()).toBeNull();
    yield* setCursorRunUrl(ci.watchId!, "javascript:alert(1)");
    expect(yield* ciRunUrl()).toBeNull();

    yield* Orchestrator.OrchestratorV2.pipe(
      Effect.flatMap((orch) =>
        orch.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("delete-peer-a"),
          threadId: working.target.id,
        }),
      ),
    );
    const afterDelete = yield* service.listActive(working.caller.id);
    expect(afterDelete.find((w) => w.id === working.task.threadTaskId)).toMatchObject({
      targetTitle: null,
    });
  }).pipe(Effect.provide(makeLayer({ controller })));
});

it.effect("notifies the subscriber on every peer-task mutation and stays quiet on replays", () =>
  Effect.gen(function* () {
    const drain = yield* recordNotifications;
    const reactor = yield* ThreadTaskReactor.ThreadTaskReactor;
    const { caller, target, task, replay } = yield* dispatchTask("caller", "peer");
    const afterDispatch = yield* drain;
    expect(afterDispatch.length).toBeGreaterThan(0);
    expect(new Set(afterDispatch)).toEqual(new Set([caller.id]));

    yield* replay();
    expect(yield* drain).toEqual([]);

    yield* reactor.reconcileTask(task.threadTaskId);
    expect(yield* drain).toEqual([]);

    yield* updateRun(target.id, task.targetRunId, { status: "completed" });
    yield* reactor.reconcileTask(task.threadTaskId);
    expect(yield* drain).toContain(caller.id);
    expect(
      yield* ActiveWaitService.ActiveWaitService.pipe(
        Effect.flatMap((service) => service.listActive(caller.id)),
      ),
    ).toEqual([]);

    yield* reactor.reconcileTask(task.threadTaskId);
    expect(yield* drain).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(makeLayer())),
);

it.effect("notifies on CI status changes but not on 304 or unchanged 200 polls", () => {
  const controller = makeController({
    readRunImpl: (input) =>
      Effect.succeed({
        kind: "ok",
        etag: '"e1"',
        run: makeRun({ id: input.runId, status: "queued" }),
      }),
  });
  return Effect.gen(function* () {
    const drain = yield* recordNotifications;
    const watches = yield* ExternalWatchService.ExternalWatchService;
    const reactor = yield* ExternalWatchReactor.ExternalWatchReactor;
    const service = yield* ActiveWaitService.ActiveWaitService;
    const caller = yield* createThread("caller");
    const watch = yield* watches.watchCi(caller, { repository: "acme/app", runId: 3001 });
    expect(yield* drain).toEqual([caller.id]);

    yield* watches.watchCi(caller, { repository: "acme/app", runId: 3001 });
    expect(yield* drain).toEqual([]);

    yield* reactor.reconcileWatch(watch.watchId!);
    expect(yield* drain).toEqual([]);

    controller.readRunImpl = () => Effect.succeed({ kind: "not_modified", etag: '"e1"' });
    yield* reactor.reconcileWatch(watch.watchId!);
    expect(yield* drain).toEqual([]);

    controller.readRunImpl = (input) =>
      Effect.succeed({ kind: "ok", etag: '"e2"', run: makeRun({ id: input.runId }) });
    yield* reactor.reconcileWatch(watch.watchId!);
    expect(yield* drain).toEqual([caller.id]);
    expect(yield* service.listActive(caller.id)).toMatchObject([{ status: "in_progress" }]);

    controller.readRunImpl = (input) =>
      Effect.succeed({
        kind: "ok",
        etag: '"e2w"',
        run: makeRun({ id: input.runId, status: "waiting" }),
      });
    yield* reactor.reconcileWatch(watch.watchId!);
    expect(yield* drain).toEqual([caller.id]);
    expect(yield* service.listActive(caller.id)).toMatchObject([{ status: "waiting" }]);

    controller.listRunsImpl = () => Effect.succeed([]);
    const discovery = yield* watches.watchCi(caller, {
      repository: "acme/app",
      workflow: "release.yml",
    });
    expect(yield* drain).toEqual([caller.id]);
    expect(yield* service.listActive(caller.id)).toHaveLength(2);

    controller.listRunsImpl = () =>
      Effect.succeed([
        makeRun({
          id: 3001,
          status: "waiting",
          createdAt: "2026-12-01T10:00:00.000Z",
        }),
      ]);
    yield* reactor.reconcileWatch(discovery.watchId!);
    expect(yield* drain).toEqual([caller.id]);
    expect(yield* service.listActive(caller.id)).toHaveLength(1);

    controller.readRunImpl = (input) =>
      Effect.succeed({
        kind: "ok",
        etag: '"e3"',
        run: makeRun({ id: input.runId, status: "completed", conclusion: "success" }),
      });
    yield* reactor.reconcileWatch(watch.watchId!);
    expect(yield* drain).toContain(caller.id);
    expect(yield* service.listActive(caller.id)).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(makeLayer({ controller })));
});

it.effect("notifies when Stop or archive cancels a subscriber's watches and peer tasks", () =>
  Effect.gen(function* () {
    const drain = yield* recordNotifications;
    const watchReactor = yield* ExternalWatchReactor.ExternalWatchReactor;
    const taskReactor = yield* ThreadTaskReactor.ThreadTaskReactor;
    const service = yield* ActiveWaitService.ActiveWaitService;
    yield* watchReactor.start();
    yield* taskReactor.start();
    const watches = yield* ExternalWatchService.ExternalWatchService;
    const orch = yield* Orchestrator.OrchestratorV2;
    const stopped = yield* createThread("stopped");
    const archived = yield* createThread("archived");
    yield* watches.watchCi(stopped, { repository: "acme/app", runId: 801 });
    yield* watches.watchCi(archived, { repository: "acme/app", runId: 802 });
    yield* dispatchTask("stopped", "peer-stopped", "stop-peer");
    yield* dispatchTask("archived", "peer-archived", "archive-peer");
    expect(yield* service.listActive(stopped.id)).toHaveLength(2);
    expect(yield* service.listActive(archived.id)).toHaveLength(2);
    yield* drain;

    yield* orch.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-subscriber"),
      threadId: stopped.id,
      reason: "user_stop",
    });
    yield* Effect.yieldNow;
    yield* watchReactor.lock.withLock(stopped.id, Effect.void);
    yield* taskReactor.lock.withLock(stopped.id, Effect.void);
    expect((yield* drain).filter((id) => id === stopped.id).length).toBeGreaterThanOrEqual(2);
    expect(yield* service.listActive(stopped.id)).toEqual([]);

    yield* orch.dispatch({
      type: "thread.archive",
      commandId: CommandId.make("archive-subscriber"),
      threadId: archived.id,
    });
    yield* Effect.yieldNow;
    yield* watchReactor.lock.withLock(archived.id, Effect.void);
    yield* taskReactor.lock.withLock(archived.id, Effect.void);
    expect((yield* drain).filter((id) => id === archived.id).length).toBeGreaterThanOrEqual(2);
    expect(yield* service.listActive(archived.id)).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(makeLayer())),
);

it.effect.each(["stop", "held interrupt"] as const)(
  "%s retires both subscriber waits and preserves the target's independent CI watch",
  (action) =>
    Effect.gen(function* () {
      const tasks = yield* ThreadTaskReactor.ThreadTaskReactor;
      const ci = yield* ExternalWatchReactor.ExternalWatchReactor;
      const watches = yield* ExternalWatchService.ExternalWatchService;
      const service = yield* ActiveWaitService.ActiveWaitService;
      const orch = yield* Orchestrator.OrchestratorV2;
      yield* ci.start();
      yield* tasks.start();
      const { caller, target, task } = yield* dispatchTask("subscriber", "target");
      const run = yield* sendMessage(caller.id, "start", "web");
      const spec = { repository: "acme/app", runId: 901 };
      const mine = yield* watches.watchCi(caller, spec);
      const theirs = yield* watches.watchCi(target, spec);
      const { snapshot, next } = yield* openStream;
      expect(snapshot.type === "snapshot" && snapshot.waits.length).toBe(3);

      const command = { commandId: CommandId.make("stop-waiting"), threadId: caller.id };
      yield* orch.dispatch(
        action === "stop"
          ? { ...command, type: "thread.stop", reason: "user_stop" }
          : { ...command, type: "run.interrupt", runId: run.id, holdQueue: true },
      );
      let event = yield* next;
      while (event.type === "thread_updated" && event.waits.length > 0) event = yield* next;
      expect(event).toEqual({ type: "thread_updated", subscriberThreadId: caller.id, waits: [] });
      yield* updateRun(target.id, task.targetRunId, { status: "completed" });
      yield* tasks.reconcileTask(task.threadTaskId);
      yield* ci.reconcileWatch(mine.watchId!);
      expect(yield* service.listActive()).toMatchObject([{ id: theirs.watchId }]);
      expect(yield* wakeMessages(caller.id)).toEqual([]);
      expect(yield* service.unwatch({ subscriberThreadId: target.id, all: true })).toEqual({
        cancelled: 1,
      });
      expect(yield* next).toEqual({
        type: "thread_updated",
        subscriberThreadId: target.id,
        waits: [],
      });
      expect(yield* service.listActive()).toEqual([]);
      expect(yield* wakeMessages(target.id)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(makeLayer())),
);

it.effect("subscribes before the snapshot read so concurrent mutations are never missed", () => {
  const { control, database } = makeControlledDatabase();
  return Effect.gen(function* () {
    const bus = yield* ActiveWaitBus.ActiveWaitBus;
    const raced = ThreadId.make("raced");
    control.beforeRead = bus.notify(raced);
    const { snapshot, next } = yield* openStream;
    expect(snapshot).toEqual({ type: "snapshot", waits: [] });
    expect(yield* next).toEqual({ type: "thread_updated", subscriberThreadId: raced, waits: [] });
  }).pipe(Effect.scoped, Effect.provide(makeLayer({ database })));
});

it.effect("dedupes notifications within a chunk and isolates per-thread read failures", () => {
  const { control, database } = makeControlledDatabase();
  return Effect.gen(function* () {
    const bus = yield* ActiveWaitBus.ActiveWaitBus;
    const { next } = yield* openStream;
    const [a, b, c] = ["a", "b", "c"].map((id) => ThreadId.make(id));

    const trigger = ThreadId.make("trigger");
    control.beforeRead = Effect.forEach([a!, a!, b!, a!], bus.notify, { discard: true });
    yield* bus.notify(trigger);
    const seen: Array<ThreadId> = [];
    for (let i = 0; i < 3; i++) {
      const event = yield* next;
      if (event.type === "thread_updated") seen.push(event.subscriberThreadId);
    }
    yield* bus.notify(c!);
    const last = yield* next;
    if (last.type === "thread_updated") seen.push(last.subscriberThreadId);
    expect(seen).toEqual([trigger, a, b, c]);

    control.failNext = 1;
    yield* bus.notify(a!);
    yield* bus.notify(b!);
    expect(yield* next).toMatchObject({ type: "thread_updated", subscriberThreadId: b });

    yield* bus.notify(a!);
    expect(yield* next).toMatchObject({ type: "thread_updated", subscriberThreadId: a });
  }).pipe(Effect.scoped, Effect.provide(makeLayer({ database })));
});

it.effect("unwatches a single peer task, a single CI watch, or everything at once", () =>
  Effect.gen(function* () {
    const service = yield* ActiveWaitService.ActiveWaitService;
    const watches = yield* ExternalWatchService.ExternalWatchService;
    const first = yield* dispatchTask("caller", "peer-1", "one");
    const second = yield* dispatchTask("caller", "peer-2", "two");
    const ci1 = yield* watches.watchCi(first.caller, { repository: "acme/app", runId: 901 });
    yield* watches.watchCi(first.caller, { repository: "acme/app", runId: 902 });
    const subscriberThreadId = first.caller.id;

    for (const input of [
      { subscriberThreadId },
      { subscriberThreadId, kind: "peer_thread" as const },
      { subscriberThreadId, all: true, kind: "ci_run" as const, watchId: ci1.watchId! },
    ]) {
      const error = yield* service.unwatch(input).pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "T4ActiveWaitError", code: "invalid_request" });
    }

    const { snapshot, next } = yield* openStream;
    expect(snapshot).toMatchObject({ type: "snapshot" });
    expect(snapshot.type === "snapshot" ? snapshot.waits : []).toHaveLength(4);

    expect(
      yield* service.unwatch({
        subscriberThreadId,
        kind: "peer_thread",
        watchId: first.task.threadTaskId,
      }),
    ).toEqual({ cancelled: 1 });
    const afterPeer = yield* next;
    expect(afterPeer).toMatchObject({ type: "thread_updated", subscriberThreadId });
    expect(afterPeer.type === "thread_updated" ? afterPeer.waits : []).toHaveLength(3);

    expect(
      yield* service.unwatch({ subscriberThreadId, kind: "ci_run", watchId: ci1.watchId! }),
    ).toEqual({ cancelled: 1 });
    const afterCi = yield* next;
    expect(afterCi).toMatchObject({ type: "thread_updated", subscriberThreadId });
    expect(afterCi.type === "thread_updated" ? afterCi.waits : []).toHaveLength(2);
    expect((yield* service.listActive(subscriberThreadId)).map((w) => w.kind).sort()).toEqual([
      "ci_run",
      "peer_thread",
    ]);

    expect(yield* service.unwatch({ subscriberThreadId, all: true })).toEqual({ cancelled: 2 });
    let afterAll = yield* next;
    while (afterAll.type === "thread_updated" && afterAll.waits.length > 0) {
      afterAll = yield* next;
    }
    expect(afterAll).toEqual({
      type: "thread_updated",
      subscriberThreadId,
      waits: [],
    });
    expect(yield* service.listActive(subscriberThreadId)).toEqual([]);
    expect(yield* service.listActive(second.caller.id)).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(makeLayer())),
);

it.effect("server T4 services share one bus between producers and the active-waits stream", () => {
  const sqlite = Sqlite.layerMemory;
  const core = Layer.mergeAll(
    Replay.layerWithRegistry(
      { name: "active-waits-wiring" },
      Registry.layerFromAdapters([adapter as ProviderAdapter.ProviderAdapterV2["Service"]]),
      { databaseLayer: sqlite, runEffectWorker: false },
    ),
    Receipts.layer.pipe(Layer.provide(sqlite)),
    sqlite,
    ServerSettings.layerTest(),
    ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t4-active-waits-wiring-" }).pipe(
      Layer.provide(NodeServices.layer),
    ),
    Layer.mock(ServerSecretStore.ServerSecretStore)({}),
    NodeCrypto.layer,
    makeDriversLayer(makeController()),
    Layer.mock(ProjectService)({}),
  );
  const layer = T4Services.makeLayer(T4Sqlite.layerMemory).pipe(
    Layer.provideMerge(Threads.layer.pipe(Layer.provide(core))),
    Layer.provideMerge(core),
  );
  return Effect.gen(function* () {
    const { next } = yield* openStream;
    const { caller } = yield* dispatchTask("caller", "peer");
    const event = yield* next;
    expect(event).toMatchObject({
      type: "thread_updated",
      subscriberThreadId: caller.id,
      waits: [{ kind: "peer_thread", targetTitle: "peer" }],
    });
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect(
  "treats a subscriber thread with a pending terminal wake outbox row as having an active wait",
  () => {
    const controller = makeController();
    return Effect.gen(function* () {
      const service = yield* ActiveWaitService.ActiveWaitService;
      const watches = yield* ExternalWatchService.ExternalWatchService;
      const watchReactor = yield* ExternalWatchReactor.ExternalWatchReactor;
      const taskReactor = yield* ThreadTaskReactor.ThreadTaskReactor;
      const db = yield* T4Sqlite.T4Sqlite;
      const sql = yield* db.getClient;

      // Peer task finishes and writes a wake row; while delivery_status='pending' (before
      // delivery creates the subscriber's activeRunId), hasActiveWait must still return true.
      const { caller: peerSub, target, task } = yield* dispatchTask("peer-sub", "peer-target");
      expect(yield* service.hasActiveWait(peerSub.id)).toBe(true);
      yield* updateRun(target.id, task.targetRunId, { status: "completed" });
      yield* taskReactor.reconcileTask(task.threadTaskId);
      expect(yield* service.listActive(peerSub.id)).toEqual([]);
      yield* sql`UPDATE t4_thread_task_wakes SET delivery_status='pending' WHERE task_id=${task.threadTaskId}`;
      expect(yield* service.hasActiveWait(peerSub.id)).toBe(true);
      yield* sql`UPDATE t4_thread_task_wakes SET delivery_status='committed' WHERE task_id=${task.threadTaskId}`;
      expect(yield* service.hasActiveWait(peerSub.id)).toBe(false);

      // CI watch finishes and writes a wake row; pending delivery must also hold the active wait.
      const ciSub = yield* createThread("ci-sub");
      const watch = yield* watches.watchCi(ciSub, { repository: "acme/app", runId: 4001 });
      expect(yield* service.hasActiveWait(ciSub.id)).toBe(true);
      controller.readRunImpl = (input) =>
        Effect.succeed({
          kind: "ok",
          etag: '"e-done"',
          run: makeRun({ id: input.runId, status: "completed", conclusion: "success" }),
        });
      yield* watchReactor.reconcileWatch(watch.watchId!);
      expect(yield* service.listActive(ciSub.id)).toEqual([]);
      yield* sql`UPDATE t4_external_watch_wakes SET delivery_status='pending' WHERE watch_id=${watch.watchId!}`;
      expect(yield* service.hasActiveWait(ciSub.id)).toBe(true);
      yield* sql`UPDATE t4_external_watch_wakes SET delivery_status='committed' WHERE watch_id=${watch.watchId!}`;
      expect(yield* service.hasActiveWait(ciSub.id)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(makeLayer({ controller })));
  },
);
