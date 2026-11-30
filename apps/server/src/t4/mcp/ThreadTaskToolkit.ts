import {
  OrchestratorMcpFailure,
  T4ThreadDispatchInput,
  T4ThreadDispatchResult,
  type T4ThreadTaskError,
  T4ThreadUnwatchInput,
  T4ThreadUnwatchResult,
  T4ThreadWatchListInput,
  T4ThreadWatchListResult,
} from "@t3tools/contracts";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { callerLinkOrigin } from "../../mcp/linkOrigin.ts";
import { assertLiveCaller, readCaller } from "../../mcp/threadAccess.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadTaskService from "../threadTasks/ThreadTaskService.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagement.ThreadManagementService,
    ThreadTaskService.ThreadTaskService,
    SecureRandom.SecureRandom,
  ],
};
export const ThreadTaskToolkit = Toolkit.make(
  Tool.make("t4_thread_dispatch", {
    ...shared,
    description:
      "Send work to a local peer thread and wake this thread on completion or a block. Follow next and end your turn.",
    parameters: T4ThreadDispatchInput,
    success: T4ThreadDispatchResult,
  }).annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  Tool.make("t4_thread_unwatch", {
    ...shared,
    description:
      "Cancel your subscription to one peer task, or all of them. The target keeps its work.",
    parameters: T4ThreadUnwatchInput,
    success: T4ThreadUnwatchResult,
  }).annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  Tool.make("t4_thread_watch_list", {
    ...shared,
    description: "List the peer tasks owned by this thread, newest first.",
    parameters: T4ThreadWatchListInput,
    success: T4ThreadWatchListResult,
  })
    .annotate(Tool.Readonly, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
);
const localCaller = Effect.fn("ThreadTaskToolkit.localCaller")(function* () {
  const ctx = yield* readCaller();
  if (!ctx.caller || callerLinkOrigin(ctx) || !ThreadTaskService.localPeer(ctx.caller))
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Thread tasks require a local, listed peer thread.",
    });
  yield* assertLiveCaller(ctx);
  return {
    caller: ctx.caller,
    scope: ctx.scope,
    service: yield* ThreadTaskService.ThreadTaskService,
  };
});
const failure = (e: T4ThreadTaskError) =>
  new OrchestratorMcpFailure({ code: e.code, message: e.message });
export const layer = McpToolAccess.toLayer(ThreadTaskToolkit, {
  t4_thread_dispatch: McpToolAccess.writesThreads(
    (p: T4ThreadDispatchInput) => [p.targetThreadId],
    Effect.fn("ThreadTaskToolkit.dispatch")(function* (p) {
      const { caller, scope, service } = yield* localCaller();
      const threads = yield* ThreadManagement.ThreadManagementService;
      const targetShell = yield* threads
        .getThreadShell(p.targetThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      return yield* service
        .dispatch(
          caller,
          p,
          McpInvocationContext.threadLinkFor(scope, p.targetThreadId, targetShell?.title),
        )
        .pipe(Effect.mapError(failure));
    }),
  ),
  t4_thread_unwatch: McpToolAccess.actsAsCaller(
    Effect.fn("ThreadTaskToolkit.unwatch")(function* (p) {
      const { caller, service } = yield* localCaller();
      return yield* service.unwatch(caller.id, p).pipe(Effect.mapError(failure));
    }),
  ),
  t4_thread_watch_list: McpToolAccess.readsAsCaller(
    Effect.fn("ThreadTaskToolkit.list")(function* (p) {
      const { caller, service } = yield* localCaller();
      return yield* service.list(caller.id, p).pipe(Effect.mapError(failure));
    }),
  ),
});
