import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  CommandId,
  MessageId,
  type OrchestrationV2Command,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  SourceControlProviderKind,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type {
  SourceControlDriverInstance,
  SourceControlWorkflowRunsApi,
  WorkflowFailedJob,
  WorkflowRunReadResult,
  WorkflowRunSummary,
} from "@t3tools/source-control-core/server/driver";
import { PullRequestProviderError } from "@t3tools/source-control-core/server/PullRequestProvider";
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
import * as PullRequestService from "../../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as BuiltInDrivers from "../../sourceControl/builtInDrivers.ts";
import * as ActiveWaitBus from "../activeWaits/ActiveWaitBus.ts";
import * as T4Sqlite from "../persistence/T4Sqlite.ts";
import * as ThreadTaskReactor from "../threadTasks/ThreadTaskReactor.ts";
import * as ThreadTaskService from "../threadTasks/ThreadTaskService.ts";
import * as ExternalWatchReactor from "./ExternalWatchReactor.ts";
import * as ExternalWatchService from "./ExternalWatchService.ts";

export const instanceId = ProviderInstanceId.make("codex");
export const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Provider execution is disabled in this fixture"),
} satisfies Partial<ProviderAdapter.ProviderAdapterV2["Service"]>;

export const makeRun = (overrides: Partial<WorkflowRunSummary> = {}): WorkflowRunSummary => ({
  id: 1001,
  runAttempt: 1,
  name: "Release",
  status: "in_progress",
  conclusion: null,
  headBranch: "main",
  headSha: "a".repeat(40),
  headRepositoryFullName: "acme/app",
  htmlUrl: "https://github.com/acme/app/actions/runs/1001",
  createdAt: "2026-11-30T10:00:00.000Z",
  updatedAt: "2026-11-30T10:01:00.000Z",
  ...overrides,
});

export interface FakeWorkflowRunsController {
  readRunImpl: (input: {
    readonly host: string;
    readonly repository: string;
    readonly runId: number;
    readonly ifNoneMatch?: string;
    readonly allowReserve?: boolean;
  }) => Effect.Effect<WorkflowRunReadResult, PullRequestProviderError>;
  listRunsImpl: (input: {
    readonly host: string;
    readonly repository: string;
    readonly workflow: string;
    readonly branch?: string;
    readonly headSha?: string;
    readonly perPage?: number;
    readonly allowReserve?: boolean;
  }) => Effect.Effect<ReadonlyArray<WorkflowRunSummary>, PullRequestProviderError>;
  readFailedJobsImpl: (input: {
    readonly host: string;
    readonly repository: string;
    readonly runId: number;
    readonly allowReserve?: boolean;
  }) => Effect.Effect<ReadonlyArray<WorkflowFailedJob>, PullRequestProviderError>;
  readonly calls: Array<{
    readonly method: "readRun" | "listRuns" | "readFailedJobs";
    readonly input: unknown;
  }>;
}

export const makeController = (
  initial?: Partial<
    Pick<FakeWorkflowRunsController, "readRunImpl" | "listRunsImpl" | "readFailedJobsImpl">
  >,
): FakeWorkflowRunsController => {
  const controller: FakeWorkflowRunsController = {
    calls: [],
    readRunImpl:
      initial?.readRunImpl ??
      ((input) => Effect.succeed({ kind: "ok", run: makeRun({ id: input.runId }), etag: '"e1"' })),
    listRunsImpl: initial?.listRunsImpl ?? (() => Effect.succeed([])),
    readFailedJobsImpl: initial?.readFailedJobsImpl ?? (() => Effect.succeed([])),
  };
  return controller;
};

export const makeDriversLayer = (controller: FakeWorkflowRunsController) => {
  const api: SourceControlWorkflowRunsApi = {
    supportsHost: (host) => host.trim().length > 0 && !host.includes(" ") && !host.includes("/"),
    readRun: (input) => {
      controller.calls.push({ method: "readRun", input });
      return controller.readRunImpl(input);
    },
    listRuns: (input) => {
      controller.calls.push({ method: "listRuns", input });
      return controller.listRunsImpl(input);
    },
    readFailedJobs: (input) => {
      controller.calls.push({ method: "readFailedJobs", input });
      return controller.readFailedJobsImpl(input);
    },
  };
  const instance = {
    workflowRuns: api,
  } as unknown as SourceControlDriverInstance;
  return Layer.succeed(BuiltInDrivers.SourceControlDrivers, [
    {
      driver: {
        kind: SourceControlProviderKind.make("github"),
        definition: {} as BuiltInDrivers.SourceControlDriverEntry["driver"]["definition"],
      },
      instance,
    },
  ]);
};

export const makeExternalWatchLayer = (options?: {
  readonly controller?: FakeWorkflowRunsController;
  readonly database?: Layer.Layer<T4Sqlite.T4Sqlite>;
  readonly pullRequests?: Layer.Layer<PullRequestService.PullRequestService>;
}) => {
  const controller = options?.controller ?? makeController();
  const database = options?.database ?? T4Sqlite.layerMemory;
  const sqlite = Sqlite.layerMemory;
  const core = Layer.mergeAll(
    Replay.layerWithRegistry(
      { name: "external-watches" },
      Registry.layerFromAdapters([adapter as ProviderAdapter.ProviderAdapterV2["Service"]]),
      { databaseLayer: sqlite, runEffectWorker: false },
    ),
    Receipts.layer.pipe(Layer.provide(sqlite)),
    ProjectionStore.layer.pipe(Layer.provide(sqlite)),
    sqlite,
    ServerSettings.layerTest(),
    NodeCrypto.layer,
    makeDriversLayer(controller),
    database,
    ActiveWaitBus.layer,
  );
  const base = options?.pullRequests ? Layer.merge(core, options.pullRequests) : core;
  const reactorLayer = ExternalWatchReactor.layer.pipe(Layer.provideMerge(base));
  return ExternalWatchService.layer.pipe(
    Layer.provideMerge(reactorLayer),
    Layer.provideMerge(Threads.layer.pipe(Layer.provide(core))),
  );
};

export const makeExternalWatchWithThreadTasksLayer = (options?: {
  readonly controller?: FakeWorkflowRunsController;
  readonly database?: Layer.Layer<T4Sqlite.T4Sqlite>;
  readonly pullRequests?: Layer.Layer<PullRequestService.PullRequestService>;
}) => {
  const serviceLayer = makeExternalWatchLayer(options);
  const threadTaskReactorLayer = ThreadTaskReactor.layer.pipe(Layer.provideMerge(serviceLayer));
  return ThreadTaskService.layer.pipe(Layer.provideMerge(threadTaskReactorLayer));
};

export const createThread = Effect.fn("ExternalWatchTest.createThread")(function* (
  title: string,
  options: Partial<
    Pick<
      Extract<OrchestrationV2Command, { type: "thread.create" }>,
      "runtimeMode" | "interactionMode" | "linkOrigin" | "title" | "projectId"
    >
  > = {},
) {
  const orch = yield* Orchestrator.OrchestratorV2;
  const id = ThreadId.make(title);
  yield* orch.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create:" + id),
    threadId: id,
    projectId: ProjectId.make("project:external-watches"),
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

export const sendMessage = Effect.fn("ExternalWatchTest.sendMessage")(function* (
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

export const wakeMessages = Effect.fn("ExternalWatchTest.wakeMessages")(function* (id: ThreadId) {
  const orch = yield* Orchestrator.OrchestratorV2;
  return (yield* orch.getThreadRecords(id, ["messages"])).messages.filter(
    (m) => m.notification?.source.kind === "system",
  );
});

export const decodePayload = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)),
);

export const sqlClient = Effect.flatMap(T4Sqlite.T4Sqlite, (db) => db.getClient);

export const awaitWake = Effect.fn("ExternalWatchTest.awaitWake")(function* (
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

export const providerError = (
  reason: PullRequestProviderError["reason"],
  detail: string = reason,
  retryAt?: number,
) =>
  new PullRequestProviderError({
    provider: SourceControlProviderKind.make("github"),
    operation: "readWorkflowRun",
    reason,
    detail,
    ...(retryAt !== undefined ? { retryAt } : {}),
  });

export const coldSweep = Effect.flatMap(ExternalWatchReactor.ExternalWatchReactor, (r) =>
  r.start(),
).pipe(Effect.provide(Layer.fresh(ExternalWatchReactor.layer)));
