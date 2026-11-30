import {
  OrchestratorMcpFailure,
  T4CiUnwatchInput,
  T4CiUnwatchResult,
  T4CiWatchInput,
  T4CiWatchListInput,
  T4CiWatchListResult,
  T4CiWatchResult,
  type T4ExternalWatchError,
} from "@t3tools/contracts";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { callerLinkOrigin } from "../../mcp/linkOrigin.ts";
import { assertLiveCaller, readCaller } from "../../mcp/threadAccess.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ExternalWatchService from "../externalWatches/ExternalWatchService.ts";
import { localPeer } from "../threadTasks/ThreadTaskService.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagement.ThreadManagementService,
    ExternalWatchService.ExternalWatchService,
    SecureRandom.SecureRandom,
  ],
};

export const ExternalWatchToolkit = Toolkit.make(
  Tool.make("t4_ci_watch", {
    ...shared,
    description:
      "Watch a non-PR GitHub Actions workflow run on the server with zero model tokens and wake this thread when it finishes or waits for approval. Pass runUrl, runId, or workflow (+ branch/headSha) and end your turn.",
    parameters: T4CiWatchInput,
    success: T4CiWatchResult,
  }).annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  Tool.make("t4_ci_unwatch", {
    ...shared,
    description: "Cancel one active CI watch, or all of them for this thread.",
    parameters: T4CiUnwatchInput,
    success: T4CiUnwatchResult,
  }).annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
  Tool.make("t4_ci_watch_list", {
    ...shared,
    description: "List CI watches owned by this thread, newest first.",
    parameters: T4CiWatchListInput,
    success: T4CiWatchListResult,
  })
    .annotate(Tool.Readonly, true)
    .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients),
);

const localCaller = Effect.fn("ExternalWatchToolkit.localCaller")(function* () {
  const ctx = yield* readCaller();
  if (!ctx.caller || callerLinkOrigin(ctx) || !localPeer(ctx.caller)) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "CI watches require a local, listed peer thread.",
    });
  }
  yield* assertLiveCaller(ctx);
  return {
    caller: ctx.caller,
    service: yield* ExternalWatchService.ExternalWatchService,
  };
});

const failure = (error: T4ExternalWatchError) =>
  new OrchestratorMcpFailure({ code: error.code, message: error.message });

export const layer = McpToolAccess.toLayer(ExternalWatchToolkit, {
  t4_ci_watch: McpToolAccess.actsAsCaller(
    Effect.fn("ExternalWatchToolkit.watch")(function* (params) {
      const { caller, service } = yield* localCaller();
      return yield* service.watchCi(caller, params).pipe(Effect.mapError(failure));
    }),
  ),
  t4_ci_unwatch: McpToolAccess.actsAsCaller(
    Effect.fn("ExternalWatchToolkit.unwatch")(function* (params) {
      const { caller, service } = yield* localCaller();
      return yield* service.unwatch(caller.id, params).pipe(Effect.mapError(failure));
    }),
  ),
  t4_ci_watch_list: McpToolAccess.readsAsCaller(
    Effect.fn("ExternalWatchToolkit.list")(function* (params) {
      const { caller, service } = yield* localCaller();
      return yield* service.list(caller.id, params).pipe(Effect.mapError(failure));
    }),
  ),
});
