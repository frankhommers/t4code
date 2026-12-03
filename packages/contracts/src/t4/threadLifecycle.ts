import * as Schema from "effect/Schema";

import { NonNegativeInt, ThreadId } from "../baseSchemas.ts";
import { T4ThreadTaskId } from "./threadTask.ts";

export const T4LifecycleKillMode = Schema.Literals(["archive_and_clean", "delete_and_clean"]);
export type T4LifecycleKillMode = typeof T4LifecycleKillMode.Type;

export const T4KillWarningKind = Schema.Literals([
  "dirty_files",
  "unmerged_commits",
  "detached_head",
  "paused_git_operation",
  "unpushed_submodules",
  "shared_worktree",
  "open_terminal",
  "live_session",
  "active_waits",
  "dispatched_targets",
  "inspection_failed",
]);
export type T4KillWarningKind = typeof T4KillWarningKind.Type;

export const T4KillWarning = Schema.Struct({
  kind: T4KillWarningKind,
  summary: Schema.String,
});
export type T4KillWarning = typeof T4KillWarning.Type;

export const T4KillDispatchedTarget = Schema.Struct({
  taskId: T4ThreadTaskId,
  targetThreadId: ThreadId,
  targetTitle: Schema.NullOr(Schema.String),
});
export type T4KillDispatchedTarget = typeof T4KillDispatchedTarget.Type;

export const T4InspectKillInput = Schema.Struct({
  threadId: ThreadId,
});
export type T4InspectKillInput = typeof T4InspectKillInput.Type;

export const T4InspectKillResult = Schema.Struct({
  threadId: ThreadId,
  worktreePath: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  worktreeExists: Schema.Boolean,
  canRemoveWorktree: Schema.Boolean,
  isSharedWorktree: Schema.Boolean,
  sharedThreadCount: NonNegativeInt,
  dirtyFileCount: NonNegativeInt,
  hasUnmergedCommits: Schema.Boolean,
  activeWaitCount: NonNegativeInt,
  activeDispatchedTargets: Schema.Array(T4KillDispatchedTarget),
  warnings: Schema.Array(T4KillWarning),
  requiresConfirmation: Schema.Boolean,
});
export type T4InspectKillResult = typeof T4InspectKillResult.Type;

export const T4SafeKillInput = Schema.Struct({
  threadId: ThreadId,
  mode: T4LifecycleKillMode,
  removeWorktree: Schema.optional(Schema.Boolean),
  forceConfirmed: Schema.optional(Schema.Boolean),
  interruptDispatchedTargets: Schema.optional(Schema.Boolean),
});
export type T4SafeKillInput = typeof T4SafeKillInput.Type;

export const T4SafeKillResult = Schema.Struct({
  threadId: ThreadId,
  mode: T4LifecycleKillMode,
  threadArchived: Schema.Boolean,
  threadDeleted: Schema.Boolean,
  worktreeRemoved: Schema.Boolean,
  worktreeKeptReason: Schema.NullOr(Schema.String),
  cancelledWaits: NonNegativeInt,
  interruptedTargets: NonNegativeInt,
});
export type T4SafeKillResult = typeof T4SafeKillResult.Type;

export const T4LifecycleErrorCode = Schema.Literals([
  "not_found",
  "confirmation_required",
  "invalid_request",
  "orchestration_error",
  "vcs_error",
]);
export type T4LifecycleErrorCode = typeof T4LifecycleErrorCode.Type;

export class T4LifecycleError extends Schema.TaggedError<T4LifecycleError>()("T4LifecycleError", {
  code: T4LifecycleErrorCode,
  message: Schema.String,
}) {}
