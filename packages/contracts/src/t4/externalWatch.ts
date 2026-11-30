import * as Schema from "effect/Schema";
import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";
import { OrchestratorMcpClientRequestId, OrchestratorMcpFailure } from "../orchestratorMcp.ts";

export const T4ExternalWatchId = TrimmedNonEmptyString.pipe(Schema.brand("T4ExternalWatchId"));
export type T4ExternalWatchId = typeof T4ExternalWatchId.Type;

export const T4ExternalWatchKind = Schema.Literals(["github_workflow_run"]);
export type T4ExternalWatchKind = typeof T4ExternalWatchKind.Type;

export const T4ExternalWatchState = Schema.Literals([
  "active",
  "completed",
  "failed",
  "cancelled",
  "expired",
  "unreadable",
]);
export type T4ExternalWatchState = typeof T4ExternalWatchState.Type;

export const T4CiFailedJob = Schema.Struct({
  id: Schema.Number,
  name: Schema.String,
  conclusion: Schema.String,
  htmlUrl: Schema.String,
  failedSteps: Schema.Array(Schema.String),
});
export type T4CiFailedJob = typeof T4CiFailedJob.Type;

export class T4ExternalWatchError extends Schema.TaggedError<T4ExternalWatchError>()(
  "T4ExternalWatchError",
  {
    code: OrchestratorMcpFailure.fields.code,
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const T4CiWatchInput = Schema.Struct({
  runUrl: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(500))),
  runId: Schema.optional(PositiveInt),
  workflow: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  branch: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  headSha: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
  triggeredAfter: Schema.optional(IsoDateTime),
  repository: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  host: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  resumeHint: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(500))),
  timeoutMinutes: Schema.optional(
    PositiveInt.check(Schema.isGreaterThanOrEqualTo(5), Schema.isLessThanOrEqualTo(720)),
  ),
  clientRequestId: Schema.optional(OrchestratorMcpClientRequestId),
});
export type T4CiWatchInput = typeof T4CiWatchInput.Type;

export const T4CiWatchResult = Schema.Struct({
  watchId: Schema.NullOr(T4ExternalWatchId),
  alreadyTerminal: Schema.Boolean,
  host: Schema.String,
  repository: Schema.String,
  runId: Schema.NullOr(PositiveInt),
  runAttempt: Schema.NullOr(PositiveInt),
  runUrl: Schema.NullOr(Schema.String),
  workflowName: Schema.NullOr(Schema.String),
  status: Schema.String,
  conclusion: Schema.NullOr(Schema.String),
  updatedAt: Schema.NullOr(IsoDateTime),
  candidateCount: Schema.optional(NonNegativeInt),
  failedJobs: Schema.optional(Schema.Array(T4CiFailedJob)),
  next: Schema.optional(Schema.String),
});
export type T4CiWatchResult = typeof T4CiWatchResult.Type;

export const T4CiUnwatchInput = Schema.Struct({
  watchId: Schema.optional(T4ExternalWatchId),
  all: Schema.optional(Schema.Boolean),
});
export type T4CiUnwatchInput = typeof T4CiUnwatchInput.Type;

export const T4CiUnwatchResult = Schema.Struct({
  cancelled: NonNegativeInt,
});
export type T4CiUnwatchResult = typeof T4CiUnwatchResult.Type;

const externalWatchCursor = Schema.Struct({
  updatedAt: IsoDateTime,
  id: T4ExternalWatchId,
});

export const T4CiWatchListInput = Schema.Struct({
  state: Schema.optional(Schema.Literals(["active", "all"])),
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(50))),
  cursor: Schema.optional(externalWatchCursor),
});
export type T4CiWatchListInput = typeof T4CiWatchListInput.Type;

export const T4CiWatchListResult = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      watchId: T4ExternalWatchId,
      watchKind: Schema.String,
      state: T4ExternalWatchState,
      host: Schema.String,
      repository: Schema.String,
      runId: Schema.NullOr(PositiveInt),
      workflow: Schema.NullOr(Schema.String),
      status: Schema.NullOr(Schema.String),
      conclusion: Schema.NullOr(Schema.String),
      resumeHint: Schema.NullOr(Schema.String),
      terminalReason: Schema.NullOr(Schema.String),
      updatedAt: IsoDateTime,
    }),
  ),
  nextCursor: Schema.NullOr(externalWatchCursor),
});
export type T4CiWatchListResult = typeof T4CiWatchListResult.Type;
