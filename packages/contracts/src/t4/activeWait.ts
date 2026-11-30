import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "../baseSchemas.ts";
import { OrchestratorMcpFailure } from "../orchestratorMcp.ts";
import { T4ExternalWatchId } from "./externalWatch.ts";
import { T4ThreadTaskId } from "./threadTask.ts";

export const T4ActiveWaitPeerThread = Schema.Struct({
  kind: Schema.Literal("peer_thread"),
  id: T4ThreadTaskId,
  subscriberThreadId: ThreadId,
  targetThreadId: ThreadId,
  targetTitle: Schema.NullOr(Schema.String),
  round: PositiveInt,
  status: Schema.Literals(["running", "blocked"]),
  resumeHint: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type T4ActiveWaitPeerThread = typeof T4ActiveWaitPeerThread.Type;

export const T4ActiveWaitCiRun = Schema.Struct({
  kind: Schema.Literal("ci_run"),
  id: T4ExternalWatchId,
  subscriberThreadId: ThreadId,
  repository: Schema.String,
  runId: Schema.NullOr(PositiveInt),
  runUrl: Schema.NullOr(Schema.String),
  workflowName: Schema.NullOr(Schema.String),
  status: Schema.String,
  resumeHint: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type T4ActiveWaitCiRun = typeof T4ActiveWaitCiRun.Type;

export const T4ActiveWait = Schema.Union([T4ActiveWaitPeerThread, T4ActiveWaitCiRun]);
export type T4ActiveWait = typeof T4ActiveWait.Type;

export const T4ActiveWaitSnapshotEvent = Schema.Struct({
  type: Schema.Literal("snapshot"),
  waits: Schema.Array(T4ActiveWait),
});
export type T4ActiveWaitSnapshotEvent = typeof T4ActiveWaitSnapshotEvent.Type;

export const T4ActiveWaitThreadUpdatedEvent = Schema.Struct({
  type: Schema.Literal("thread_updated"),
  subscriberThreadId: ThreadId,
  waits: Schema.Array(T4ActiveWait),
});
export type T4ActiveWaitThreadUpdatedEvent = typeof T4ActiveWaitThreadUpdatedEvent.Type;

export const T4ActiveWaitEvent = Schema.Union([
  T4ActiveWaitSnapshotEvent,
  T4ActiveWaitThreadUpdatedEvent,
]);
export type T4ActiveWaitEvent = typeof T4ActiveWaitEvent.Type;

export const T4ActiveWaitUnwatchInput = Schema.Struct({
  subscriberThreadId: ThreadId,
  kind: Schema.optional(Schema.Literals(["peer_thread", "ci_run"])),
  watchId: Schema.optional(TrimmedNonEmptyString),
  all: Schema.optional(Schema.Boolean),
});
export type T4ActiveWaitUnwatchInput = typeof T4ActiveWaitUnwatchInput.Type;

export const T4ActiveWaitUnwatchResult = Schema.Struct({
  cancelled: NonNegativeInt,
});
export type T4ActiveWaitUnwatchResult = typeof T4ActiveWaitUnwatchResult.Type;

export class T4ActiveWaitError extends Schema.TaggedError<T4ActiveWaitError>()(
  "T4ActiveWaitError",
  {
    code: OrchestratorMcpFailure.fields.code,
    message: Schema.String,
  },
) {}
