import {
  CommandId,
  type MessageId,
  OrchestrationV2Notification,
  type OrchestrationV2Run,
  type RuntimeRequestId,
  type T4ThreadTaskId,
  type T4ThreadTaskError,
  type T4ThreadTaskOutcome,
  type ThreadId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as CommandReceipts from "../../orchestration-v2/CommandReceiptStore.ts";
import { DispatchModeLimit } from "../../orchestration-v2/DispatchModeLimit.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { latestRestartContinuation } from "../../orchestration-v2/RestartBackgroundNote.ts";
import { isTerminalRunStatus } from "../../orchestration-v2/ThreadManagementService.ts";
import { userFacingDispatchErrorMessage } from "../../orchestration-v2/UserFacingErrors.ts";
import * as ActiveWaitBus from "../activeWaits/ActiveWaitBus.ts";
import * as T4Sqlite from "../persistence/T4Sqlite.ts";
import * as ExternalWatchReactor from "../externalWatches/ExternalWatchReactor.ts";
import {
  activeStates,
  bindRun,
  DAY_MS,
  getRound,
  isActive,
  type CurrentRound,
  storageError,
} from "./ThreadTaskStore.ts";

interface Wake {
  id: string;
  task_id: T4ThreadTaskId;
  subscriber_thread_id: ThreadId;
  round: number;
  wake_seq: number;
  command_id: CommandId;
  message_id: MessageId;
  payload_text: string;
  notification_json: string;
  kind: "terminal" | "blocked";
  attempt_count: number;
  delivery_status: "pending" | "committed" | "voided" | "rejected";
  error_reason: string | null;
  updated_at: string;
}
type Block = { kind: string; requestId?: RuntimeRequestId };
type Decision = {
  outcome: T4ThreadTaskOutcome;
  reason: string;
  run?: OrchestrationV2Run;
  block?: Block;
};
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));
const notificationJsonSchema = Schema.fromJsonString(OrchestrationV2Notification);
const encodeNotification = Schema.encodeEffect(notificationJsonSchema);
const decodeNotification = Schema.decodeEffect(notificationJsonSchema);
const decodeStringArray = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const MAX_WAKE_REMINT = 2;
const transientFailure =
  /temporar(?:y|ily)|transient|timed? ?out|SQLITE_(?:BUSY|LOCKED)|ECONNRESET|EAGAIN|unavailable|connection (?:lost|reset)/i;
const blockKinds = new Set([
  "user_input",
  "command",
  "file-read",
  "file-change",
  "mcp-elicitation",
  "permission",
]);
const observeError = (error: unknown) =>
  Effect.logWarning("Thread task reconciliation will retry.", { error });
const make = Effect.gen(function* () {
  const db = yield* T4Sqlite.T4Sqlite;
  const orchestrationSql = yield* SqlClient.SqlClient;
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const receipts = yield* CommandReceipts.CommandReceiptStoreV2;
  const events = yield* EventSink.EventSinkV2;
  const orch = yield* Orchestrator.OrchestratorV2;
  const observer = yield* Orchestrator.ThreadStopObserver;
  const externalWatches = yield* Effect.serviceOption(ExternalWatchReactor.ExternalWatchReactor);
  const scope = yield* Effect.scope;
  const bus = yield* ActiveWaitBus.ActiveWaitBus;
  const lock = yield* KeyedLock.make<ThreadId>();
  const evaluations = yield* KeyedLock.make<T4ThreadTaskId>();
  const byTarget = new Map<ThreadId, Set<T4ThreadTaskId>>();
  const bySubscriber = new Map<ThreadId, Set<T4ThreadTaskId>>();
  const wakeSubscribers = new Set<ThreadId>();
  const stopped = new Map<ThreadId, { fence: number; through: string }>();
  const withdrawn = new Map<MessageId, string>();
  const inFlight = new Map<string, { valid: boolean }>();
  const sending = new Set<CommandId>();
  const awaiting = new Set<string>();
  const setSending = (id: CommandId, active: boolean) => {
    if (active) sending.add(id);
    else sending.delete(id);
  };
  const track = (
    row: Pick<CurrentRound, "task_id" | "target_thread_id" | "subscriber_thread_id">,
    active: boolean,
  ) => {
    for (const [map, key] of [
      [byTarget, row.target_thread_id],
      [bySubscriber, row.subscriber_thread_id],
    ] as const) {
      const entries = map.get(key);
      if (active) {
        if (entries) entries.add(row.task_id);
        else map.set(key, new Set([row.task_id]));
      } else if (entries) {
        entries.delete(row.task_id);
        if (!entries.size) map.delete(key);
      }
    }
  };

  const nextWake = Effect.fn("ThreadTaskReactor.nextWake")(function* (
    sql: SqlClient.SqlClient,
    row: CurrentRound,
    kind: Wake["kind"],
    payload: string,
    notification: string,
    at: string,
    attempt = 0,
  ) {
    const [seq] = yield* sql<{
      n: number;
    }>`SELECT coalesce(max(wake_seq),0)+1 AS n FROM t4_thread_task_wakes WHERE task_id=${row.task_id} AND round=${row.round}`;
    wakeSubscribers.add(row.subscriber_thread_id);
    const n = seq!.n;
    const id = `${row.task_id}:r${row.round}:s${n}`;
    const messageId = `message:t4-thread-task-wake:${id}`;
    yield* sql`INSERT INTO t4_thread_task_wakes (id,task_id,subscriber_thread_id,round,wake_seq,kind,command_id,message_id,payload_text,notification_json,attempt_count,delivery_status,created_at,updated_at)
      VALUES (${id},${row.task_id},${row.subscriber_thread_id},${row.round},${n},${kind},${"server:t4-thread-task-wake:" + id},${messageId},${payload},${notification},${attempt},'pending',${at},${at})`;
    yield* sql`INSERT INTO t4_thread_causal_budget VALUES (${messageId},${row.subscriber_thread_id},${row.task_id},'inbound_wake',${row.chain_depth},${at})`;
  });

  const enqueue = Effect.fn("ThreadTaskReactor.enqueue")(function* (
    sql: SqlClient.SqlClient,
    row: CurrentRound,
    decision: Decision,
    at: string,
    targetTitle?: string,
  ) {
    const { outcome, run, block, reason } = decision;
    const value = row.expects_output && outcome === "completed" ? run?.output?.value : undefined;
    const output =
      value === undefined
        ? {}
        : Buffer.byteLength(yield* encodeJson(value)) <= 8000
          ? { output: value }
          : { outputOmitted: true };
    const guidance =
      block?.kind === "user_input"
        ? "Answer via t3_pending_request only if the answer follows directly from your instructions. Otherwise ask the user."
        : block
          ? "Ask the user directly."
          : "Read the target with t3_thread_read for full output. For another round use t4_thread_dispatch with this threadTaskId.";
    const payload = yield* encodeJson({
      threadTaskId: row.task_id,
      round: row.round,
      chainDepth: row.chain_depth,
      maxChainDepth: row.max_chain_depth,
      targetThreadId: row.target_thread_id,
      link: formatThreadLink({ threadId: row.target_thread_id, environmentId: null }, targetTitle),
      effectiveRunId: run?.id ?? row.target_run_id,
      outcome,
      reason,
      ...(bySubscriber.has(row.target_thread_id) ||
      Option.exists(externalWatches, (ew) => ew.hasActiveWatch(row.target_thread_id))
        ? { targetStillWaiting: true }
        : {}),
      ...(row.resume_hint ? { resumeHint: row.resume_hint } : {}),
      ...block,
      ...output,
      guidance,
    });
    const notification: OrchestrationV2Notification = {
      source: { kind: "system" },
      outcome: outcome === "completed" ? "completed" : outcome === "blocked" ? "updated" : "failed",
      summary: `Thread task ${row.task_id}, round ${row.round}: ${outcome}.`,
    };
    yield* nextWake(
      sql,
      row,
      block ? "blocked" : "terminal",
      payload,
      yield* encodeNotification(notification),
      at,
    );
  });

  const cancelRun = Effect.fn("ThreadTaskReactor.cancelRun")(function* (
    wake: Wake,
    interrupt: boolean,
  ) {
    const shell = yield* store.getThreadShell(wake.subscriber_thread_id);
    if (!shell || shell.deletedAt) return;
    const { messages, runs } = yield* store.getThreadRecords(
      wake.subscriber_thread_id,
      ["messages", "runs"],
      { messageIds: [wake.message_id] },
    );
    const run = runs.find(
      (r) => r.id === messages[0]?.runId && r.userMessageId === wake.message_id,
    );
    if (!run || isTerminalRunStatus(run.status)) return;
    const type =
      run.status === "queued" ? "queued-run.cancel" : interrupt ? "run.interrupt" : undefined;
    if (!type) return;
    yield* orch.dispatch({
      type,
      threadId: wake.subscriber_thread_id,
      runId: run.id,
      commandId: CommandId.make(`${wake.command_id}:${type}`),
    });
  });

  const invalidate = (rows: readonly Pick<Wake, "id" | "message_id" | "updated_at">[]) => {
    for (const row of rows) {
      withdrawn.set(row.message_id, row.updated_at);
      const flight = inFlight.get(row.id);
      if (flight) flight.valid = false;
    }
  };
  const drainVoided = Effect.fn("ThreadTaskReactor.drainVoided")(function* (rows: readonly Wake[]) {
    const sql = yield* db.getClient;
    yield* Effect.forEach(
      rows,
      (wake) =>
        Effect.gen(function* () {
          if (inFlight.has(wake.id)) return;
          yield* cancelRun(wake, wake.error_reason === "interrupt_raced");
          yield* sql`UPDATE t4_thread_task_wakes SET error_reason=NULL WHERE id=${wake.id} AND delivery_status='voided'`;
        }).pipe(Effect.catch(observeError)),
      { discard: true },
    );
  });

  const cancel = Effect.fn("ThreadTaskReactor.cancel")(function* (
    thread: ThreadId,
    reason: string,
    id?: T4ThreadTaskId,
    through?: string,
  ) {
    const sql = yield* db.getClient;
    const now = DateTime.formatIso(yield* DateTime.now);
    const { rows, wakes } = yield* lock.withLock(
      thread,
      sql
        .withTransaction(
          Effect.gen(function* () {
            const rounds = sql`SELECT task_id,round FROM t4_thread_task_rounds WHERE subscriber_thread_id=${thread}
        AND (${id ?? null} IS NULL OR task_id=${id ?? null}) AND (${through ?? null} IS NULL OR created_at<=${through ?? null})`;
            const rows =
              yield* sql<CurrentRound>`SELECT r.* FROM t4_thread_task_rounds r WHERE (task_id,round) IN (${rounds}) AND state IN ${sql.in(activeStates)}`;
            yield* sql`UPDATE t4_thread_task_rounds SET state='cancelled',terminal_reason=${reason},updated_at=${now} WHERE (task_id,round) IN (${rounds}) AND state IN ${sql.in(activeStates)}`;
            yield* sql`UPDATE t4_thread_tasks SET state='cancelled',terminal_reason=${reason},updated_at=${now} WHERE (id,current_round) IN (${rounds}) AND state IN ${sql.in(activeStates)}`;
            const wakes =
              yield* sql<Wake>`UPDATE t4_thread_task_wakes SET delivery_status='voided',error_reason=CASE WHEN delivery_status='committed' THEN 'cancel_queued' ELSE NULL END,updated_at=${now} WHERE (task_id,round) IN (${rounds}) AND delivery_status IN ('pending','committed') RETURNING *`;
            return { rows, wakes };
          }),
        )
        .pipe(
          Effect.tap(({ rows, wakes }) =>
            Effect.sync(() => {
              rows.forEach((r) => track(r, false));
              invalidate(wakes);
            }),
          ),
        ),
    );
    if (rows.length > 0) yield* bus.notify(thread);
    yield* drainVoided(wakes);
    return rows.length;
  });

  const deliver = Effect.fn("ThreadTaskReactor.deliver")(function* (wake: Wake) {
    if (inFlight.has(wake.id)) return;
    const flight = { valid: true };
    inFlight.set(wake.id, flight);
    yield* Effect.gen(function* () {
      const sql = yield* db.getClient;
      const [live] = yield* sql<{
        created_at: string;
      }>`SELECT r.created_at FROM t4_thread_task_wakes w JOIN t4_thread_task_rounds r ON r.task_id=w.task_id AND r.round=w.round WHERE w.id=${wake.id} AND w.delivery_status='pending'`;
      if (!live) return;
      const fence = () => stopped.get(wake.subscriber_thread_id);
      const before = fence()?.fence;
      const stoppedRound = () => live.created_at <= (fence()?.through ?? "");
      if (stoppedRound()) {
        yield* cancel(wake.subscriber_thread_id, "subscriber_stopped", undefined, fence()?.through);
        return;
      }
      const shell = yield* store.getThreadShell(wake.subscriber_thread_id);
      const permanent = !shell || shell.archivedAt !== null || shell.deletedAt !== null;
      const now = DateTime.formatIso(yield* DateTime.now);
      const reject = (reason: string) =>
        sql`UPDATE t4_thread_task_wakes SET delivery_status='rejected',error_reason=${reason},updated_at=${now} WHERE id=${wake.id} AND delivery_status='pending'`;
      if (permanent) {
        yield* reject("subscriber_unavailable");
        return;
      }
      const notification = yield* decodeNotification(wake.notification_json);
      const result = yield* orch
        .dispatch({
          type: "message.dispatch",
          threadId: wake.subscriber_thread_id,
          commandId: wake.command_id,
          messageId: wake.message_id,
          dispatchMode: { type: "queue_after_active" },
          text: wake.payload_text,
          attachments: [],
          createdBy: "agent",
          creationSource: "server",
          notification,
        })
        .pipe(
          Effect.provideService(DispatchModeLimit, undefined),
          Effect.provideService(
            Orchestrator.NotificationAdmission,
            (id) => id !== wake.message_id || (flight.valid && !stoppedRound()),
          ),
          Effect.result,
        );
      if (result._tag === "Failure") {
        const failure = result.failure;
        if (!flight.valid || stoppedRound()) {
          yield* sql`UPDATE t4_thread_task_wakes SET delivery_status='voided',error_reason=NULL,updated_at=${now} WHERE id=${wake.id} AND delivery_status='pending'`;
          return;
        }
        if (failure._tag === "OrchestratorCommandPreviouslyRejectedError") {
          yield* lock.withLock(
            wake.subscriber_thread_id,
            sql.withTransaction(
              Effect.gen(function* () {
                const changed = yield* sql<{
                  id: string;
                }>`UPDATE t4_thread_task_wakes SET delivery_status='rejected',error_reason='receipt_rejected',updated_at=${now}
              WHERE id=${wake.id} AND delivery_status='pending' RETURNING id`;
                const transientReceipt =
                  transientFailure.test(failure.detail) ||
                  wake.error_reason === `transient:${failure.detail}`;
                if (
                  !changed.length ||
                  wake.attempt_count >= MAX_WAKE_REMINT ||
                  !transientReceipt ||
                  stoppedRound()
                )
                  return;
                const row = yield* getRound(sql, wake.task_id, wake.round);
                if (row)
                  yield* nextWake(
                    sql,
                    row,
                    wake.kind,
                    wake.payload_text,
                    wake.notification_json,
                    now,
                    wake.attempt_count + 1,
                  );
              }),
            ),
          );
        } else if (
          failure._tag === "OrchestratorThreadAboveModeLimitError" ||
          failure._tag === "OrchestratorRuntimeModeAboveCeilingError" ||
          failure._tag === "OrchestratorThreadMovedError" ||
          failure._tag === "OrchestratorCommandIdConflictError"
        ) {
          yield* reject(failure._tag);
        } else {
          const detail = userFacingDispatchErrorMessage(failure) ?? failure.message;
          if (/archived|deleted|cannot queue messages|not found|withdrawn/i.test(detail))
            yield* reject("subscriber_unavailable");
          else if (transientFailure.test(detail)) {
            // A rejection receipt can retain only the outer dispatch error and lose its transient cause.
            const receipt = yield* receipts.getByCommandId(wake.command_id);
            if (
              Option.exists(receipt, (r) => r.status === "rejected" && r.error === failure.message)
            )
              yield* sql`UPDATE t4_thread_task_wakes SET error_reason=${"transient:" + failure.message},updated_at=${now} WHERE id=${wake.id} AND delivery_status='pending'`;
          }
        }
        return;
      }
      const committed = yield* lock.withLock(
        wake.subscriber_thread_id,
        sql<{
          id: string;
        }>`UPDATE t4_thread_task_wakes SET delivery_status='committed',updated_at=${now} WHERE id=${wake.id} AND delivery_status='pending' RETURNING id`,
      );
      if (!flight.valid || !committed.length || (before !== fence()?.fence && stoppedRound())) {
        invalidate([{ id: wake.id, message_id: wake.message_id, updated_at: now }]);
        yield* sql`UPDATE t4_thread_task_wakes SET delivery_status='voided',error_reason='interrupt_raced',updated_at=${now} WHERE id=${wake.id}`;
        yield* cancelRun(wake, true);
        yield* sql`UPDATE t4_thread_task_wakes SET error_reason=NULL WHERE id=${wake.id} AND delivery_status='voided'`;
      }
    }).pipe(Effect.ensuring(Effect.sync(() => inFlight.delete(wake.id))));
  });

  const flushPendingWakes = Effect.fn("ThreadTaskReactor.flushPendingWakes")(function* (
    taskId?: T4ThreadTaskId,
  ) {
    const sql = yield* db.getClient;
    const rows =
      yield* sql<Wake>`SELECT * FROM t4_thread_task_wakes WHERE delivery_status='pending' AND (${taskId ?? null} IS NULL OR task_id=${taskId ?? null}) ORDER BY created_at,wake_seq`;
    yield* Effect.forEach(rows, (row) => deliver(row).pipe(Effect.catch(observeError)), {
      discard: true,
    });
  });

  const evaluate = Effect.fn("ThreadTaskReactor.evaluateRound")(function* (taskId: T4ThreadTaskId) {
    const sql = yield* db.getClient;
    const initial = yield* getRound(sql, taskId);
    if (!initial || !isActive(initial.state)) return [];
    const now = yield* Clock.currentTimeMillis;
    const at = DateTime.formatIso(DateTime.makeUnsafe(now));
    const target = yield* store.getThreadShell(initial.target_thread_id);
    const decisions: Decision[] = [];
    let bound: OrchestrationV2Run | undefined;
    let accepted: OrchestrationV2Run | undefined;
    let waitFor: OrchestrationV2Run | undefined;
    let blocks: Block[] = [];
    if (initial.expires_at <= at) decisions.push({ outcome: "expired", reason: "ttl_expired" });
    else if (!target || target.deletedAt)
      decisions.push({ outcome: "failed", reason: "target_deleted" });
    else if (target.archivedAt) decisions.push({ outcome: "failed", reason: "target_archived" });
    else {
      const data = yield* store.getThreadRecords(
        initial.target_thread_id,
        ["messages", "runs", "runtimeRequests"],
        { messageIds: [initial.target_message_id], runtimeRequestStatuses: ["pending"] },
      );
      let origin = data.runs.find(
        (r) => r.id === (initial.target_run_id ?? data.messages[0]?.runId),
      );
      if (data.messages[0]?.runId && !initial.target_run_id) {
        const stored = yield* events
          .readByCommandId({ commandId: initial.target_command_id })
          .pipe(Stream.runCollect);
        for (const { event } of stored) {
          if (
            event.type === "run.created" &&
            event.threadId === initial.target_thread_id &&
            event.payload.userMessageId === initial.target_message_id
          ) {
            accepted = event.payload;
            origin = data.runs.find((r) => r.id === event.payload.id);
            break;
          }
        }
      }
      bound = origin;
      if (!origin) {
        if (
          !initial.target_run_id &&
          !sending.has(initial.target_command_id) &&
          now - DateTime.toEpochMillis(DateTime.makeUnsafe(initial.created_at)) >= 60_000
        ) {
          const receipt = yield* receipts.getByCommandId(initial.target_command_id);
          if (Option.isNone(receipt) || receipt.value.status === "rejected")
            decisions.push({ outcome: "failed", reason: "dispatch_lost" });
        }
      } else if (origin.userMessageId !== initial.target_message_id)
        decisions.push({ outcome: "redirected", reason: "run_redirected", run: origin });
      else {
        const effective = latestRestartContinuation(data.runs, origin);
        const owned = new Set([effective.id]);
        let redirected = false;
        let ancestor = effective;
        while (ancestor.id !== origin.id && ancestor.restartContinuationOfRunId) {
          if (
            ancestor.userMessageId !==
            `message:restart-continuation:${ancestor.restartContinuationOfRunId}`
          )
            redirected = true;
          const parent = data.runs.find((r) => r.id === ancestor.restartContinuationOfRunId);
          if (!parent || owned.has(parent.id)) break;
          owned.add(parent.id);
          ancestor = parent;
        }
        if (redirected)
          decisions.push({ outcome: "redirected", reason: "run_redirected", run: effective });
        else if (isTerminalRunStatus(effective.status)) {
          if (yield* orch.restartContinuationPending(effective)) waitFor = effective;
          else if (
            !(
              initial.expects_output &&
              effective.status === "completed" &&
              effective.output === undefined
            )
          ) {
            decisions.push({
              outcome: effective.status === "completed" ? "completed" : "failed",
              reason: effective.status,
              run: effective,
            });
          }
        } else if (initial.notify_on_blocked) {
          const candidates = data.runtimeRequests.filter(
            (r) =>
              r.status === "pending" &&
              r.responseCapability.type === "live" &&
              blockKinds.has(r.kind),
          );
          if (candidates.length > 0) {
            const { nodes: targetNodes } = yield* store.getThreadRecords(initial.target_thread_id, [
              "nodes",
            ]);
            const nodes = new Set(
              targetNodes.filter((n) => n.runId !== null && owned.has(n.runId)).map((n) => n.id),
            );
            blocks = candidates
              .filter((r) => nodes.has(r.nodeId))
              .map((r) => ({ kind: r.kind, requestId: r.id }));
          }
          if (
            effective.status === "queued" &&
            data.runs.some((r) => r.status === "queued" && r.queueHeld)
          )
            blocks.push({ kind: "queue_held" });
          for (const block of blocks)
            decisions.push({ outcome: "blocked", reason: block.kind, run: effective, block });
        }
      }
    }
    const result = yield* lock.withLock(
      initial.subscriber_thread_id,
      sql
        .withTransaction(
          Effect.gen(function* () {
            const row = yield* getRound(sql, taskId);
            if (!row || row.round !== initial.round || !isActive(row.state))
              return { wakes: [], terminal: false, changed: false };
            if (bound && row.target_run_id && row.target_run_id !== bound.id)
              return { wakes: [], terminal: false, changed: false };
            if (bound && !row.target_run_id)
              yield* bindRun(
                sql,
                row,
                bound.id,
                (accepted ?? bound).status,
                (accepted ?? bound).status === "queued" ? "queued" : "started",
                at,
              );
            const terminal = decisions.find((d) => d.outcome !== "blocked");
            const activeKeys = blocks.map((block) => block.requestId ?? block.kind);
            const wakes =
              terminal || row.state === "blocked"
                ? yield* sql<Wake>`UPDATE t4_thread_task_wakes SET delivery_status='voided',error_reason=CASE WHEN delivery_status='committed' THEN 'cancel_queued' ELSE NULL END,updated_at=${at}
        WHERE task_id=${taskId} AND round=${row.round} AND kind='blocked' AND delivery_status IN ('pending','committed')
          AND coalesce(json_extract(payload_text,'$.requestId'),json_extract(payload_text,'$.kind')) NOT IN (SELECT value FROM json_each(${yield* encodeJson(activeKeys)})) RETURNING *`
                : [];
            const notified = new Set(yield* decodeStringArray(row.notified_block_keys_json));
            const previousKeys = new Set(notified);
            for (const key of notified) if (!activeKeys.includes(key)) notified.delete(key);
            for (const decision of decisions) {
              const key = decision.block?.requestId ?? decision.block?.kind;
              if (key && notified.has(key)) continue;
              if (key) notified.add(key);
              yield* enqueue(sql, row, decision, at, target?.title);
            }
            const state =
              terminal?.outcome ?? (blocks.length ? "blocked" : bound ? "working" : row.state);
            if (
              row.state !== state ||
              previousKeys.size !== notified.size ||
              activeKeys.some((key) => !previousKeys.has(key))
            ) {
              yield* sql`UPDATE t4_thread_tasks SET state=${state},terminal_reason=${terminal?.reason ?? null},updated_at=${at} WHERE id=${taskId}`;
              yield* sql`UPDATE t4_thread_task_rounds SET state=${state},terminal_reason=${terminal?.reason ?? null},notified_block_keys_json=${yield* encodeJson([...notified])},updated_at=${at} WHERE task_id=${taskId} AND round=${row.round}`;
            }
            return { wakes, terminal: Boolean(terminal), changed: row.state !== state };
          }),
        )
        .pipe(
          Effect.tap((result) =>
            Effect.sync(() => {
              if (result.terminal) track(initial, false);
              invalidate(result.wakes);
            }),
          ),
        ),
    );
    if (result.changed) yield* bus.notify(initial.subscriber_thread_id);
    if (waitFor) {
      const key = taskId + ":" + waitFor.id;
      if (!awaiting.has(key)) {
        awaiting.add(key);
        yield* orch
          .awaitRestartContinuation(waitFor)
          .pipe(
            Effect.andThen(Effect.suspend(() => reconcileTask(taskId))),
            Effect.catch(observeError),
            Effect.ensuring(Effect.sync(() => awaiting.delete(key))),
            Effect.forkIn(scope),
          );
      }
    }
    return result.wakes;
  });

  const reconcileTask: (id: T4ThreadTaskId) => Effect.Effect<void, T4ThreadTaskError> = Effect.fn(
    "ThreadTaskReactor.reconcileTask",
  )(function* (id: T4ThreadTaskId) {
    const wakes = yield* evaluations.withLock(id, evaluate(id));
    yield* drainVoided(wakes);
    yield* flushPendingWakes(id);
  }, Effect.mapError(storageError));

  let recoveredStops = false;
  const sweep = Effect.fn("ThreadTaskReactor.sweep")(function* () {
    const sql = yield* db.getClient;
    const cutoff = DateTime.formatIso(
      DateTime.makeUnsafe((yield* Clock.currentTimeMillis) - 7 * DAY_MS),
    );
    yield* sql`DELETE FROM t4_thread_tasks WHERE state NOT IN ${sql.in(activeStates)} AND updated_at<${cutoff}`;
    const owners = yield* sql<{
      subscriber_thread_id: ThreadId;
    }>`SELECT DISTINCT subscriber_thread_id FROM t4_thread_task_wakes WHERE delivery_status IN ('pending','committed')`;
    wakeSubscribers.clear();
    for (const owner of owners) wakeSubscribers.add(owner.subscriber_thread_id);
    const rows =
      yield* sql<CurrentRound>`SELECT r.* FROM t4_thread_tasks t JOIN t4_thread_task_rounds r ON t.id=r.task_id AND t.current_round=r.round WHERE t.state IN ${sql.in(activeStates)}`;
    if (!recoveredStops) {
      const ids = [
        ...new Set([...wakeSubscribers, ...rows.map((row) => row.subscriber_thread_id)]),
      ];
      if (ids.length) {
        // A held interrupt commits delegated-tasks.stop in the same transaction; plain interrupts do not.
        const durable = yield* orchestrationSql<{ threadId: ThreadId; through: string }>`
          SELECT aggregate_id AS threadId,max(accepted_at) AS through FROM orchestration_command_receipts r
          WHERE aggregate_kind='thread' AND aggregate_id IN (SELECT value FROM json_each(${yield* encodeJson(ids)}))
            AND status='accepted' AND accepted_at >= ${cutoff} AND
            (command_type='thread.stop' OR (command_type='run.interrupt' AND EXISTS (
              SELECT 1 FROM orchestration_v2_effect_outbox e
              WHERE e.effect_id='effect:' || r.command_id || ':delegated-tasks.stop')))
          GROUP BY aggregate_id`;
        for (const { threadId, through } of durable) {
          const current = stopped.get(threadId);
          if (!current || through > current.through)
            stopped.set(threadId, { through, fence: (current?.fence ?? 0) + 1 });
          yield* cancel(threadId, "subscriber_stopped", undefined, through);
        }
      }
      recoveredStops = true;
    }
    const voided =
      yield* sql<Wake>`SELECT * FROM t4_thread_task_wakes WHERE delivery_status='voided' AND error_reason IS NOT NULL`;
    invalidate(voided);
    yield* drainVoided(voided);
    for (const row of rows)
      yield* lock.withLock(
        row.subscriber_thread_id,
        Effect.gen(function* () {
          const latest = yield* getRound(sql, row.task_id);
          if (latest) track(latest, isActive(latest.state));
        }),
      );
    for (const row of rows) {
      const subscriber = yield* store.getThreadShell(row.subscriber_thread_id);
      if (!subscriber || subscriber.archivedAt || subscriber.deletedAt)
        yield* cancel(row.subscriber_thread_id, "subscriber_unavailable");
      else yield* reconcileTask(row.task_id).pipe(Effect.catch(observeError));
    }
    for (const [id, at] of withdrawn) if (at < cutoff) withdrawn.delete(id);
    yield* flushPendingWakes();
    for (const [id, stop] of stopped) if (stop.through < cutoff) stopped.delete(id);
  });

  const start = Effect.fn("ThreadTaskReactor.start")(function* () {
    yield* observer.listen({
      shouldCancelQueued: (run) =>
        withdrawn.has(run.userMessageId) ||
        (run.userMessageId.startsWith("message:t4-thread-task-wake:") &&
          DateTime.formatIso(run.requestedAt) <= (stopped.get(run.threadId)?.through ?? "")),
      onStop: (id, at) => {
        const previous = stopped.get(id);
        const through = DateTime.formatIso(at);
        stopped.set(id, {
          fence: (previous?.fence ?? 0) + 1,
          through: previous && previous.through > through ? previous.through : through,
        });
        return cancel(id, "subscriber_stopped", undefined, through).pipe(
          Effect.catch(observeError),
          Effect.forkIn(scope),
          Effect.asVoid,
        );
      },
    });
    // Pin the live cursor before hydration so even an event during stream acquisition is replayed.
    const sequence = yield* orch.getLatestEventSequence();
    yield* orch.streamDomainEvents.pipe(
      Stream.provideService(Orchestrator.DomainEventStartSequence, sequence),
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          const thread = event.threadId;
          if (event.type === "thread.archived" || event.type === "thread.deleted") {
            if (bySubscriber.has(thread) || wakeSubscribers.has(thread))
              yield* cancel(
                thread,
                event.type === "thread.deleted" ? "subscriber_deleted" : "subscriber_archived",
              );
          } else if (
            event.type !== "run.updated" &&
            event.type !== "provider-thread.updated" &&
            event.type !== "runtime-request.updated" &&
            event.type !== "run.output-submitted"
          )
            return;
          for (const id of Array.from(byTarget.get(thread) ?? [])) yield* reconcileTask(id);
        }).pipe(Effect.catch(observeError)),
      ),
      Effect.tapError(observeError),
      Effect.retry(Schedule.spaced("2 minutes")),
      Effect.forkIn(scope, { startImmediately: true }),
    );
    yield* sweep().pipe(Effect.catch(observeError));
    yield* Effect.sleep("2 minutes").pipe(
      Effect.andThen(sweep().pipe(Effect.catch(observeError))),
      Effect.forever,
      Effect.forkIn(scope),
    );
  });
  return { lock, track, setSending, reconcileTask, cancel, start, invalidate };
});

export class ThreadTaskReactor extends Context.Service<
  ThreadTaskReactor,
  Effect.Success<typeof make>
>()("t3/t4/threadTasks/ThreadTaskReactor") {}
export const layer = Layer.effect(ThreadTaskReactor, make);
