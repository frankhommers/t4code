import { CommandId, type MessageId, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { DispatchModeLimit } from "../../orchestration-v2/DispatchModeLimit.ts";
import type * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { isTerminalRunStatus } from "../../orchestration-v2/ThreadManagementService.ts";

export interface WithdrawnWake {
  readonly id: string;
  readonly subscriber_thread_id: ThreadId;
  readonly command_id: CommandId;
  readonly message_id: MessageId;
  readonly delivery_status: "pending" | "committed" | "voided" | "rejected";
  readonly error_reason: string | null;
}

/** Marks a wake whose run still has to be inspected; it survives a crash until the drain settles it. */
export const UNDRAINED_REASONS = ["cancel_queued", "interrupt_raced"] as const;

/** Marks a committed wake whose run already executed so later cancels and polls skip it. */
export const EXECUTED_WAKE_REASON = "executed";

export const isUndrainedWake = (wake: Pick<WithdrawnWake, "error_reason">) =>
  wake.error_reason === "cancel_queued" || wake.error_reason === "interrupt_raced";

/** WHERE fragment matching wakes that can still be withdrawn; settled executed wakes are skipped. */
export const WITHDRAWABLE_WAKE =
  "(delivery_status='pending' OR (delivery_status='committed' AND coalesce(error_reason,'')!='executed'))";

/**
 * SET fragment for wakes leaving service: pending ones are void at once, while committed ones stay
 * committed until the drain learns whether their run executed.
 */
export const WITHDRAW_WAKE = `delivery_status=CASE delivery_status WHEN 'pending' THEN 'voided' ELSE delivery_status END,
  error_reason=CASE WHEN delivery_status='pending' THEN NULL WHEN error_reason='interrupt_raced' THEN error_reason ELSE 'cancel_queued' END`;

const cancelRun = Effect.fn("WakeCancellation.cancelRun")(function* (
  store: ProjectionStore.ProjectionStoreV2["Service"],
  orch: Orchestrator.OrchestratorV2["Service"],
  wake: WithdrawnWake,
  interrupt: boolean,
) {
  const threadId = wake.subscriber_thread_id;
  const shell = yield* store.getThreadShell(threadId);
  if (!shell) return "missing" as const;
  const { messages } = yield* store.getThreadRecords(threadId, ["messages"], {
    messageIds: [wake.message_id],
  });
  const runId = messages[0]?.runId;
  if (!runId) return "missing" as const;
  const { runs } = yield* store.getThreadRecords(threadId, ["runs"], { runIds: [runId] });
  const run = runs.find((r) => r.id === runId && r.userMessageId === wake.message_id);
  if (!run) return "missing" as const;
  if (isTerminalRunStatus(run.status)) {
    // A retried interrupt finds the run it already ended.
    if (interrupt && (run.status === "interrupted" || run.status === "cancelled"))
      return "cancelled" as const;
    // Stopping a started run can also end it as cancelled; only an unstarted one never executed.
    return run.status === "cancelled" && run.startedAt === null
      ? ("cancelled" as const)
      : ("already_ran" as const);
  }
  if (run.status !== "queued" && !interrupt) return "already_ran" as const;
  // Deletion already ended the thread's runs, and a deleted thread accepts no commands.
  if (shell.deletedAt !== null) return "cancelled" as const;
  const type = run.status === "queued" ? "queued-run.cancel" : "run.interrupt";
  yield* orch
    .dispatch({
      type,
      threadId,
      runId: run.id,
      commandId: CommandId.make(`${wake.command_id}:${type}`),
    })
    .pipe(Effect.provideService(DispatchModeLimit, undefined));
  return "cancelled" as const;
});

/**
 * Cancels a withdrawn wake's run unless it already executed, and returns the settled delivery status
 * and marker (`"executed"` for kept committed wakes so later withdraws skip them). Fails while the
 * run's fate is unknown, so the caller keeps the undrained marker.
 */
export const settleWithdrawnWake = Effect.fn("WakeCancellation.settleWithdrawnWake")(function* (
  store: ProjectionStore.ProjectionStoreV2["Service"],
  orch: Orchestrator.OrchestratorV2["Service"],
  wake: WithdrawnWake,
) {
  const interrupt = wake.error_reason === "interrupt_raced";
  const outcome = yield* cancelRun(store, orch, wake, interrupt);
  if (outcome === "cancelled") return { deliveryStatus: "voided", errorReason: null } as const;
  if (outcome === "already_ran")
    return { deliveryStatus: "committed", errorReason: EXECUTED_WAKE_REASON } as const;
  // Without a run there is no proof of execution, but an accepted delivery stays recorded.
  return !interrupt && wake.delivery_status === "committed"
    ? ({ deliveryStatus: "committed", errorReason: EXECUTED_WAKE_REASON } as const)
    : ({ deliveryStatus: "voided", errorReason: null } as const);
});
