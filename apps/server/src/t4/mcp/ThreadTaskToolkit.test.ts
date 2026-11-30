import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  ProjectTodoUnavailableError,
  T4ThreadDispatchResult,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";
import * as Access from "../../mcp/McpToolAccess.ts";
import * as Invocation from "../../mcp/McpInvocationContext.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import * as Settings from "../../serverSettings.ts";
import * as T4Sqlite from "../persistence/T4Sqlite.ts";
import {
  createThread,
  instanceId,
  layer,
  makeTaskLayer,
  sendMessage,
  sqlClient,
  decodePayload,
  updateRun,
  wakeMessages,
} from "../threadTasks/ThreadTask.testkit.ts";
import * as Reactor from "../threadTasks/ThreadTaskReactor.ts";
import * as Toolkit from "./ThreadTaskToolkit.ts";

const decodeResult = Schema.decodeUnknownEffect(T4ThreadDispatchResult);
const handlers = Access.HandlersLayer.layer(Toolkit.layer);
const testLayer = handlers.pipe(Layer.provideMerge(layer));

const invoke = Effect.fn("ThreadTaskToolkitTest.dispatch")(function* (
  caller: ThreadId,
  target: ThreadId,
) {
  const toolkit = yield* Toolkit.ThreadTaskToolkit;
  const now = yield* DateTime.now;
  const results = yield* toolkit
    .handle("t4_thread_dispatch", { targetThreadId: target, message: "Review the release." })
    .pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.provideService(Invocation.McpInvocationContext, {
        environmentId: EnvironmentId.make("env-test"),
        issuedAt: DateTime.toEpochMillis(now),
        requestNamespace: "test",
        capabilities: new Set(["orchestration"] as const),
        client: undefined,
        thread: { threadId: caller, providerSessionId: "session", providerInstanceId: instanceId },
      }),
    );
  return results.at(-1)!;
});

it.effect.each([
  ["subagent caller", "capability_denied"],
  ["subagent target", "invalid_request"],
  ["self", "invalid_request"],
  ["linked caller", "capability_denied"],
  ["runtime", "runtime_mode_escalation_denied"],
  ["interaction", "interaction_mode_escalation_denied"],
] as const)("rejects %s before sending or reserving a round", ([guard, code]) =>
  Effect.gen(function* () {
    const caller = yield* createThread("caller", {
      ...(guard === "runtime" ? { runtimeMode: "approval-required" as const } : {}),
      ...(guard === "interaction" ? { interactionMode: "plan" as const } : {}),
      ...(guard === "linked caller"
        ? { linkOrigin: { sessionId: "peer", label: "Remote", access: "full-access" as const } }
        : {}),
    });
    const target = yield* createThread("target");
    yield* sendMessage(caller.id, "active caller");
    if (guard === "subagent caller" || guard === "subagent target") {
      const parent = guard === "subagent caller" ? target : caller;
      const child = guard === "subagent caller" ? caller : target;
      const thread = yield* (yield* ProjectionStore.ProjectionStoreV2).getThread(child.id);
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [
          {
            id: EventId.make("subagent-lineage"),
            type: "thread.metadata-updated",
            threadId: child.id,
            providerInstanceId: instanceId,
            occurredAt: yield* DateTime.now,
            payload: {
              ...thread,
              lineage: {
                parentThreadId: parent.id,
                rootThreadId: parent.id,
                relationshipToParent: "subagent",
              },
            },
          },
        ],
      });
    }
    using sends = vi.spyOn(yield* Threads.ThreadManagementService, "sendToThread");
    expect(yield* invoke(caller.id, guard === "self" ? caller.id : target.id)).toMatchObject({
      isFailure: true,
      result: { code },
    });
    expect(sends).not.toHaveBeenCalled();
    const sql = yield* sqlClient;
    expect(yield* sql`SELECT id FROM t4_thread_tasks`).toEqual([]);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("an unavailable T4 database rejects the MCP dispatch before sending to the target", () =>
  Effect.gen(function* () {
    const caller = yield* createThread("caller");
    const target = yield* createThread("target");
    yield* sendMessage(caller.id, "active caller");
    using sends = vi.spyOn(yield* Threads.ThreadManagementService, "sendToThread");
    expect(yield* invoke(caller.id, target.id)).toMatchObject({
      isFailure: true,
      result: { code: "orchestration_error", message: expect.stringContaining("storage") },
    });
    expect(sends).not.toHaveBeenCalled();
  }).pipe(
    Effect.provide(
      handlers.pipe(
        Layer.provideMerge(
          makeTaskLayer(
            Layer.succeed(T4Sqlite.T4Sqlite, {
              getClient: Effect.fail(
                new ProjectTodoUnavailableError({ detail: "T4 database unavailable" }),
              ),
            }),
          ),
        ),
      ),
    ),
  ),
);

it.effect(
  "returns a titled target link and delivers bare wake JSON with default sender settings",
  () =>
    Effect.gen(function* () {
      const caller = yield* createThread("caller");
      const target = yield* createThread("peer-id", { title: "Release review" });
      yield* sendMessage(caller.id, "active caller");
      const settings = yield* (yield* Settings.ServerSettingsService).getSettings;
      expect(settings.agentMessageSenderNote.mode).toBe("off");
      const result = yield* invoke(caller.id, target.id);
      expect(result.isFailure).toBe(false);
      const task = yield* decodeResult(result.result);
      expect(task.link).toBe("[Release review](t3-thread://v2/env-test/peer-id)");
      yield* updateRun(target.id, task.targetRunId, { status: "completed" });
      yield* (yield* Reactor.ThreadTaskReactor).reconcileTask(task.threadTaskId);
      const wakes = yield* wakeMessages(caller.id);
      expect(wakes).toHaveLength(1);
      expect(yield* decodePayload(wakes[0]!.text)).toMatchObject({
        outcome: "completed",
        threadTaskId: task.threadTaskId,
      });
    }).pipe(Effect.provide(testLayer)),
);
