import * as Schema from "effect/Schema";
import {
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";
import { OrchestrationV2RunStatus } from "../orchestrationV2.ts";
import { OrchestratorMcpThreadSendInput, OrchestratorMcpFailure } from "../orchestratorMcp.ts";

export const T4ThreadTaskId = TrimmedNonEmptyString.pipe(Schema.brand("T4ThreadTaskId"));
export type T4ThreadTaskId = typeof T4ThreadTaskId.Type;

export const T4ThreadTaskState = Schema.Literals([
  "dispatching",
  "working",
  "blocked",
  "completed",
  "failed",
  "redirected",
  "cancelled",
  "expired",
]);
export type T4ThreadTaskState = typeof T4ThreadTaskState.Type;
export const T4ThreadTaskOutcome = Schema.Literals([
  "blocked",
  "completed",
  "failed",
  "redirected",
  "expired",
]);
export type T4ThreadTaskOutcome = typeof T4ThreadTaskOutcome.Type;

export class T4ThreadTaskError extends Schema.TaggedError<T4ThreadTaskError>()(
  "T4ThreadTaskError",
  {
    code: OrchestratorMcpFailure.fields.code,
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const T4ThreadDispatchInput = Schema.Struct({
  targetThreadId: ThreadId,
  message: OrchestratorMcpThreadSendInput.fields.message,
  threadTaskId: Schema.optional(T4ThreadTaskId),
  freshContext: OrchestratorMcpThreadSendInput.fields.freshContext,
  outputSchema: Schema.optional(
    Schema.Record(Schema.String, Schema.Json).annotate({
      description: "JSON Schema for the result to return when this thread wakes.",
    }),
  ),
  notifyOnBlocked: Schema.optional(Schema.Boolean),
  resumeHint: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(500))),
  clientRequestId: OrchestratorMcpThreadSendInput.fields.clientRequestId,
});
export type T4ThreadDispatchInput = typeof T4ThreadDispatchInput.Type;

export const T4ThreadDispatchResult = Schema.Struct({
  threadTaskId: T4ThreadTaskId,
  round: PositiveInt,
  targetThreadId: ThreadId,
  link: Schema.String,
  targetMessageId: MessageId,
  targetRunId: RunId,
  status: OrchestrationV2RunStatus,
  delivery: Schema.Literals(["started", "queued"]),
  chainDepth: PositiveInt,
  maxChainDepth: PositiveInt,
  next: Schema.String,
});
export type T4ThreadDispatchResult = typeof T4ThreadDispatchResult.Type;

export const T4ThreadUnwatchInput = Schema.Struct({
  threadTaskId: Schema.optional(T4ThreadTaskId),
  all: Schema.optional(Schema.Boolean),
});
export type T4ThreadUnwatchInput = typeof T4ThreadUnwatchInput.Type;
export const T4ThreadUnwatchResult = Schema.Struct({ cancelled: NonNegativeInt });
export type T4ThreadUnwatchResult = typeof T4ThreadUnwatchResult.Type;

const cursor = Schema.Struct({ updatedAt: IsoDateTime, id: T4ThreadTaskId });
export const T4ThreadWatchListInput = Schema.Struct({
  state: Schema.optional(Schema.Literals(["active", "all"])),
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(50))),
  cursor: Schema.optional(cursor),
});
export type T4ThreadWatchListInput = typeof T4ThreadWatchListInput.Type;
export const T4ThreadWatchListResult = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      threadTaskId: T4ThreadTaskId,
      round: PositiveInt,
      state: T4ThreadTaskState,
      targetThreadId: ThreadId,
      targetRunId: Schema.NullOr(RunId),
      chainDepth: PositiveInt,
      maxChainDepth: PositiveInt,
      resumeHint: Schema.NullOr(Schema.String),
      terminalReason: Schema.NullOr(Schema.String),
      updatedAt: IsoDateTime,
    }),
  ),
  nextCursor: Schema.NullOr(cursor),
});
export type T4ThreadWatchListResult = typeof T4ThreadWatchListResult.Type;
