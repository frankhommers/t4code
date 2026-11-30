import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  ProjectTodoUnavailableError,
  T4CiUnwatchResult,
  T4CiWatchListResult,
  T4CiWatchResult,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as Invocation from "../../mcp/McpInvocationContext.ts";
import * as Access from "../../mcp/McpToolAccess.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as Settings from "../../serverSettings.ts";
import * as T4Sqlite from "../persistence/T4Sqlite.ts";
import * as ExternalWatchReactor from "../externalWatches/ExternalWatchReactor.ts";
import {
  createThread,
  decodePayload,
  instanceId,
  makeController,
  makeExternalWatchLayer,
  makeRun,
  sendMessage,
  sqlClient,
  wakeMessages,
} from "../externalWatches/ExternalWatch.testkit.ts";
import * as Toolkit from "./ExternalWatchToolkit.ts";

const decodeWatch = Schema.decodeUnknownEffect(T4CiWatchResult);
const decodeList = Schema.decodeUnknownEffect(T4CiWatchListResult);
const decodeUnwatch = Schema.decodeUnknownEffect(T4CiUnwatchResult);
const handlers = Access.HandlersLayer.layer(Toolkit.layer);

const makeContext = Effect.fn("ExternalWatchToolkitTest.makeContext")(function* (
  caller: ThreadId,
  options?: {
    readonly client?: Invocation.McpInvocationScope["client"];
    readonly capabilities?: ReadonlySet<Invocation.McpCapability>;
  },
) {
  const now = yield* DateTime.now;
  return {
    environmentId: EnvironmentId.make("env-test"),
    issuedAt: DateTime.toEpochMillis(now),
    requestNamespace: "test",
    capabilities: options?.capabilities ?? new Set(["orchestration"] as const),
    client: options?.client,
    thread: { threadId: caller, providerSessionId: "session", providerInstanceId: instanceId },
  };
});

const invokeWatch = Effect.fn("ExternalWatchToolkitTest.watch")(function* (
  caller: ThreadId,
  params: Record<string, unknown>,
  options?: { readonly client?: Invocation.McpInvocationScope["client"] },
) {
  const toolkit = yield* Toolkit.ExternalWatchToolkit;
  const ctx = yield* makeContext(caller, options);
  const results = yield* toolkit
    .handle("t4_ci_watch", params as never)
    .pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.provideService(Invocation.McpInvocationContext, ctx),
    );
  return results.at(-1)!;
});

const invokeList = Effect.fn("ExternalWatchToolkitTest.list")(function* (
  caller: ThreadId,
  params: Record<string, unknown> = {},
) {
  const toolkit = yield* Toolkit.ExternalWatchToolkit;
  const ctx = yield* makeContext(caller);
  const results = yield* toolkit
    .handle("t4_ci_watch_list", params as never)
    .pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.provideService(Invocation.McpInvocationContext, ctx),
    );
  return results.at(-1)!;
});

const invokeUnwatch = Effect.fn("ExternalWatchToolkitTest.unwatch")(function* (
  caller: ThreadId,
  params: Record<string, unknown>,
) {
  const toolkit = yield* Toolkit.ExternalWatchToolkit;
  const ctx = yield* makeContext(caller);
  const results = yield* toolkit
    .handle("t4_ci_unwatch", params as never)
    .pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.provideService(Invocation.McpInvocationContext, ctx),
    );
  return results.at(-1)!;
});

it.effect.each([
  ["subagent caller", "capability_denied"],
  ["linked caller", "capability_denied"],
  ["readonly client", "capability_denied"],
] as const)("rejects %s before reading GitHub or writing watches", ([guard, code]) => {
  const controller = makeController();
  const testLayer = handlers.pipe(Layer.provideMerge(makeExternalWatchLayer({ controller })));
  return Effect.gen(function* () {
    const parent = yield* createThread("parent");
    const caller = yield* createThread(
      "caller",
      guard === "linked caller"
        ? { linkOrigin: { sessionId: "peer", label: "Remote", access: "full-access" as const } }
        : {},
    );
    yield* sendMessage(caller.id, "active caller");
    if (guard === "subagent caller") {
      const thread = yield* (yield* ProjectionStore.ProjectionStoreV2).getThread(caller.id);
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [
          {
            id: EventId.make("subagent-lineage"),
            type: "thread.metadata-updated",
            threadId: caller.id,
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
    const result = yield* invokeWatch(
      caller.id,
      { runUrl: "https://github.com/acme/app/actions/runs/500" },
      guard === "readonly client"
        ? {
            client: {
              id: "ro",
              access: "read-only",
            } as unknown as Invocation.McpInvocationScope["client"],
          }
        : undefined,
    );
    expect(result).toMatchObject({ isFailure: true, result: { code } });
    expect(controller.calls).toHaveLength(0);
    const sql = yield* sqlClient;
    expect(yield* sql`SELECT id FROM t4_external_watches`).toEqual([]);
  }).pipe(Effect.provide(testLayer));
});

it.effect("rejects invalid host, repository, workflow, headSha, and unavailable T4Sqlite", () => {
  const controller = makeController();
  const testLayer = handlers.pipe(Layer.provideMerge(makeExternalWatchLayer({ controller })));
  return Effect.gen(function* () {
    const caller = yield* createThread("caller");
    yield* sendMessage(caller.id, "active caller");
    for (const bad of [
      { host: "bad host/path", repository: "acme/app", runId: 10 },
      { repository: "../escape", runId: 10 },
      { repository: "acme/app", workflow: "../secret.yml" },
      { repository: "acme/app", workflow: "release.yml", headSha: "not-a-sha" },
    ]) {
      const res = yield* invokeWatch(caller.id, bad);
      expect(res).toMatchObject({ isFailure: true, result: { code: "invalid_request" } });
    }
    expect(controller.calls).toHaveLength(0);
  }).pipe(Effect.provide(testLayer));
});

it.effect("returns orchestration_error when T4Sqlite is unavailable", () => {
  const controller = makeController();
  const brokenDb = Layer.succeed(T4Sqlite.T4Sqlite, {
    getClient: Effect.fail(new ProjectTodoUnavailableError({ detail: "T4 database unavailable" })),
  });
  const testLayer = handlers.pipe(
    Layer.provideMerge(makeExternalWatchLayer({ controller, database: brokenDb })),
  );
  return Effect.gen(function* () {
    const caller = yield* createThread("caller");
    yield* sendMessage(caller.id, "active caller");
    const res = yield* invokeWatch(caller.id, {
      runUrl: "https://github.com/acme/app/actions/runs/501",
    });
    expect(res).toMatchObject({
      isFailure: true,
      result: { code: "orchestration_error", message: expect.stringContaining("storage") },
    });
    expect(controller.calls).toHaveLength(0);
  }).pipe(Effect.provide(testLayer));
});

it.effect(
  "handles watch, list, unwatch, and delivers bare JSON wake with Locked #7 sender note off",
  () => {
    let runState: "in_progress" | "completed" = "in_progress";
    const controller = makeController({
      readRunImpl: (input) =>
        Effect.succeed({
          kind: "ok",
          etag: `"e-${runState}"`,
          run: makeRun({
            id: input.runId,
            status: runState,
            conclusion: runState === "completed" ? "success" : null,
            htmlUrl: `https://github.com/acme/app/actions/runs/${input.runId}`,
          }),
        }),
    });
    const testLayer = handlers.pipe(Layer.provideMerge(makeExternalWatchLayer({ controller })));

    return Effect.gen(function* () {
      const caller = yield* createThread("caller");
      yield* sendMessage(caller.id, "user-turn");
      const settings = yield* (yield* Settings.ServerSettingsService).getSettings;
      expect(settings.agentMessageSenderNote.mode).toBe("off");

      const w1 = yield* decodeWatch(
        (yield* invokeWatch(caller.id, {
          runUrl: "https://github.com/acme/app/actions/runs/701",
          resumeHint: "publish release notes",
        })).result,
      );
      const w2 = yield* decodeWatch(
        (yield* invokeWatch(caller.id, {
          runUrl: "https://github.com/acme/app/actions/runs/702",
        })).result,
      );
      expect(w1.alreadyTerminal).toBe(false);
      expect(w1.status).toBe("in_progress");
      expect(w1.runId).toBe(701);

      const listed = yield* decodeList((yield* invokeList(caller.id, { limit: 1 })).result);
      expect(listed.items).toHaveLength(1);
      expect(listed.nextCursor).not.toBeNull();

      const unwatched = yield* decodeUnwatch(
        (yield* invokeUnwatch(caller.id, { watchId: w2.watchId })).result,
      );
      expect(unwatched.cancelled).toBe(1);

      runState = "completed";
      yield* (yield* ExternalWatchReactor.ExternalWatchReactor).reconcileWatch(w1.watchId);

      const wakes = yield* wakeMessages(caller.id);
      expect(wakes).toHaveLength(1);
      expect(wakes[0]!.text.startsWith("{")).toBe(true);
      expect(yield* decodePayload(wakes[0]!.text)).toMatchObject({
        watchId: w1.watchId,
        watchKind: "github_workflow_run",
        runId: 701,
        outcome: "completed",
        conclusion: "success",
        resumeHint: "publish release notes",
      });
    }).pipe(Effect.provide(testLayer));
  },
);
