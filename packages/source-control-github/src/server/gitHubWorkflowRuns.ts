import type {
  SourceControlWorkflowRunsApi,
  WorkflowFailedJob,
  WorkflowRunReadResult,
  WorkflowRunSummary,
} from "@t3tools/source-control-core/server/driver";
import { PullRequestProviderError } from "@t3tools/source-control-core/server/PullRequestProvider";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { definition } from "../shared/definition.ts";
import { isGitHubHost } from "./GitHubCredentials.ts";
import { gitHubProviderFailure } from "./GitHubPullRequestProvider.ts";
import * as GitHubRest from "./GitHubRest.ts";
import type { GitHubApiError } from "./GitHubRequestPolicy.ts";

const SHA_PATTERN = /^[a-f0-9]{40,64}$/;
const MAX_LABEL_CHARS = 120;
const MAX_FAILED_JOBS = 10;
const MAX_FAILED_STEPS = 5;
const FAILED_JOB_CONCLUSIONS = new Set(["failure", "timed_out", "cancelled", "action_required"]);

function sanitizeLabel(value: string): string {
  // Strip ASCII control chars and cap length so untrusted CI metadata cannot inject formatting.
  let cleaned = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) cleaned += value[i];
    else if (code === 0x09 || code === 0x0a || code === 0x0d) cleaned += " ";
  }
  const trimmed = cleaned.trim().replace(/\s+/g, " ");
  return trimmed.length <= MAX_LABEL_CHARS ? trimmed : `${trimmed.slice(0, MAX_LABEL_CHARS - 1)}…`;
}

function encodeRepository(repository: string): string | null {
  const segments = repository.split("/");
  if (segments.length !== 2) return null;
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || /[?#\\\s]/.test(segment)) return null;
  }
  return segments.map(encodeURIComponent).join("/");
}

function encodeWorkflow(workflow: string): string | null {
  const trimmed = workflow.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || /[/\\?#]/.test(trimmed)) return null;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }
  return encodeURIComponent(trimmed);
}

const RawWorkflowRun = Schema.Struct({
  id: Schema.Number,
  run_attempt: Schema.optional(Schema.NullOr(Schema.Number)),
  name: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.optional(Schema.NullOr(Schema.String)),
  conclusion: Schema.optional(Schema.NullOr(Schema.String)),
  head_branch: Schema.optional(Schema.NullOr(Schema.String)),
  head_sha: Schema.optional(Schema.NullOr(Schema.String)),
  head_repository: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        full_name: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
  html_url: Schema.String,
  created_at: Schema.String,
  updated_at: Schema.String,
});

const RawWorkflowRunsList = Schema.Struct({
  workflow_runs: Schema.Array(RawWorkflowRun),
});

const RawWorkflowJobsList = Schema.Struct({
  jobs: Schema.Array(
    Schema.Struct({
      id: Schema.Number,
      name: Schema.String,
      conclusion: Schema.optional(Schema.NullOr(Schema.String)),
      html_url: Schema.optional(Schema.NullOr(Schema.String)),
      steps: Schema.optional(
        Schema.Array(
          Schema.Struct({
            name: Schema.String,
            conclusion: Schema.optional(Schema.NullOr(Schema.String)),
          }),
        ),
      ),
    }),
  ),
});

const decodeWorkflowRun = Schema.decodeUnknownEffect(Schema.fromJsonString(RawWorkflowRun));
const decodeWorkflowRunsList = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RawWorkflowRunsList),
);
const decodeWorkflowJobsList = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RawWorkflowJobsList),
);

function toSummary(raw: typeof RawWorkflowRun.Type): WorkflowRunSummary {
  return {
    id: raw.id,
    runAttempt: raw.run_attempt ?? 1,
    name: raw.name ? sanitizeLabel(raw.name) : null,
    status: raw.status ?? "unknown",
    conclusion: raw.conclusion ?? null,
    headBranch: raw.head_branch ?? null,
    headSha: raw.head_sha ?? null,
    headRepositoryFullName: raw.head_repository?.full_name ?? null,
    htmlUrl: raw.html_url,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
  };
}

function mapApiError(operation: string, error: GitHubApiError): PullRequestProviderError {
  const failure = gitHubProviderFailure(error);
  return new PullRequestProviderError({
    provider: definition.kind,
    operation,
    ...failure,
    detail: error.message,
    cause: error,
  });
}

function invalidInputError(operation: string, detail: string): PullRequestProviderError {
  return new PullRequestProviderError({
    provider: definition.kind,
    operation,
    reason: "failed",
    detail,
  });
}

export const make = Effect.gen(function* () {
  const api = yield* GitHubRest.GitHubRest;

  const readRun: SourceControlWorkflowRunsApi["readRun"] = Effect.fn("GitHubWorkflowRuns.readRun")(
    function* (input): Effect.fn.Return<WorkflowRunReadResult, PullRequestProviderError> {
      const host = input.host.trim().toLowerCase();
      if (!isGitHubHost(host)) {
        return yield* invalidInputError("readWorkflowRun", `Invalid GitHub host: ${input.host}`);
      }
      const repoPath = encodeRepository(input.repository);
      if (repoPath === null) {
        return yield* invalidInputError(
          "readWorkflowRun",
          `Invalid GitHub repository: ${input.repository}`,
        );
      }
      if (!Number.isSafeInteger(input.runId) || input.runId <= 0) {
        return yield* invalidInputError(
          "readWorkflowRun",
          `Invalid workflow runId: ${input.runId}`,
        );
      }
      const response = yield* api
        .rest({
          host,
          operation: "readWorkflowRun",
          path: `repos/${repoPath}/actions/runs/${input.runId}`,
          ...(input.ifNoneMatch ? { ifNoneMatch: input.ifNoneMatch } : {}),
          ...(input.allowReserve === undefined ? {} : { allowReserve: input.allowReserve }),
        })
        .pipe(Effect.mapError((error) => mapApiError("readWorkflowRun", error)));
      const etag = response.headers.etag ?? input.ifNoneMatch;
      if (response.status === 304) {
        return { kind: "not_modified", etag };
      }
      const parsed = yield* decodeWorkflowRun(response.body).pipe(
        Effect.mapError(
          (cause) =>
            new PullRequestProviderError({
              provider: definition.kind,
              operation: "readWorkflowRun",
              reason: "failed",
              detail: "Unexpected GitHub workflow run response.",
              cause,
            }),
        ),
      );
      return { kind: "ok", etag, run: toSummary(parsed) };
    },
  );

  const listRuns: SourceControlWorkflowRunsApi["listRuns"] = Effect.fn(
    "GitHubWorkflowRuns.listRuns",
  )(function* (input) {
    const host = input.host.trim().toLowerCase();
    if (!isGitHubHost(host)) {
      return yield* invalidInputError("listWorkflowRuns", `Invalid GitHub host: ${input.host}`);
    }
    const repoPath = encodeRepository(input.repository);
    if (repoPath === null) {
      return yield* invalidInputError(
        "listWorkflowRuns",
        `Invalid GitHub repository: ${input.repository}`,
      );
    }
    const encodedWorkflow = encodeWorkflow(input.workflow);
    if (encodedWorkflow === null) {
      return yield* invalidInputError(
        "listWorkflowRuns",
        `Invalid GitHub workflow identifier: ${input.workflow}`,
      );
    }
    const params = new URLSearchParams();
    params.set("per_page", String(Math.min(30, Math.max(1, input.perPage ?? 10))));
    if (input.branch !== undefined) params.set("branch", input.branch);
    if (input.headSha !== undefined) {
      const normalizedSha = input.headSha.trim().toLowerCase();
      if (!SHA_PATTERN.test(normalizedSha)) {
        return yield* invalidInputError(
          "listWorkflowRuns",
          `headSha must be a full 40-64 character hex SHA.`,
        );
      }
      params.set("head_sha", normalizedSha);
    }
    const response = yield* api
      .rest({
        host,
        operation: "listWorkflowRuns",
        path: `repos/${repoPath}/actions/workflows/${encodedWorkflow}/runs?${params.toString()}`,
        ...(input.allowReserve === undefined ? {} : { allowReserve: input.allowReserve }),
      })
      .pipe(Effect.mapError((error) => mapApiError("listWorkflowRuns", error)));
    const parsed = yield* decodeWorkflowRunsList(response.body).pipe(
      Effect.mapError(
        (cause) =>
          new PullRequestProviderError({
            provider: definition.kind,
            operation: "listWorkflowRuns",
            reason: "failed",
            detail: "Unexpected GitHub workflow runs list response.",
            cause,
          }),
      ),
    );
    return parsed.workflow_runs.map(toSummary);
  });

  const readFailedJobs: SourceControlWorkflowRunsApi["readFailedJobs"] = Effect.fn(
    "GitHubWorkflowRuns.readFailedJobs",
  )(function* (input) {
    const host = input.host.trim().toLowerCase();
    if (!isGitHubHost(host)) {
      return yield* invalidInputError("readWorkflowRunJobs", `Invalid GitHub host: ${input.host}`);
    }
    const repoPath = encodeRepository(input.repository);
    if (repoPath === null) {
      return yield* invalidInputError(
        "readWorkflowRunJobs",
        `Invalid GitHub repository: ${input.repository}`,
      );
    }
    if (!Number.isSafeInteger(input.runId) || input.runId <= 0) {
      return yield* invalidInputError(
        "readWorkflowRunJobs",
        `Invalid workflow runId: ${input.runId}`,
      );
    }
    const response = yield* api
      .rest({
        host,
        operation: "readWorkflowRunJobs",
        path: `repos/${repoPath}/actions/runs/${input.runId}/jobs?per_page=100`,
        ...(input.allowReserve === undefined ? {} : { allowReserve: input.allowReserve }),
      })
      .pipe(Effect.mapError((error) => mapApiError("readWorkflowRunJobs", error)));
    const parsed = yield* decodeWorkflowJobsList(response.body).pipe(
      Effect.mapError(
        (cause) =>
          new PullRequestProviderError({
            provider: definition.kind,
            operation: "readWorkflowRunJobs",
            reason: "failed",
            detail: "Unexpected GitHub workflow jobs response.",
            cause,
          }),
      ),
    );
    const failed: Array<WorkflowFailedJob> = [];
    for (const job of parsed.jobs) {
      if (!job.conclusion || !FAILED_JOB_CONCLUSIONS.has(job.conclusion)) continue;
      const failedSteps = (job.steps ?? [])
        .filter((step) => step.conclusion && FAILED_JOB_CONCLUSIONS.has(step.conclusion))
        .slice(0, MAX_FAILED_STEPS)
        .map((step) => sanitizeLabel(step.name));
      failed.push({
        id: job.id,
        name: sanitizeLabel(job.name),
        conclusion: job.conclusion,
        htmlUrl: job.html_url ?? "",
        failedSteps,
      });
      if (failed.length >= MAX_FAILED_JOBS) break;
    }
    return failed;
  });

  return {
    supportsHost: (host) => isGitHubHost(host.trim().toLowerCase()),
    readRun,
    listRuns,
    readFailedJobs,
  } satisfies SourceControlWorkflowRunsApi;
});
