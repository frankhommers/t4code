import {
  CommandId,
  MessageId,
  type OrchestrationV2Notification,
  type T4CiFailedJob,
  type T4ExternalWatchError,
  type T4ExternalWatchId,
  type ThreadId,
} from "@t3tools/contracts";
import type {
  SourceControlWorkflowRunsApi,
  WorkflowRunSummary,
} from "@t3tools/source-control-core/server/driver";
import type { PullRequestProviderError } from "@t3tools/source-control-core/server/PullRequestProvider";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as CommandReceipts from "../../orchestration-v2/CommandReceiptStore.ts";
import { DispatchModeLimit } from "../../orchestration-v2/DispatchModeLimit.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { userFacingDispatchErrorMessage } from "../../orchestration-v2/UserFacingErrors.ts";
import * as BuiltInDrivers from "../../sourceControl/builtInDrivers.ts";
import * as ActiveWaitBus from "../activeWaits/ActiveWaitBus.ts";
import * as T4Sqlite from "../persistence/T4Sqlite.ts";
import {
  isUndrainedWake,
  settleWithdrawnWake,
  UNDRAINED_REASONS,
  WITHDRAW_WAKE,
  WITHDRAWABLE_WAKE,
} from "../wakes/WakeCancellation.ts";
import {
  AUTH_FAILURE_LIMIT,
  DAY_MS,
  decodeCursor,
  decodeNotification,
  decodeSpec,
  DISCOVERY_GRACE_MS,
  encodeCursor,
  encodeJson,
  encodeNotification,
  type ExternalWatchRow,
  type ExternalWatchWakeRow,
  type GitHubWorkflowWatchCursor,
  type GitHubWorkflowWatchSpec,
  MAX_WAKE_PAYLOAD_BYTES,
  MAX_WAKE_REMINT,
  MINUTE_MS,
  runTargetKey,
  storageError,
} from "./ExternalWatchStore.ts";

const TRANSIENT_FAILURE =
  /temporar(?:y|ily)|transient|timed? ?out|SQLITE_(?:BUSY|LOCKED)|ECONNRESET|EAGAIN|unavailable|connection (?:lost|reset)/i;

const POLL_BACKOFF_MS = [30_000, 45_000, 60_000, 90_000, 120_000] as const;
const DISCOVERY_BACKOFF_MS = [10_000, 15_000, 20_000] as const;
const TRANSIENT_BACKOFF_MS = [30_000, 60_000, 120_000, 300_000] as const;
const MAX_RATE_LIMIT_WAIT_MS = 10 * MINUTE_MS;
const RETENTION_INTERVAL_MS = 10 * MINUTE_MS;

const observeError = (error: unknown) =>
  Effect.logWarning("External watch reconciliation will retry.", { error });

const isAuthOrNotFoundReason = (reason: PullRequestProviderError["reason"]) =>
  reason === "unauthenticated" ||
  reason === "forbidden" ||
  reason === "not-found" ||
  reason === "missing-tool";

const nextDelayMs = (table: ReadonlyArray<number>, step: number) =>
  table[Math.min(Math.max(0, step), table.length - 1)]!;

function selectDiscoveryCandidate(
  runs: ReadonlyArray<WorkflowRunSummary>,
  spec: GitHubWorkflowWatchSpec,
  options?: { readonly watchCreatedAtMs?: number },
): { readonly match: WorkflowRunSummary | null; readonly candidateCount: number } {
  const expectedRepo = spec.repository.toLowerCase();
  const expectedSha = spec.headSha?.toLowerCase() ?? null;
  const excluded = new Set(spec.excludedRunIds ?? []);
  const anchorMs = spec.triggeredAfter
    ? DateTime.toEpochMillis(DateTime.makeUnsafe(spec.triggeredAfter))
    : -Infinity;
  const matches = runs
    .filter((run) => {
      if (excluded.has(run.id)) return false;
      if (run.headRepositoryFullName?.toLowerCase() !== expectedRepo) return false;
      if (expectedSha && run.headSha?.toLowerCase() !== expectedSha) return false;
      const createdMs = Date.parse(run.createdAt);
      if (Number.isFinite(anchorMs) && (!Number.isFinite(createdMs) || createdMs < anchorMs)) {
        return false;
      }
      // Without an exact headSha, never bind a discovery watch to a stale run that was already
      // completed before the watch was registered.
      if (
        !expectedSha &&
        run.status === "completed" &&
        options?.watchCreatedAtMs !== undefined &&
        (!Number.isFinite(createdMs) || createdMs < options.watchCreatedAtMs)
      ) {
        return false;
      }
      return true;
    })
    .toSorted((a, b) => {
      const diff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
      return diff !== 0 ? diff : b.id - a.id;
    });
  return { match: matches[0] ?? null, candidateCount: matches.length };
}

const buildWakePayload = Effect.fn("ExternalWatchReactor.buildWakePayload")(function* (input: {
  readonly watchId: T4ExternalWatchId;
  readonly spec: GitHubWorkflowWatchSpec;
  readonly cursor: GitHubWorkflowWatchCursor;
  readonly outcome: "completed" | "failed" | "waiting" | "expired" | "unreadable";
  readonly reason: string;
  readonly resumeHint: string | null;
  readonly failedJobs?: ReadonlyArray<T4CiFailedJob>;
}) {
  const runId = input.cursor.runId ?? input.spec.runId;
  const guidance =
    input.outcome === "waiting"
      ? "This workflow run is waiting for environment approval or manual action on GitHub. Inform the user if approval is needed."
      : input.outcome === "completed"
        ? "The CI workflow succeeded. Continue your workflow or report concisely to the user."
        : input.outcome === "failed"
          ? runId !== null
            ? `The CI workflow failed. Inspect logs with \`gh run view ${runId} --log-failed\` and coordinate fixes (for example via \`t4_thread_dispatch\`) if needed.`
            : "The CI workflow watch failed. Check GitHub Actions and report concisely to the user."
          : "The CI workflow watch ended without a final status. Check GitHub Actions directly and continue or inform the user.";
  const base = {
    watchId: input.watchId,
    watchKind: "github_workflow_run",
    host: input.spec.host,
    repository: input.spec.repository,
    runId,
    runAttempt: input.cursor.runAttempt ?? null,
    runUrl: input.cursor.runUrl ?? null,
    workflowName: input.cursor.workflowName ?? input.spec.workflow ?? null,
    headSha: input.cursor.headSha ?? input.spec.headSha ?? null,
    outcome: input.outcome,
    conclusion: input.cursor.lastConclusion ?? null,
    updatedAt: input.cursor.lastUpdatedAt ?? null,
    reason: input.reason,
    ...(input.resumeHint ? { resumeHint: input.resumeHint } : {}),
    guidance,
  };
  const jobs = input.failedJobs ?? [];
  if (jobs.length === 0) {
    return yield* encodeJson(base);
  }
  for (let count = jobs.length; count >= 0; count--) {
    const candidate =
      count === jobs.length
        ? { ...base, failedJobs: jobs }
        : count > 0
          ? { ...base, failedJobs: jobs.slice(0, count), failedJobsTruncated: true }
          : { ...base, failedJobsOmitted: true };
    const encoded = yield* encodeJson(candidate);
    if (Buffer.byteLength(encoded, "utf8") <= MAX_WAKE_PAYLOAD_BYTES || count === 0) {
      return encoded;
    }
  }
  return yield* encodeJson(base);
});

const make = Effect.gen(function* () {
  const db = yield* T4Sqlite.T4Sqlite;
  const orchestrationSql = yield* SqlClient.SqlClient;
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const receipts = yield* CommandReceipts.CommandReceiptStoreV2;
  const orch = yield* Orchestrator.OrchestratorV2;
  const observer = yield* Orchestrator.ThreadStopObserver;
  const drivers = yield* BuiltInDrivers.SourceControlDrivers;
  const scope = yield* Effect.scope;
  const bus = yield* ActiveWaitBus.ActiveWaitBus;

  const subscriberLock = yield* KeyedLock.make<ThreadId>();
  const pollSemaphore = yield* Semaphore.make(4);
  const pollingWatches = new Set<T4ExternalWatchId>();

  const bySubscriber = new Map<ThreadId, Set<T4ExternalWatchId>>();
  const wakeSubscribers = new Set<ThreadId>();
  const pendingWakeSubscribers = new Set<ThreadId>();
  const stopped = new Map<ThreadId, { fence: number; through: string }>();
  const withdrawn = new Map<MessageId, string>();
  const inFlight = new Map<string, { valid: boolean }>();

  // Opened by new work so an idle background loop returns to its 15s cadence at once.
  const workArrived = Latch.makeUnsafe(false);

  let hydrated = false;
  let recoveredStops = false;
  let lastPrunedAtMs = 0;

  const findWorkflowRunsApi = (host: string): SourceControlWorkflowRunsApi | null => {
    for (const entry of drivers) {
      const api = entry.instance.workflowRuns;
      if (api?.supportsHost(host)) return api;
    }
    return null;
  };

  const track = (subscriberThreadId: ThreadId, watchId: T4ExternalWatchId, active: boolean) => {
    const entries = bySubscriber.get(subscriberThreadId);
    if (active) {
      workArrived.openUnsafe();
      if (entries) entries.add(watchId);
      else bySubscriber.set(subscriberThreadId, new Set([watchId]));
    } else if (entries) {
      entries.delete(watchId);
      if (entries.size === 0) bySubscriber.delete(subscriberThreadId);
    }
  };

  const hasActiveWatch = (threadId: ThreadId) => (bySubscriber.get(threadId)?.size ?? 0) > 0;
  const getStopFence = (threadId: ThreadId) => stopped.get(threadId)?.fence ?? 0;

  const invalidate = (
    rows: readonly Pick<ExternalWatchWakeRow, "id" | "message_id" | "updated_at">[],
  ) => {
    for (const row of rows) {
      withdrawn.set(row.message_id, row.updated_at);
      const flight = inFlight.get(row.id);
      if (flight) flight.valid = false;
    }
  };

  const nextWake = Effect.fn("ExternalWatchReactor.nextWake")(function* (
    sql: SqlClient.SqlClient,
    watchId: T4ExternalWatchId,
    subscriberThreadId: ThreadId,
    kind: ExternalWatchWakeRow["kind"],
    payload: string,
    notification: string,
    at: string,
    attempt = 0,
  ) {
    const [seq] = yield* sql<{
      n: number;
    }>`SELECT coalesce(max(wake_seq),0)+1 AS n FROM t4_external_watch_wakes WHERE watch_id=${watchId}`;
    wakeSubscribers.add(subscriberThreadId);
    pendingWakeSubscribers.add(subscriberThreadId);
    workArrived.openUnsafe();
    const n = seq!.n;
    const id = `${watchId}:s${n}`;
    const commandId = CommandId.make(`server:t4-extwatch-wake:${id}`);
    const messageId = MessageId.make(`message:t4-extwatch-wake:${id}`);
    yield* sql`INSERT INTO t4_external_watch_wakes
      (id, watch_id, subscriber_thread_id, wake_seq, kind, command_id, message_id, payload_text, notification_json, attempt_count, delivery_status, created_at, updated_at)
      VALUES (${id}, ${watchId}, ${subscriberThreadId}, ${n}, ${kind}, ${commandId}, ${messageId}, ${payload}, ${notification}, ${attempt}, 'pending', ${at}, ${at})`;
  });

  const settleWake = Effect.fn("ExternalWatchReactor.settleWake")(function* (
    wake: ExternalWatchWakeRow,
  ) {
    const sql = yield* db.getClient;
    const settled = yield* settleWithdrawnWake(store, orch, wake);
    yield* sql`UPDATE t4_external_watch_wakes SET delivery_status=${settled.deliveryStatus}, error_reason=${settled.errorReason} WHERE id=${wake.id} AND delivery_status IN ('committed','voided') AND error_reason=${wake.error_reason}`;
  });

  const drainWithdrawn = Effect.fn("ExternalWatchReactor.drainWithdrawn")(function* (
    rows: readonly ExternalWatchWakeRow[],
  ) {
    yield* Effect.forEach(
      rows,
      (wake) =>
        Effect.suspend(() =>
          inFlight.has(wake.id) || !isUndrainedWake(wake) ? Effect.void : settleWake(wake),
        ).pipe(Effect.catch(observeError)),
      { discard: true },
    );
  });

  const cancel = Effect.fn("ExternalWatchReactor.cancel")(function* (
    thread: ThreadId,
    reason: string,
    watchId?: T4ExternalWatchId,
    through?: string,
  ) {
    const sql = yield* db.getClient;
    const now = DateTime.formatIso(yield* DateTime.now);
    const { rows, wakes } = yield* subscriberLock.withLock(
      thread,
      sql
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<ExternalWatchRow>`
              SELECT * FROM t4_external_watches
              WHERE subscriber_thread_id=${thread}
                AND state='active'
                AND (${watchId ?? null} IS NULL OR id=${watchId ?? null})
                AND (${through ?? null} IS NULL OR created_at<=${through ?? null})`;
            yield* sql`
              UPDATE t4_external_watches
              SET state='cancelled', terminal_reason=${reason}, updated_at=${now}
              WHERE subscriber_thread_id=${thread}
                AND state='active'
                AND (${watchId ?? null} IS NULL OR id=${watchId ?? null})
                AND (${through ?? null} IS NULL OR created_at<=${through ?? null})`;
            const wakes = yield* sql<ExternalWatchWakeRow>`
              UPDATE t4_external_watch_wakes
              SET ${sql.literal(WITHDRAW_WAKE)},
                  updated_at=${now}
              WHERE subscriber_thread_id=${thread}
                AND ${sql.literal(WITHDRAWABLE_WAKE)}
                AND watch_id IN (
                  SELECT id FROM t4_external_watches
                  WHERE subscriber_thread_id=${thread}
                    AND (${watchId ?? null} IS NULL OR id=${watchId ?? null})
                    AND (${through ?? null} IS NULL OR created_at<=${through ?? null})
                )
              RETURNING *`;
            return { rows, wakes };
          }),
        )
        .pipe(
          Effect.tap(({ rows, wakes }) =>
            Effect.sync(() => {
              for (const row of rows) track(row.subscriber_thread_id, row.id, false);
              invalidate(wakes);
            }),
          ),
        ),
    );
    if (rows.length > 0) yield* bus.notify(thread);
    yield* drainWithdrawn(wakes);
    return rows.length;
  });

  const deliver = Effect.fn("ExternalWatchReactor.deliver")(function* (wake: ExternalWatchWakeRow) {
    if (inFlight.has(wake.id)) return;
    const flight = { valid: true };
    inFlight.set(wake.id, flight);
    yield* Effect.gen(function* () {
      const sql = yield* db.getClient;
      const [live] = yield* sql<{
        created_at: string;
      }>`SELECT ew.created_at FROM t4_external_watch_wakes w JOIN t4_external_watches ew ON ew.id=w.watch_id WHERE w.id=${wake.id} AND w.delivery_status='pending'`;
      if (!live) return;
      const fence = () => stopped.get(wake.subscriber_thread_id);
      const before = fence()?.fence;
      const stoppedWatch = () => live.created_at <= (fence()?.through ?? "");
      if (stoppedWatch()) {
        yield* cancel(wake.subscriber_thread_id, "subscriber_stopped", undefined, fence()?.through);
        return;
      }
      const shell = yield* store.getThreadShell(wake.subscriber_thread_id);
      const now = DateTime.formatIso(yield* DateTime.now);
      const reject = (reason: string) =>
        sql`UPDATE t4_external_watch_wakes SET delivery_status='rejected', error_reason=${reason}, updated_at=${now} WHERE id=${wake.id} AND delivery_status='pending'`;
      if (!shell || shell.archivedAt !== null || shell.deletedAt !== null) {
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
            (id) => id !== wake.message_id || (flight.valid && !stoppedWatch()),
          ),
          Effect.result,
        );
      if (result._tag === "Failure") {
        const failure = result.failure;
        if (!flight.valid || stoppedWatch()) {
          yield* sql`UPDATE t4_external_watch_wakes SET delivery_status='voided', error_reason=NULL, updated_at=${now} WHERE id=${wake.id} AND delivery_status='pending'`;
          return;
        }
        if (failure._tag === "OrchestratorCommandPreviouslyRejectedError") {
          yield* subscriberLock.withLock(
            wake.subscriber_thread_id,
            sql.withTransaction(
              Effect.gen(function* () {
                const changed = yield* sql<{
                  id: string;
                }>`UPDATE t4_external_watch_wakes SET delivery_status='rejected', error_reason='receipt_rejected', updated_at=${now}
                  WHERE id=${wake.id} AND delivery_status='pending' RETURNING id`;
                const transientReceipt =
                  TRANSIENT_FAILURE.test(failure.detail) ||
                  wake.error_reason === `transient:${failure.detail}`;
                if (
                  !changed.length ||
                  wake.attempt_count >= MAX_WAKE_REMINT ||
                  !transientReceipt ||
                  stoppedWatch()
                ) {
                  return;
                }
                yield* nextWake(
                  sql,
                  wake.watch_id,
                  wake.subscriber_thread_id,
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
          if (/archived|deleted|not found|withdrawn/i.test(detail)) {
            yield* reject("subscriber_unavailable");
          } else if (TRANSIENT_FAILURE.test(detail)) {
            const receipt = yield* receipts.getByCommandId(wake.command_id);
            if (
              Option.exists(receipt, (r) => r.status === "rejected" && r.error === failure.message)
            ) {
              yield* sql`UPDATE t4_external_watch_wakes SET error_reason=${`transient:${failure.message}`}, updated_at=${now} WHERE id=${wake.id} AND delivery_status='pending'`;
            }
          }
        }
        return;
      }
      const committed = yield* subscriberLock.withLock(
        wake.subscriber_thread_id,
        sql<{
          id: string;
        }>`UPDATE t4_external_watch_wakes SET delivery_status='committed', error_reason=NULL, updated_at=${now} WHERE id=${wake.id} AND delivery_status='pending' RETURNING id`,
      );
      if (!flight.valid || !committed.length || (before !== fence()?.fence && stoppedWatch())) {
        invalidate([{ id: wake.id, message_id: wake.message_id, updated_at: now }]);
        yield* sql`UPDATE t4_external_watch_wakes SET delivery_status='committed', error_reason='interrupt_raced', updated_at=${now} WHERE id=${wake.id}`;
        yield* settleWake({
          ...wake,
          delivery_status: "committed",
          error_reason: "interrupt_raced",
        });
      }
    }).pipe(Effect.ensuring(Effect.sync(() => inFlight.delete(wake.id))));
  });

  const flushPendingWakes = Effect.fn("ExternalWatchReactor.flushPendingWakes")(function* (
    watchId?: T4ExternalWatchId,
  ) {
    const sql = yield* db.getClient;
    const rows = yield* sql<ExternalWatchWakeRow>`
      SELECT * FROM t4_external_watch_wakes
      WHERE delivery_status='pending'
        AND (${watchId ?? null} IS NULL OR watch_id=${watchId ?? null})
      ORDER BY created_at, wake_seq`;
    yield* Effect.forEach(rows, (row) => deliver(row).pipe(Effect.catch(observeError)), {
      discard: true,
    });
    if (watchId === undefined) {
      const remaining = yield* sql<{
        subscriber_thread_id: ThreadId;
      }>`SELECT DISTINCT subscriber_thread_id FROM t4_external_watch_wakes WHERE delivery_status='pending'`;
      pendingWakeSubscribers.clear();
      for (const owner of remaining) pendingWakeSubscribers.add(owner.subscriber_thread_id);
    }
  });

  const commitTerminal = Effect.fn("ExternalWatchReactor.commitTerminal")(function* (input: {
    readonly row: ExternalWatchRow;
    readonly spec: GitHubWorkflowWatchSpec;
    readonly cursor: GitHubWorkflowWatchCursor;
    readonly state: "completed" | "failed" | "expired" | "unreadable";
    readonly reason: string;
    readonly at: string;
    readonly failedJobs?: ReadonlyArray<T4CiFailedJob>;
  }) {
    const sql = yield* db.getClient;
    const payload = yield* buildWakePayload({
      watchId: input.row.id,
      spec: input.spec,
      cursor: input.cursor,
      outcome: input.state,
      reason: input.reason,
      resumeHint: input.row.resume_hint,
      ...(input.failedJobs ? { failedJobs: input.failedJobs } : {}),
    });
    const notification: OrchestrationV2Notification = {
      source: { kind: "system" },
      outcome: input.state === "completed" ? "completed" : "failed",
      summary: `CI watch ${input.spec.repository} (${input.cursor.workflowName ?? input.spec.workflow ?? input.cursor.runId ?? input.row.id}): ${input.state}.`,
    };
    const notificationJson = yield* encodeNotification(notification);
    const cursorJson = yield* encodeCursor(input.cursor);
    let committed = false;
    const withdrawnWakes = yield* subscriberLock.withLock(
      input.row.subscriber_thread_id,
      sql
        .withTransaction(
          Effect.gen(function* () {
            const updated = yield* sql<{ id: T4ExternalWatchId }>`
              UPDATE t4_external_watches
              SET state=${input.state}, terminal_reason=${input.reason}, cursor_json=${cursorJson}, updated_at=${input.at}
              WHERE id=${input.row.id} AND state='active'
              RETURNING id`;
            if (updated.length === 0) return [];
            committed = true;
            const stale = yield* sql<ExternalWatchWakeRow>`
              UPDATE t4_external_watch_wakes
              SET ${sql.literal(WITHDRAW_WAKE)},
                  updated_at=${input.at}
              WHERE watch_id=${input.row.id} AND kind='waiting' AND ${sql.literal(WITHDRAWABLE_WAKE)}
              RETURNING *`;
            yield* nextWake(
              sql,
              input.row.id,
              input.row.subscriber_thread_id,
              "terminal",
              payload,
              notificationJson,
              input.at,
            );
            return stale;
          }),
        )
        .pipe(
          Effect.tap((stale) =>
            Effect.sync(() => {
              track(input.row.subscriber_thread_id, input.row.id, false);
              invalidate(stale);
            }),
          ),
        ),
    );
    if (committed) yield* bus.notify(input.row.subscriber_thread_id);
    yield* drainWithdrawn(withdrawnWakes);
  });

  const handleRunSnapshot = Effect.fn("ExternalWatchReactor.handleRunSnapshot")(function* (input: {
    readonly row: ExternalWatchRow;
    readonly spec: GitHubWorkflowWatchSpec;
    readonly cursor: GitHubWorkflowWatchCursor;
    readonly run: WorkflowRunSummary;
    readonly etag: string | undefined;
    readonly api: SourceControlWorkflowRunsApi;
    readonly nowMs: number;
    readonly at: string;
    readonly isFinalExpiryRead: boolean;
  }) {
    const sql = yield* db.getClient;
    const pollCount = (input.cursor.pollCount ?? 0) + 1;
    const nextCursor: GitHubWorkflowWatchCursor = {
      ...input.cursor,
      ...(input.etag ? { etag: input.etag } : {}),
      runId: input.run.id,
      runAttempt: input.run.runAttempt,
      runUrl: input.run.htmlUrl,
      workflowName: input.run.name ?? input.spec.workflow ?? null,
      headSha: input.run.headSha ?? input.spec.headSha ?? null,
      lastStatus: input.run.status,
      lastConclusion: input.run.conclusion,
      lastUpdatedAt: input.run.updatedAt,
      consecutiveAuthErrors: 0,
      consecutiveTransientErrors: 0,
      pollCount,
    };
    const projectedChanged =
      (input.cursor.runId ?? null) !== nextCursor.runId ||
      (input.cursor.runUrl ?? null) !== nextCursor.runUrl ||
      (input.cursor.workflowName ?? null) !== nextCursor.workflowName ||
      (input.cursor.lastStatus ?? null) !== nextCursor.lastStatus;
    if (input.run.status === "completed") {
      const succeeded = input.run.conclusion === "success";
      const failedJobs = succeeded
        ? []
        : yield* input.api
            .readFailedJobs({
              host: input.spec.host,
              repository: input.spec.repository,
              runId: input.run.id,
              allowReserve: false,
            })
            .pipe(Effect.orElseSucceed(() => []));
      yield* commitTerminal({
        row: input.row,
        spec: input.spec,
        cursor: nextCursor,
        state: succeeded ? "completed" : "failed",
        reason: input.run.conclusion ?? "completed",
        at: input.at,
        failedJobs,
      });
      return;
    }
    if (input.isFinalExpiryRead) {
      yield* commitTerminal({
        row: input.row,
        spec: input.spec,
        cursor: nextCursor,
        state: "expired",
        reason: "ttl_expired",
        at: input.at,
      });
      return;
    }
    const nextPollAt = DateTime.formatIso(
      DateTime.makeUnsafe(input.nowMs + nextDelayMs(POLL_BACKOFF_MS, pollCount - 1)),
    );
    if (input.run.status === "waiting") {
      const waitingKey = `${input.run.id}:${input.run.runAttempt}`;
      const shouldNotifyWaiting = input.cursor.notifiedWaitingKey !== waitingKey;
      const waitingCursor: GitHubWorkflowWatchCursor = {
        ...nextCursor,
        notifiedWaitingKey: waitingKey,
      };
      const payload = shouldNotifyWaiting
        ? yield* buildWakePayload({
            watchId: input.row.id,
            spec: input.spec,
            cursor: waitingCursor,
            outcome: "waiting",
            reason: "approval_waiting",
            resumeHint: input.row.resume_hint,
          })
        : null;
      const notificationJson = shouldNotifyWaiting
        ? yield* encodeNotification({
            source: { kind: "system" },
            outcome: "updated",
            summary: `CI watch ${input.spec.repository} is waiting for approval.`,
          })
        : null;
      const cursorJson = yield* encodeCursor(waitingCursor);
      yield* subscriberLock.withLock(
        input.row.subscriber_thread_id,
        sql.withTransaction(
          Effect.gen(function* () {
            const updated = yield* sql<{ id: T4ExternalWatchId }>`
              UPDATE t4_external_watches
              SET cursor_json=${cursorJson}, next_poll_at=${nextPollAt}, updated_at=${input.at}
              WHERE id=${input.row.id} AND state='active'
              RETURNING id`;
            if (updated.length > 0 && payload && notificationJson) {
              yield* nextWake(
                sql,
                input.row.id,
                input.row.subscriber_thread_id,
                "waiting",
                payload,
                notificationJson,
                input.at,
              );
            }
          }),
        ),
      );
      if (projectedChanged) yield* bus.notify(input.row.subscriber_thread_id);
      return;
    }
    const cursorJson = yield* encodeCursor(nextCursor);
    const withdrawnWakes = yield* subscriberLock.withLock(
      input.row.subscriber_thread_id,
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`
              UPDATE t4_external_watches
              SET cursor_json=${cursorJson}, next_poll_at=${nextPollAt}, updated_at=${input.at}
              WHERE id=${input.row.id} AND state='active'`;
            if (!input.cursor.notifiedWaitingKey) return [];
            return yield* sql<ExternalWatchWakeRow>`
              UPDATE t4_external_watch_wakes
              SET ${sql.literal(WITHDRAW_WAKE)},
                  updated_at=${input.at}
              WHERE watch_id=${input.row.id} AND kind='waiting' AND ${sql.literal(WITHDRAWABLE_WAKE)}
              RETURNING *`;
          }),
        )
        .pipe(Effect.tap((stale) => Effect.sync(() => invalidate(stale)))),
    );
    if (projectedChanged) yield* bus.notify(input.row.subscriber_thread_id);
    yield* drainWithdrawn(withdrawnWakes);
  });

  const handlePollError = Effect.fn("ExternalWatchReactor.handlePollError")(function* (input: {
    readonly row: ExternalWatchRow;
    readonly spec: GitHubWorkflowWatchSpec;
    readonly cursor: GitHubWorkflowWatchCursor;
    readonly error: PullRequestProviderError;
    readonly nowMs: number;
    readonly at: string;
    readonly isFinalExpiryRead: boolean;
  }) {
    if (input.isFinalExpiryRead) {
      yield* commitTerminal({
        row: input.row,
        spec: input.spec,
        cursor: input.cursor,
        state: "expired",
        reason: "ttl_expired",
        at: input.at,
      });
      return;
    }
    const sql = yield* db.getClient;
    if (input.error.reason === "rate-limited") {
      // Quota reserve pauses and rate limits are uncounted; reschedule past retryAt.
      const waitUntil = Math.min(
        input.nowMs + MAX_RATE_LIMIT_WAIT_MS,
        Math.max(input.error.retryAt ?? 0, input.nowMs + MINUTE_MS),
      );
      const nextPollAt = DateTime.formatIso(DateTime.makeUnsafe(waitUntil));
      yield* subscriberLock.withLock(
        input.row.subscriber_thread_id,
        sql`UPDATE t4_external_watches SET next_poll_at=${nextPollAt}, updated_at=${input.at} WHERE id=${input.row.id} AND state='active'`,
      );
      return;
    }
    if (isAuthOrNotFoundReason(input.error.reason)) {
      const nextAuthErrors = (input.cursor.consecutiveAuthErrors ?? 0) + 1;
      const nextCursor: GitHubWorkflowWatchCursor = {
        ...input.cursor,
        consecutiveAuthErrors: nextAuthErrors,
      };
      if (nextAuthErrors >= AUTH_FAILURE_LIMIT) {
        yield* commitTerminal({
          row: input.row,
          spec: input.spec,
          cursor: nextCursor,
          state: "unreadable",
          reason: input.error.reason,
          at: input.at,
        });
        return;
      }
      const nextPollAt = DateTime.formatIso(
        DateTime.makeUnsafe(input.nowMs + nextDelayMs(TRANSIENT_BACKOFF_MS, nextAuthErrors - 1)),
      );
      const cursorJson = yield* encodeCursor(nextCursor);
      yield* subscriberLock.withLock(
        input.row.subscriber_thread_id,
        sql`UPDATE t4_external_watches SET cursor_json=${cursorJson}, next_poll_at=${nextPollAt}, updated_at=${input.at} WHERE id=${input.row.id} AND state='active'`,
      );
      return;
    }
    // Transport / 5xx failures are uncounted and bounded naturally by watch TTL.
    const nextTransient = (input.cursor.consecutiveTransientErrors ?? 0) + 1;
    const nextCursor: GitHubWorkflowWatchCursor = {
      ...input.cursor,
      consecutiveTransientErrors: nextTransient,
    };
    const nextPollAt = DateTime.formatIso(
      DateTime.makeUnsafe(input.nowMs + nextDelayMs(TRANSIENT_BACKOFF_MS, nextTransient - 1)),
    );
    const cursorJson = yield* encodeCursor(nextCursor);
    yield* subscriberLock.withLock(
      input.row.subscriber_thread_id,
      sql`UPDATE t4_external_watches SET cursor_json=${cursorJson}, next_poll_at=${nextPollAt}, updated_at=${input.at} WHERE id=${input.row.id} AND state='active'`,
    );
  });

  const pollOne = Effect.fn("ExternalWatchReactor.pollOne")(function* (watchId: T4ExternalWatchId) {
    const sql = yield* db.getClient;
    const [row] = yield* sql<ExternalWatchRow>`
      SELECT * FROM t4_external_watches WHERE id=${watchId} AND state='active'`;
    if (!row) return;
    const subscriber = yield* store.getThreadShell(row.subscriber_thread_id);
    if (!subscriber || subscriber.archivedAt !== null || subscriber.deletedAt !== null) {
      yield* cancel(row.subscriber_thread_id, "subscriber_unavailable", row.id);
      return;
    }
    const spec = yield* decodeSpec(row.spec_json);
    const cursor = yield* decodeCursor(row.cursor_json);
    const nowMs = yield* Clock.currentTimeMillis;
    const at = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
    const expired = row.expires_at <= at;
    const api = findWorkflowRunsApi(spec.host);
    if (!api) {
      yield* commitTerminal({
        row,
        spec,
        cursor,
        state: "unreadable",
        reason: "unsupported_host",
        at,
      });
      return;
    }
    const boundRunId = cursor.runId ?? spec.runId;
    if (boundRunId === null) {
      if (expired) {
        yield* commitTerminal({
          row,
          spec,
          cursor,
          state: "expired",
          reason: "ttl_expired",
          at,
        });
        return;
      }
      const createdMs = DateTime.toEpochMillis(DateTime.makeUnsafe(row.created_at));
      const workflow = spec.workflow;
      if (!workflow) {
        yield* commitTerminal({
          row,
          spec,
          cursor,
          state: "failed",
          reason: "missing_workflow",
          at,
        });
        return;
      }
      const listed = yield* pollSemaphore.withPermit(
        api
          .listRuns({
            host: spec.host,
            repository: spec.repository,
            workflow,
            ...(spec.branch ? { branch: spec.branch } : {}),
            ...(spec.headSha ? { headSha: spec.headSha } : {}),
            perPage: 10,
            allowReserve: false,
          })
          .pipe(Effect.result),
      );
      if (listed._tag === "Failure") {
        yield* handlePollError({
          row,
          spec,
          cursor,
          error: listed.failure,
          nowMs,
          at,
          isFinalExpiryRead: false,
        });
        return;
      }
      const { match } = selectDiscoveryCandidate(listed.success, spec, {
        watchCreatedAtMs: createdMs,
      });
      if (!match) {
        if (nowMs - createdMs >= DISCOVERY_GRACE_MS) {
          yield* commitTerminal({
            row,
            spec,
            cursor,
            state: "failed",
            reason: "run_not_found",
            at,
          });
          return;
        }
        const pollCount = (cursor.pollCount ?? 0) + 1;
        const nextPollAt = DateTime.formatIso(
          DateTime.makeUnsafe(nowMs + nextDelayMs(DISCOVERY_BACKOFF_MS, pollCount - 1)),
        );
        const cursorJson = yield* encodeCursor({
          ...cursor,
          pollCount,
          consecutiveAuthErrors: 0,
          consecutiveTransientErrors: 0,
        });
        yield* subscriberLock.withLock(
          row.subscriber_thread_id,
          sql`UPDATE t4_external_watches SET cursor_json=${cursorJson}, next_poll_at=${nextPollAt}, updated_at=${at} WHERE id=${row.id} AND state='active'`,
        );
        return;
      }
      // Bind discovered runId; supersede cleanly if this subscriber already watches the same run.
      const boundKey = runTargetKey(spec.host, spec.repository, match.id);
      const boundResult = yield* subscriberLock.withLock(
        row.subscriber_thread_id,
        sql
          .withTransaction(
            Effect.gen(function* () {
              const [duplicate] = yield* sql<{ id: T4ExternalWatchId }>`
                SELECT id FROM t4_external_watches
                WHERE subscriber_thread_id=${row.subscriber_thread_id}
                  AND watch_kind=${row.watch_kind}
                  AND target_key=${boundKey}
                  AND state='active'
                  AND id != ${row.id}`;
              if (duplicate) {
                yield* sql`
                  UPDATE t4_external_watches
                  SET state='cancelled', terminal_reason='superseded_by_existing_watch', updated_at=${at}
                  WHERE id=${row.id} AND state='active'`;
                return "superseded" as const;
              }
              const updated = yield* sql<{ id: T4ExternalWatchId }>`
                UPDATE t4_external_watches
                SET target_key=${boundKey}, updated_at=${at}
                WHERE id=${row.id} AND state='active'
                RETURNING id`;
              return updated.length > 0 ? ("bound" as const) : ("inactive" as const);
            }),
          )
          .pipe(
            Effect.tap((outcome) =>
              Effect.sync(() => {
                if (outcome === "superseded") track(row.subscriber_thread_id, row.id, false);
              }),
            ),
          ),
      );
      if (boundResult === "superseded") yield* bus.notify(row.subscriber_thread_id);
      if (boundResult !== "bound") return;
      yield* handleRunSnapshot({
        row: { ...row, target_key: boundKey },
        spec,
        cursor,
        run: match,
        etag: undefined,
        api,
        nowMs,
        at,
        isFinalExpiryRead: false,
      });
      return;
    }

    const read = yield* pollSemaphore.withPermit(
      api
        .readRun({
          host: spec.host,
          repository: spec.repository,
          runId: boundRunId,
          ...(cursor.etag && !expired ? { ifNoneMatch: cursor.etag } : {}),
          allowReserve: false,
        })
        .pipe(Effect.result),
    );
    if (read._tag === "Failure") {
      yield* handlePollError({
        row,
        spec,
        cursor,
        error: read.failure,
        nowMs,
        at,
        isFinalExpiryRead: expired,
      });
      return;
    }
    if (read.success.kind === "not_modified") {
      if (expired) {
        yield* commitTerminal({
          row,
          spec,
          cursor,
          state: "expired",
          reason: "ttl_expired",
          at,
        });
        return;
      }
      const pollCount = (cursor.pollCount ?? 0) + 1;
      const nextPollAt = DateTime.formatIso(
        DateTime.makeUnsafe(nowMs + nextDelayMs(POLL_BACKOFF_MS, pollCount - 1)),
      );
      const cursorJson = yield* encodeCursor({
        ...cursor,
        ...(read.success.etag ? { etag: read.success.etag } : {}),
        pollCount,
        consecutiveAuthErrors: 0,
        consecutiveTransientErrors: 0,
      });
      yield* subscriberLock.withLock(
        row.subscriber_thread_id,
        sql`UPDATE t4_external_watches SET cursor_json=${cursorJson}, next_poll_at=${nextPollAt}, updated_at=${at} WHERE id=${row.id} AND state='active'`,
      );
      return;
    }
    yield* handleRunSnapshot({
      row,
      spec,
      cursor,
      run: read.success.run,
      etag: read.success.etag,
      api,
      nowMs,
      at,
      isFinalExpiryRead: expired,
    });
  });

  const runSingleFlightPoll = Effect.fn("ExternalWatchReactor.runSingleFlightPoll")(function* (
    id: T4ExternalWatchId,
  ) {
    if (pollingWatches.has(id)) return;
    pollingWatches.add(id);
    yield* pollOne(id).pipe(Effect.ensuring(Effect.sync(() => pollingWatches.delete(id))));
  });

  const reconcileWatch: (id: T4ExternalWatchId) => Effect.Effect<void, T4ExternalWatchError> =
    Effect.fn("ExternalWatchReactor.reconcileWatch")(function* (id: T4ExternalWatchId) {
      yield* runSingleFlightPoll(id);
      yield* flushPendingWakes(id);
    }, Effect.mapError(storageError));

  const hydrateAndRecover = Effect.fn("ExternalWatchReactor.hydrateAndRecover")(function* (
    forceHydrate: boolean,
  ) {
    const sql = yield* db.getClient;
    const nowMs = yield* Clock.currentTimeMillis;
    const cutoff = DateTime.formatIso(DateTime.makeUnsafe(nowMs - 7 * DAY_MS));
    const retentionDue = nowMs - lastPrunedAtMs >= RETENTION_INTERVAL_MS;
    const needsHydrate = forceHydrate || !hydrated || !recoveredStops || retentionDue;
    if (!needsHydrate) return;

    if (forceHydrate || retentionDue) {
      yield* sql`DELETE FROM t4_external_watches WHERE state != 'active' AND updated_at < ${cutoff}`;
      for (const [id, at] of withdrawn) if (at < cutoff) withdrawn.delete(id);
      for (const [id, stop] of stopped) if (stop.through < cutoff) stopped.delete(id);
      lastPrunedAtMs = nowMs;
    }

    const owners = yield* sql<{
      subscriber_thread_id: ThreadId;
      delivery_status: string;
    }>`SELECT DISTINCT subscriber_thread_id, delivery_status FROM t4_external_watch_wakes WHERE ${sql.literal(WITHDRAWABLE_WAKE)}`;
    wakeSubscribers.clear();
    pendingWakeSubscribers.clear();
    for (const owner of owners) {
      wakeSubscribers.add(owner.subscriber_thread_id);
      if (owner.delivery_status === "pending") {
        pendingWakeSubscribers.add(owner.subscriber_thread_id);
      }
    }
    const activeRows = yield* sql<ExternalWatchRow>`
      SELECT * FROM t4_external_watches WHERE state='active'`;
    bySubscriber.clear();
    for (const row of activeRows) track(row.subscriber_thread_id, row.id, true);

    if (!recoveredStops) {
      const ids = Array.from(
        new Set([...wakeSubscribers, ...activeRows.map((r) => r.subscriber_thread_id)]),
      );
      if (ids.length > 0) {
        const durable = yield* orchestrationSql<{ threadId: ThreadId; through: string }>`
          SELECT aggregate_id AS threadId, max(accepted_at) AS through FROM orchestration_command_receipts r
          WHERE aggregate_kind='thread'
            AND aggregate_id IN (SELECT value FROM json_each(${yield* encodeJson(ids)}))
            AND status='accepted' AND accepted_at >= ${cutoff}
            AND (command_type='thread.stop' OR (command_type='run.interrupt' AND EXISTS (
              SELECT 1 FROM orchestration_v2_effect_outbox e
              WHERE e.effect_id='effect:' || r.command_id || ':delegated-tasks.stop')))
          GROUP BY aggregate_id`;
        for (const { threadId, through } of durable) {
          const current = stopped.get(threadId);
          if (!current || through > current.through) {
            stopped.set(threadId, { through, fence: (current?.fence ?? 0) + 1 });
          }
          yield* cancel(threadId, "subscriber_stopped", undefined, through);
        }
      }
      recoveredStops = true;
    }

    const undrained = yield* sql<ExternalWatchWakeRow>`
      SELECT * FROM t4_external_watch_wakes WHERE error_reason IN ${sql.in(UNDRAINED_REASONS)}`;
    invalidate(undrained);
    yield* drainWithdrawn(undrained);
    hydrated = true;
  });

  const pollDueAndFlush = Effect.fn("ExternalWatchReactor.pollDueAndFlush")(function* (
    forcePoll = false,
  ) {
    if (!forcePoll && bySubscriber.size === 0 && pendingWakeSubscribers.size === 0) return;
    const sql = yield* db.getClient;
    const nowMs = yield* Clock.currentTimeMillis;
    const now = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
    const due = yield* sql<{ id: T4ExternalWatchId }>`
      SELECT id FROM t4_external_watches
      WHERE state='active' AND (next_poll_at <= ${now} OR expires_at <= ${now})
      ORDER BY next_poll_at LIMIT 20`;
    yield* Effect.forEach(
      due,
      ({ id }) => runSingleFlightPoll(id).pipe(Effect.catchCause(observeError)),
      { concurrency: 4, discard: true },
    );
    yield* flushPendingWakes();
  });

  const sweep = Effect.fn("ExternalWatchReactor.sweep")(function* (forceHydrate = false) {
    yield* hydrateAndRecover(forceHydrate);
    yield* pollDueAndFlush(forceHydrate);
  });

  // Reads the database because a registration racing a hydrate can miss the in-memory sets.
  // Untraced so an idle server records no spans.
  const hasUntrackedWork = Effect.gen(function* () {
    const sql = yield* db.getClient;
    const rows = yield* sql`SELECT 1 WHERE
      EXISTS (SELECT 1 FROM t4_external_watches WHERE state='active')
      OR EXISTS (SELECT 1 FROM t4_external_watch_wakes WHERE delivery_status='pending')
      OR EXISTS (SELECT 1 FROM t4_external_watch_wakes WHERE error_reason IN ${sql.in(UNDRAINED_REASONS)})`;
    return rows.length > 0;
  }).pipe(Effect.withTracerEnabled(false));

  const backgroundStep = Effect.gen(function* () {
    // Closed before the check, so work arriving after it reopens the latch.
    workArrived.closeUnsafe();
    const nowMs = yield* Clock.currentTimeMillis;
    const busy =
      bySubscriber.size > 0 ||
      pendingWakeSubscribers.size > 0 ||
      !hydrated ||
      !recoveredStops ||
      nowMs - lastPrunedAtMs >= DAY_MS;
    if (busy) {
      yield* Effect.sleep("15 seconds");
      yield* sweep(false);
      return;
    }
    const woken = yield* workArrived.await.pipe(Effect.timeoutOption("2 minutes"));
    if (Option.isNone(woken) && (yield* hasUntrackedWork)) yield* sweep(true);
  }).pipe(Effect.catchCause(observeError));

  const start = Effect.fn("ExternalWatchReactor.start")(function* () {
    yield* observer.listen({
      shouldCancelQueued: (run) =>
        withdrawn.has(run.userMessageId) ||
        (run.userMessageId.startsWith("message:t4-extwatch-wake:") &&
          DateTime.formatIso(run.requestedAt) <= (stopped.get(run.threadId)?.through ?? "")),
      onStop: (id, at) => {
        const previous = stopped.get(id);
        const through = DateTime.formatIso(at);
        stopped.set(id, {
          fence: (previous?.fence ?? 0) + 1,
          through: previous && previous.through > through ? previous.through : through,
        });
        return cancel(id, "subscriber_stopped", undefined, through).pipe(
          Effect.catchCause(observeError),
          Effect.forkIn(scope),
          Effect.asVoid,
        );
      },
    });
    const sequence = yield* orch.getLatestEventSequence();
    yield* orch.streamDomainEvents.pipe(
      Stream.provideService(Orchestrator.DomainEventStartSequence, sequence),
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          if (event.type !== "thread.archived" && event.type !== "thread.deleted") return;
          const thread = event.threadId;
          if (!bySubscriber.has(thread) && !wakeSubscribers.has(thread)) return;
          yield* cancel(
            thread,
            event.type === "thread.deleted" ? "subscriber_deleted" : "subscriber_archived",
          );
        }).pipe(Effect.catchCause(observeError)),
      ),
      Effect.tapError(observeError),
      Effect.retry(Schedule.spaced("2 minutes")),
      Effect.forkIn(scope, { startImmediately: true }),
    );
    // Keep startup DB-only so server readiness never blocks on GitHub HTTP; fork polling immediately.
    yield* hydrateAndRecover(true).pipe(Effect.catchCause(observeError));
    yield* pollDueAndFlush(false).pipe(
      Effect.catchCause(observeError),
      Effect.andThen(Effect.forever(backgroundStep)),
      Effect.forkIn(scope),
    );
  });

  return {
    lock: subscriberLock,
    track,
    hasActiveWatch,
    getStopFence,
    findWorkflowRunsApi,
    reconcileWatch,
    cancel,
    sweep,
    start,
    invalidate,
    selectDiscoveryCandidate,
  };
});

export class ExternalWatchReactor extends Context.Service<
  ExternalWatchReactor,
  Effect.Success<typeof make>
>()("t3/t4/externalWatches/ExternalWatchReactor") {}

export const layer = Layer.effect(ExternalWatchReactor, make);
