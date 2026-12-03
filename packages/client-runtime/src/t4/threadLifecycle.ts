import { type T4ActiveWait, WS_METHODS } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import type { EnvironmentThreadShell } from "../state/models.ts";
import { hasUnseenRunFailure } from "../state/threadSettled.ts";
import { createEnvironmentRpcCommand } from "../state/runtime.ts";

export function createThreadLifecycleEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    inspectKill: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:t4-lifecycle:inspect-kill",
      tag: WS_METHODS.t4LifecycleInspectKill,
    }),
    safeKill: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:t4-lifecycle:safe-kill",
      tag: WS_METHODS.t4LifecycleSafeKill,
    }),
  };
}

export type ThreadDecisionReason =
  | "approval"
  | "input"
  | "subagent"
  | "plan"
  | "guest"
  | "failed"
  | "wait_attention"
  | null;

export function resolveThreadDecisionReason(
  thread: Pick<
    EnvironmentThreadShell,
    | "archivedAt"
    | "deletedAt"
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "hasActionableProposedPlan"
    | "pendingSubagentRequest"
    | "pendingGuestMessageCount"
    | "latestRun"
    | "lastVisitedAt"
  >,
  activeWaits?: ReadonlyArray<T4ActiveWait>,
): ThreadDecisionReason {
  if (thread.archivedAt !== null || thread.deletedAt !== null) return null;
  if (thread.hasPendingApprovals) return "approval";
  if (thread.hasPendingUserInput) return "input";
  if (thread.pendingSubagentRequest != null) return "subagent";
  if (thread.hasActionableProposedPlan) return "plan";
  if ((thread.pendingGuestMessageCount ?? 0) > 0) return "guest";
  if (hasUnseenRunFailure(thread)) return "failed";
  if (activeWaits?.some((wait) => wait.status === "blocked" || wait.status === "waiting")) {
    return "wait_attention";
  }
  return null;
}

export function isThreadNeedsDecision(
  thread: Pick<
    EnvironmentThreadShell,
    | "archivedAt"
    | "deletedAt"
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "hasActionableProposedPlan"
    | "pendingSubagentRequest"
    | "pendingGuestMessageCount"
    | "latestRun"
    | "lastVisitedAt"
  >,
  activeWaits?: ReadonlyArray<T4ActiveWait>,
): boolean {
  return resolveThreadDecisionReason(thread, activeWaits) !== null;
}
