import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  CommandId,
  EventId,
  type OrchestrationV2Command,
  type OrchestrationV2Run,
  type RunId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { CodexProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as Receipts from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as Registry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import * as Replay from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as Sqlite from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ActiveWaitBus from "../activeWaits/ActiveWaitBus.ts";
import * as T4Sqlite from "../persistence/T4Sqlite.ts";
import * as Reactor from "./ThreadTaskReactor.ts";
import * as Service from "./ThreadTaskService.ts";

export const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Provider execution is disabled in this fixture"),
} satisfies Partial<ProviderAdapter.ProviderAdapterV2["Service"]>;
const core = Layer.mergeAll(
  Replay.layerWithRegistry(
    { name: "thread-tasks" },
    Registry.layerFromAdapters([adapter as ProviderAdapter.ProviderAdapterV2["Service"]]),
    { databaseLayer: Sqlite.layerMemory, runEffectWorker: false },
  ),
  Receipts.layer.pipe(Layer.provide(Sqlite.layerMemory)),
  ProjectionStore.layer.pipe(Layer.provide(Sqlite.layerMemory)),
  Sqlite.layerMemory,
  ServerSettings.layerTest(),
  NodeCrypto.layer,
);
export const makeTaskLayer = (database: Layer.Layer<T4Sqlite.T4Sqlite>) =>
  Service.layer.pipe(
    Layer.provideMerge(Reactor.layer),
    Layer.provideMerge(Threads.layer),
    Layer.provideMerge(Layer.mergeAll(core, database, ActiveWaitBus.layer)),
  );

export const layer = makeTaskLayer(T4Sqlite.layerMemory);

export const createThread = Effect.fn("ThreadTasksTest.createThread")(function* (
  title: string,
  options: Partial<
    Pick<
      Extract<OrchestrationV2Command, { type: "thread.create" }>,
      "runtimeMode" | "interactionMode" | "linkOrigin" | "title"
    >
  > = {},
) {
  const orch = yield* Orchestrator.OrchestratorV2;
  const id = ThreadId.make(title);
  yield* orch.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create:" + id),
    threadId: id,
    projectId: ProjectId.make("project:thread-tasks"),
    title,
    modelSelection: { instanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
    ...options,
  });
  return (yield* orch.getThreadShell(id))!;
});

export const decodePayload = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
);

export const awaitWake = Effect.fn("ThreadTasksTest.awaitWake")(function* (
  threadId: ThreadId,
  afterSequence: number,
) {
  const sink = yield* EventSink.EventSinkV2;
  yield* sink.stream({ threadId, eventType: "message.updated", afterSequence }).pipe(
    Stream.filter(
      ({ event }) =>
        event.type === "message.updated" && event.payload.notification?.source.kind === "system",
    ),
    Stream.runHead,
  );
});

export const sqlClient = Effect.flatMap(T4Sqlite.T4Sqlite, (db) => db.getClient);

export const taskPair = Effect.gen(function* () {
  const caller = yield* createThread("subscriber");
  const target = yield* createThread("peer");
  const service = yield* Service.ThreadTaskService;
  const request = {
    targetThreadId: target.id,
    clientRequestId: "initial",
    message: "Review this.",
  };
  const dispatch = () => service.dispatch(caller, request, target.title);
  return { caller, target, request, dispatch, service };
});

export const updateRun = Effect.fn("ThreadTasksTest.updateRun")(function* (
  threadId: ThreadId,
  runId: RunId,
  changes: Partial<OrchestrationV2Run>,
) {
  const orch = yield* Orchestrator.OrchestratorV2;
  const run = (yield* orch.getThreadRecords(threadId, ["runs"])).runs.find((r) => r.id === runId)!;
  const sink = yield* EventSink.EventSinkV2;
  const seq = yield* orch.getLatestEventSequence();
  yield* sink.write({
    events: [
      {
        id: EventId.make("test-run-update:" + seq),
        type: "run.updated",
        threadId,
        runId,
        providerInstanceId: instanceId,
        occurredAt: yield* DateTime.now,
        payload: { ...run, ...changes },
      },
    ],
  });
});

export const wakeMessages = Effect.fn("ThreadTasksTest.wakeMessages")(function* (id: ThreadId) {
  const orch = yield* Orchestrator.OrchestratorV2;
  return (yield* orch.getThreadRecords(id, ["messages"])).messages.filter(
    (m) => m.notification?.source.kind === "system",
  );
});

export const sendMessage = Effect.fn("ThreadTasksTest.sendMessage")(function* (
  threadId: ThreadId,
  key: string,
  source: "web" | "mobile" | "server" = "web",
) {
  const orch = yield* Orchestrator.OrchestratorV2;
  const messageId = MessageId.make(key);
  yield* orch.dispatch({
    type: "message.dispatch",
    threadId,
    commandId: CommandId.make("send:" + key),
    messageId,
    text: key,
    attachments: [],
    createdBy: source === "server" ? "agent" : "user",
    creationSource: source,
    ...(source === "server"
      ? {
          notification: {
            source: { kind: "command" as const },
            outcome: "completed" as const,
            summary: key,
          },
        }
      : {}),
    dispatchMode: { type: "queue_after_active" },
  });
  return (yield* orch.getThreadRecords(threadId, ["runs"])).runs.find(
    (r) => r.userMessageId === messageId,
  )!;
});

// Rebuild only the reactor. Both committed databases and the Orchestrator survive the restart.
export const coldSweep = Effect.flatMap(Reactor.ThreadTaskReactor, (r) => r.start()).pipe(
  Effect.provide(Layer.fresh(Reactor.layer)),
);
