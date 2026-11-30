import {
  type MessageId,
  type OrchestrationV2ThreadShell,
  type T4CiUnwatchInput,
  type T4CiWatchInput,
  type T4CiWatchListInput,
  type T4CiWatchListResult,
  type T4CiWatchResult,
  T4ExternalWatchError,
  T4ExternalWatchId,
  type ThreadId,
} from "@t3tools/contracts";
import type { PullRequestProviderError } from "@t3tools/source-control-core/server/PullRequestProvider";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Schema from "effect/Schema";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as PullRequestService from "../../pullRequest/PullRequestService.ts";
import { ownPullRequestRepositories } from "../../pullRequest/pullRequestSyncKey.ts";
import * as ActiveWaitBus from "../activeWaits/ActiveWaitBus.ts";
import * as T4Sqlite from "../persistence/T4Sqlite.ts";
import { localPeer } from "../threadTasks/ThreadTaskService.ts";
import * as ExternalWatchReactor from "./ExternalWatchReactor.ts";
import {
  DAY_MS,
  decodeCursor,
  decodeSpec,
  DEFAULT_DISCOVERY_LOOKBACK_MS,
  DEFAULT_TIMEOUT_MINUTES,
  discoveryTargetKey,
  encodeCursor,
  encodeJson,
  encodeSpec,
  type ExternalWatchRow,
  type GitHubWorkflowWatchCursor,
  type GitHubWorkflowWatchSpec,
  invalidWatch,
  MAX_ACTIVE_WATCHES,
  MAX_WATCHES_PER_LOOP,
  MINUTE_MS,
  parseWorkflowRunUrl,
  runTargetKey,
  SHA_PATTERN,
  storageError,
  validateRepository,
  validateWorkflow,
} from "./ExternalWatchStore.ts";

const WATCH_NEXT =
  "End your turn. T4 Code watches this CI run on the server with zero model tokens and will wake you when it completes or needs approval. Do not poll with gh run watch or schedule_task.";

function mapProviderError(error: PullRequestProviderError): T4ExternalWatchError {
  const code =
    error.reason === "unauthenticated" || error.reason === "forbidden"
      ? "capability_denied"
      : error.reason === "not-found"
        ? "invalid_request"
        : "orchestration_error";
  return new T4ExternalWatchError({
    code,
    message: error.accessHint ? `${error.detail} ${error.accessHint}` : error.detail,
    cause: error,
  });
}

const make = Effect.gen(function* () {
  const db = yield* T4Sqlite.T4Sqlite;
  const reactor = yield* ExternalWatchReactor.ExternalWatchReactor;
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const pullRequests = yield* Effect.serviceOption(PullRequestService.PullRequestService);
  const digest = yield* Digest.Digest;
  const bus = yield* ActiveWaitBus.ActiveWaitBus;

  const hash = Effect.fn("ExternalWatchService.hash")(function* (value: Schema.Json) {
    const serialized = yield* encodeJson(value);
    return Hex.encode(yield* digest.digest(Digest.sha256, new TextEncoder().encode(serialized)));
  }, Effect.mapError(storageError));

  const resolveProjectRepository = Effect.fn("ExternalWatchService.resolveProjectRepository")(
    function* (caller: OrchestrationV2ThreadShell) {
      if (Option.isNone(pullRequests)) return null;
      const addressed = yield* pullRequests.value
        .addressedProject(caller.projectId)
        .pipe(Effect.orElseSucceed(() => undefined));
      const identity = addressed?.repositoryIdentity;
      if (!identity || identity.provider !== "github") return null;
      const [primary] = ownPullRequestRepositories(identity);
      return primary ? { host: primary.key.host, repository: primary.key.repository } : null;
    },
  );

  const rowToResult = Effect.fn("ExternalWatchService.rowToResult")(function* (
    row: ExternalWatchRow,
    candidateCount?: number,
  ): Effect.fn.Return<T4CiWatchResult, T4ExternalWatchError> {
    const spec = yield* decodeSpec(row.spec_json).pipe(Effect.mapError(storageError));
    const cursor = yield* decodeCursor(row.cursor_json).pipe(Effect.mapError(storageError));
    const runId = cursor.runId ?? spec.runId;
    const active = row.state === "active";
    return {
      watchId: row.id,
      alreadyTerminal: !active,
      host: spec.host,
      repository: spec.repository,
      runId,
      runAttempt: cursor.runAttempt ?? null,
      runUrl: cursor.runUrl ?? null,
      workflowName: cursor.workflowName ?? spec.workflow ?? null,
      status: cursor.lastStatus ?? (runId === null ? "discovering" : row.state),
      conclusion: cursor.lastConclusion ?? null,
      updatedAt: cursor.lastUpdatedAt ?? row.updated_at,
      ...(candidateCount === undefined ? {} : { candidateCount }),
      ...(active ? { next: WATCH_NEXT } : {}),
    };
  });

  const watchCi = Effect.fn("ExternalWatchService.watchCi")(function* (
    caller: OrchestrationV2ThreadShell,
    input: T4CiWatchInput,
  ): Effect.fn.Return<T4CiWatchResult, T4ExternalWatchError, SecureRandom.SecureRandom> {
    if (!localPeer(caller)) {
      return yield* new T4ExternalWatchError({
        code: "capability_denied",
        message: "CI watches require a local, listed, active peer thread.",
      });
    }
    let host = input.host?.trim().toLowerCase();
    let repository = input.repository?.trim();
    let runId = input.runId;
    if (input.runUrl !== undefined) {
      const parsed = parseWorkflowRunUrl(input.runUrl);
      if (!parsed) {
        return yield* invalidWatch(
          "runUrl must be a valid GitHub Actions run URL (https://<host>/<owner>/<repo>/actions/runs/<runId>).",
        );
      }
      if (host && host !== parsed.host) {
        return yield* invalidWatch("host conflicts with runUrl.");
      }
      if (repository && repository.toLowerCase() !== parsed.repository.toLowerCase()) {
        return yield* invalidWatch("repository conflicts with runUrl.");
      }
      if (runId !== undefined && runId !== parsed.runId) {
        return yield* invalidWatch("runId conflicts with runUrl.");
      }
      host = parsed.host;
      repository = parsed.repository;
      runId = parsed.runId;
    }
    const workflow = input.workflow?.trim();
    if (runId === undefined && !workflow) {
      return yield* invalidWatch("Provide runUrl, runId, or workflow to watch a CI run.");
    }
    if (workflow !== undefined && !validateWorkflow(workflow)) {
      return yield* invalidWatch("Invalid workflow identifier.");
    }
    let headSha: string | null = null;
    if (input.headSha !== undefined) {
      const normalized = input.headSha.trim().toLowerCase();
      if (!SHA_PATTERN.test(normalized)) {
        return yield* invalidWatch("headSha must be a full 40-64 character hex SHA.");
      }
      headSha = normalized;
    }
    if (!repository || !host) {
      const fallback = yield* resolveProjectRepository(caller);
      repository = repository ?? fallback?.repository;
      host = host ?? fallback?.host ?? "github.com";
    }
    if (!repository || !validateRepository(repository)) {
      return yield* invalidWatch(
        "Could not resolve a GitHub repository (owner/repo). Pass repository or runUrl.",
      );
    }
    const api = reactor.findWorkflowRunsApi(host);
    if (!api) {
      return yield* invalidWatch(`Unsupported or invalid GitHub host: ${host}`);
    }
    const timeoutMinutes = input.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES;
    const branch = input.branch?.trim() ?? null;
    const resumeHint = input.resumeHint ?? null;
    const triggeredAfter = input.triggeredAfter ?? null;
    const fingerprint = yield* hash([
      host,
      repository.toLowerCase(),
      runId ?? null,
      workflow ?? null,
      branch,
      headSha,
      triggeredAfter,
      resumeHint,
      timeoutMinutes,
    ]);
    const sql = yield* db.getClient.pipe(Effect.mapError(storageError));
    if (input.clientRequestId) {
      const [existing] = yield* sql<ExternalWatchRow>`
        SELECT * FROM t4_external_watches
        WHERE subscriber_thread_id=${caller.id} AND request_key=${input.clientRequestId}`.pipe(
        Effect.mapError(storageError),
      );
      if (existing) {
        if (existing.request_fingerprint !== fingerprint) {
          return yield* invalidWatch(
            "clientRequestId was already used with different CI watch parameters.",
          );
        }
        return yield* rowToResult(existing);
      }
    }

    const fenceBefore = reactor.getStopFence(caller.id);
    const nowMs = yield* Clock.currentTimeMillis;
    const now = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
    const expiresAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs + timeoutMinutes * MINUTE_MS));
    let resolvedRunId: number | null = runId ?? null;
    let initialEtag: string | undefined;
    let matchedRun = undefined as
      | {
          readonly id: number;
          readonly runAttempt: number;
          readonly name: string | null;
          readonly status: string;
          readonly conclusion: string | null;
          readonly headSha: string | null;
          readonly htmlUrl: string;
          readonly updatedAt: string;
        }
      | undefined;
    let candidateCount: number | undefined;
    let excludedRunIds: ReadonlyArray<number> | undefined;
    // Exact headSha is unambiguous, so only apply the default 10m lookback when headSha is absent.
    const effectiveTriggeredAfter =
      triggeredAfter ??
      (headSha !== null
        ? null
        : DateTime.formatIso(DateTime.makeUnsafe(nowMs - DEFAULT_DISCOVERY_LOOKBACK_MS)));
    const initialSpec: GitHubWorkflowWatchSpec = {
      host,
      repository,
      runId: resolvedRunId,
      workflow: workflow ?? null,
      branch,
      headSha,
      triggeredAfter: resolvedRunId === null ? effectiveTriggeredAfter : triggeredAfter,
    };

    if (resolvedRunId !== null) {
      const read = yield* api
        .readRun({
          host,
          repository,
          runId: resolvedRunId,
          allowReserve: true,
        })
        .pipe(Effect.mapError(mapProviderError));
      if (read.kind === "ok") {
        initialEtag = read.etag;
        matchedRun = read.run;
        if (read.run.status === "completed") {
          const failedJobs =
            read.run.conclusion === "success"
              ? []
              : yield* api
                  .readFailedJobs({
                    host,
                    repository,
                    runId: read.run.id,
                    allowReserve: true,
                  })
                  .pipe(Effect.orElseSucceed(() => []));
          return {
            watchId: null,
            alreadyTerminal: true,
            host,
            repository,
            runId: read.run.id,
            runAttempt: read.run.runAttempt,
            runUrl: read.run.htmlUrl,
            workflowName: read.run.name ?? workflow ?? null,
            status: read.run.status,
            conclusion: read.run.conclusion,
            updatedAt: read.run.updatedAt,
            ...(failedJobs.length > 0 ? { failedJobs } : {}),
          };
        }
      }
    } else if (workflow) {
      const runs = yield* api
        .listRuns({
          host,
          repository,
          workflow,
          ...(branch ? { branch } : {}),
          ...(headSha ? { headSha } : {}),
          perPage: 10,
          allowReserve: true,
        })
        .pipe(Effect.mapError(mapProviderError));
      const found = reactor.selectDiscoveryCandidate(runs, initialSpec);
      candidateCount = found.candidateCount;
      if (found.match) {
        if (found.match.status === "completed" && headSha !== null) {
          const failedJobs =
            found.match.conclusion === "success"
              ? []
              : yield* api
                  .readFailedJobs({
                    host,
                    repository,
                    runId: found.match.id,
                    allowReserve: true,
                  })
                  .pipe(Effect.orElseSucceed(() => []));
          return {
            watchId: null,
            alreadyTerminal: true,
            host,
            repository,
            runId: found.match.id,
            runAttempt: found.match.runAttempt,
            runUrl: found.match.htmlUrl,
            workflowName: found.match.name ?? workflow,
            status: found.match.status,
            conclusion: found.match.conclusion,
            updatedAt: found.match.updatedAt,
            candidateCount,
            ...(failedJobs.length > 0 ? { failedJobs } : {}),
          };
        }
        if (found.match.status !== "completed") {
          resolvedRunId = found.match.id;
          matchedRun = found.match;
        }
      }
      if (resolvedRunId === null && headSha === null) {
        const seenCompleted = runs.filter((r) => r.status === "completed").map((r) => r.id);
        if (seenCompleted.length > 0) {
          excludedRunIds = seenCompleted;
        }
      }
    }

    // Compute per-loop watch budget since last user-from-client message (or rolling 24h if none).
    const records = yield* store
      .getThreadRecords(caller.id, ["messages", "turnItems"], {
        messageRoles: ["user"],
        turnItemTypes: ["user_message"],
      })
      .pipe(Effect.mapError(storageError));
    const clientTimes = new Map<MessageId, number>();
    for (const item of records.turnItems) {
      if (
        item.type === "user_message" &&
        item.startedAt &&
        (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer")
      ) {
        clientTimes.set(
          item.messageId,
          Math.min(
            clientTimes.get(item.messageId) ?? Infinity,
            DateTime.toEpochMillis(item.startedAt),
          ),
        );
      }
    }
    const lastUserMs = records.messages.reduce(
      (latest, m) =>
        m.createdBy === "user" &&
        (m.creationSource === "web" || m.creationSource === "mobile") &&
        m.scheduledTaskId === undefined
          ? Math.max(
              latest,
              Math.min(DateTime.toEpochMillis(m.createdAt), clientTimes.get(m.id) ?? Infinity),
            )
          : latest,
      -Infinity,
    );
    const budgetSince = DateTime.formatIso(
      DateTime.makeUnsafe(Number.isFinite(lastUserMs) ? lastUserMs : nowMs - DAY_MS),
    );

    const targetKey =
      resolvedRunId !== null
        ? runTargetKey(host, repository, resolvedRunId)
        : discoveryTargetKey(host, repository, workflow!, headSha, branch);
    const finalSpec: GitHubWorkflowWatchSpec = {
      ...initialSpec,
      runId: resolvedRunId,
      ...(excludedRunIds ? { excludedRunIds } : {}),
    };
    const initialCursor: GitHubWorkflowWatchCursor = {
      ...(initialEtag ? { etag: initialEtag } : {}),
      runId: resolvedRunId,
      runAttempt: matchedRun?.runAttempt ?? null,
      runUrl: matchedRun?.htmlUrl ?? null,
      workflowName: matchedRun?.name ?? workflow ?? null,
      headSha: matchedRun?.headSha ?? headSha,
      lastStatus: matchedRun?.status ?? (resolvedRunId === null ? "discovering" : "queued"),
      lastConclusion: matchedRun?.conclusion ?? null,
      lastUpdatedAt: matchedRun?.updatedAt ?? null,
      notifiedWaitingKey: null,
      consecutiveAuthErrors: 0,
      consecutiveTransientErrors: 0,
      pollCount: 0,
    };
    const nextPollAt = DateTime.formatIso(
      DateTime.makeUnsafe(nowMs + (resolvedRunId === null ? 10_000 : 30_000)),
    );
    const random = yield* SecureRandom.SecureRandom;
    const key = input.clientRequestId ?? (yield* random.uuidV4());
    const salt = yield* hash([caller.id, "extwatch", key]);
    const watchId = T4ExternalWatchId.make(`extwatch_${salt.slice(0, 24)}`);
    const specJson = yield* encodeSpec(finalSpec).pipe(Effect.mapError(storageError));
    const cursorJson = yield* encodeCursor(initialCursor).pipe(Effect.mapError(storageError));

    const saved = yield* reactor.lock
      .withLock(
        caller.id,
        sql
          .withTransaction(
            Effect.gen(function* () {
              // Recheck Stop fence under the lock so a Stop during the initial GitHub read wins.
              if (reactor.getStopFence(caller.id) !== fenceBefore) {
                return yield* invalidWatch("Thread was stopped before the CI watch was registered.");
              }
              if (input.clientRequestId) {
                const [replayed] = yield* sql<ExternalWatchRow>`
                  SELECT * FROM t4_external_watches
                  WHERE subscriber_thread_id=${caller.id} AND request_key=${input.clientRequestId}`;
                if (replayed) {
                  if (replayed.request_fingerprint !== fingerprint) {
                    return yield* invalidWatch(
                      "clientRequestId was already used with different CI watch parameters.",
                    );
                  }
                  return { row: replayed, inserted: false, changed: false };
                }
              }
              const [existingActive] = yield* sql<ExternalWatchRow>`
                SELECT * FROM t4_external_watches
                WHERE subscriber_thread_id=${caller.id}
                  AND watch_kind='github_workflow_run'
                  AND target_key=${targetKey}
                  AND state='active'`;
              if (existingActive) {
                const nextHint = resumeHint ?? existingActive.resume_hint;
                const nextExpiresAt =
                  expiresAt > existingActive.expires_at ? expiresAt : existingActive.expires_at;
                if (
                  nextHint !== existingActive.resume_hint ||
                  nextExpiresAt !== existingActive.expires_at
                ) {
                  yield* sql`UPDATE t4_external_watches
                    SET resume_hint=${nextHint}, expires_at=${nextExpiresAt}, updated_at=${now}
                    WHERE id=${existingActive.id}`;
                  const [updated] = yield* sql<ExternalWatchRow>`
                    SELECT * FROM t4_external_watches WHERE id=${existingActive.id}`;
                  return {
                    row: updated ?? existingActive,
                    inserted: false,
                    changed: nextHint !== existingActive.resume_hint,
                  };
                }
                return { row: existingActive, inserted: false, changed: false };
              }
              const [activeCount] = yield* sql<{ n: number }>`
                SELECT count(*) AS n FROM t4_external_watches
                WHERE subscriber_thread_id=${caller.id} AND state='active'`;
              if (activeCount!.n >= MAX_ACTIVE_WATCHES) {
                return yield* invalidWatch(
                  `A thread can hold at most ${MAX_ACTIVE_WATCHES} active external watches.`,
                );
              }
              const [loopCount] = yield* sql<{ n: number }>`
                SELECT count(*) AS n FROM t4_external_watches
                WHERE subscriber_thread_id=${caller.id} AND created_at >= ${budgetSince}`;
              if (loopCount!.n >= MAX_WATCHES_PER_LOOP) {
                return yield* invalidWatch(
                  `CI watch budget exceeded (${MAX_WATCHES_PER_LOOP} watches without new user input).`,
                );
              }
              yield* sql`INSERT INTO t4_external_watches
                (id, subscriber_thread_id, subscriber_project_id, watch_kind, request_key, request_fingerprint, target_key, spec_json, cursor_json, state, resume_hint, next_poll_at, created_at, updated_at, expires_at)
                VALUES (${watchId}, ${caller.id}, ${caller.projectId}, 'github_workflow_run', ${input.clientRequestId ?? null}, ${fingerprint}, ${targetKey}, ${specJson}, ${cursorJson}, 'active', ${resumeHint}, ${nextPollAt}, ${now}, ${now}, ${expiresAt})`;
              const [inserted] = yield* sql<ExternalWatchRow>`
                SELECT * FROM t4_external_watches WHERE id=${watchId}`;
              return { row: inserted!, inserted: true, changed: true };
            }),
          )
          .pipe(
            Effect.tap(({ row, inserted }) =>
              Effect.sync(() => {
                if (inserted) reactor.track(caller.id, row.id, true);
              }),
            ),
          ),
      )
      .pipe(Effect.mapError((e) => (e._tag === "T4ExternalWatchError" ? e : storageError(e))));
    if (saved.changed) yield* bus.notify(caller.id);

    return yield* rowToResult(saved.row, candidateCount);
  });

  const unwatch = Effect.fn("ExternalWatchService.unwatch")(function* (
    caller: ThreadId,
    input: T4CiUnwatchInput,
  ) {
    if (Boolean(input.watchId) === (input.all === true)) {
      return yield* invalidWatch("Specify exactly one watchId or all: true.");
    }
    const cancelled = yield* reactor
      .cancel(caller, "unwatched", input.watchId)
      .pipe(Effect.mapError(storageError));
    return { cancelled };
  });

  const list = Effect.fn("ExternalWatchService.list")(function* (
    caller: ThreadId,
    input: T4CiWatchListInput,
  ): Effect.fn.Return<T4CiWatchListResult, T4ExternalWatchError> {
    const sql = yield* db.getClient;
    const limit = input.limit ?? 20;
    const rows = yield* sql<ExternalWatchRow>`
      SELECT * FROM t4_external_watches
      WHERE subscriber_thread_id=${caller}
        AND (${input.state === "all" ? 1 : 0} OR state='active')
        AND (${input.cursor?.updatedAt ?? null} IS NULL OR (updated_at, id) < (${input.cursor?.updatedAt ?? null}, ${input.cursor?.id ?? null}))
      ORDER BY updated_at DESC, id DESC
      LIMIT ${limit + 1}`;
    const page = rows.slice(0, limit);
    const items = yield* Effect.forEach(page, (row) =>
      Effect.gen(function* () {
        const spec = yield* decodeSpec(row.spec_json);
        const cursor = yield* decodeCursor(row.cursor_json);
        return {
          watchId: row.id,
          watchKind: row.watch_kind,
          state: row.state,
          host: spec.host,
          repository: spec.repository,
          runId: cursor.runId ?? spec.runId,
          workflow: cursor.workflowName ?? spec.workflow,
          status: cursor.lastStatus ?? null,
          conclusion: cursor.lastConclusion ?? null,
          resumeHint: row.resume_hint,
          terminalReason: row.terminal_reason,
          updatedAt: row.updated_at,
        };
      }),
    );
    const last = page[page.length - 1];
    return {
      items,
      nextCursor: rows.length > limit && last ? { id: last.id, updatedAt: last.updated_at } : null,
    };
  }, Effect.mapError(storageError));

  return { watchCi, unwatch, list, hasActiveWatch: reactor.hasActiveWatch };
});

export class ExternalWatchService extends Context.Service<
  ExternalWatchService,
  Effect.Success<typeof make>
>()("t3/t4/externalWatches/ExternalWatchService") {}

export const layer = Layer.effect(ExternalWatchService, make);
