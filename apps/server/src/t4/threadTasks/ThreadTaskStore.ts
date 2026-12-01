import {
  type CommandId,
  type MessageId,
  type OrchestrationV2RunStatus,
  type RunId,
  type ProjectId,
  type T4ThreadTaskId,
  type ThreadId,
  type T4ThreadTaskState,
  T4ThreadTaskError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

export const MAX_CHAIN_DEPTH = 5;
export const MAX_CONSECUTIVE_FAILURES = 3;
export const DAY_MS = 86_400_000;
export const activeStates = ["dispatching", "working", "blocked"] as const;
const failureRoundStates = ["failed", "redirected", "dispatch_refused"] as const;
export const isActive = (state: string) => activeStates.some((active) => active === state);
export const isFailureRoundState = (state: string) =>
  failureRoundStates.some((failed) => failed === state);

export interface Round {
  task_id: T4ThreadTaskId;
  round: number;
  subscriber_thread_id: ThreadId;
  target_thread_id: ThreadId;
  target_command_id: CommandId;
  target_message_id: MessageId;
  target_run_id: RunId | null;
  dispatch_status: OrchestrationV2RunStatus | null;
  delivery: "started" | "queued" | null;
  state: T4ThreadTaskState | "dispatch_refused";
  terminal_reason: string | null;
  refusal_code: T4ThreadTaskError["code"] | null;
  refusal_message: string | null;
  request_fingerprint: string;
  chain_depth: number;
  expects_output: number;
  notify_on_blocked: number;
  notified_block_keys_json: string;
  created_at: string;
}

export interface CurrentRound extends Round {
  resume_hint: string | null;
  target_project_id: ProjectId;
  expires_at: string;
  max_chain_depth: number;
}

export const getRound = Effect.fn("ThreadTaskStore.getRound")(function* (
  sql: SqlClient.SqlClient,
  id: T4ThreadTaskId,
  round?: number,
) {
  const [row] = yield* sql<CurrentRound>`
    SELECT r.*, t.target_project_id, t.resume_hint, t.expires_at, t.max_chain_depth FROM t4_thread_tasks t
    JOIN t4_thread_task_rounds r ON r.task_id=t.id AND r.round=coalesce(${round ?? null},t.current_round)
    WHERE t.id=${id}`;
  return row;
});

export const bindRun = Effect.fn("ThreadTaskStore.bindRun")(function* (
  sql: SqlClient.SqlClient,
  row: Round,
  run: RunId,
  status: OrchestrationV2RunStatus,
  delivery: "started" | "queued",
  at: string,
) {
  yield* sql`UPDATE t4_thread_task_rounds SET target_run_id=${run}, dispatch_status=${status},
    delivery=${delivery}, state='working', updated_at=${at}
    WHERE task_id=${row.task_id} AND round=${row.round} AND state='dispatching' AND (target_run_id IS NULL OR target_run_id=${run})`;
  yield* sql`UPDATE t4_thread_tasks SET state='working',updated_at=${at} WHERE id=${row.task_id} AND current_round=${row.round} AND state='dispatching'`;
});

export const storageError = (cause: unknown) =>
  new T4ThreadTaskError({
    code: "orchestration_error",
    message: "Thread task storage is unavailable.",
    cause,
  });
