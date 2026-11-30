import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import * as GitHubRest from "./GitHubRest.ts";
import * as GitHubWorkflowRuns from "./gitHubWorkflowRuns.ts";

const makeRest = (
  handler: (
    input: GitHubRest.GitHubRestInput,
  ) => Effect.Effect<GitHubRest.GitHubRestResponse, GitHubRequestPolicy.GitHubApiError>,
) =>
  Layer.mock(GitHubRest.GitHubRest)({
    rest: handler,
  });

const jsonResponse = (body: unknown, headers: Record<string, string> = {}, status = 200) =>
  Effect.succeed<GitHubRest.GitHubRestResponse>({
    status,
    headers,
    body: JSON.stringify(body),
    truncated: false,
    invalidUtf8: false,
  });

it.effect(
  "readRun parses 200 responses, forwards ifNoneMatch/allowReserve, and handles 304",
  () => {
    const calls: Array<GitHubRest.GitHubRestInput> = [];
    const apiLayer = makeRest((input) => {
      calls.push(input);
      if (input.ifNoneMatch === '"etag-1"') {
        return Effect.succeed({
          status: 304,
          headers: { etag: '"etag-1"' },
          body: "",
          truncated: false,
          invalidUtf8: false,
        });
      }
      return jsonResponse(
        {
          id: 4242,
          run_attempt: 2,
          name: "Release Desktop",
          status: "in_progress",
          conclusion: null,
          head_branch: "main",
          head_sha: "a".repeat(40),
          head_repository: { full_name: "acme/app" },
          html_url: "https://github.com/acme/app/actions/runs/4242",
          created_at: "2026-11-30T10:00:00Z",
          updated_at: "2026-11-30T10:02:00Z",
        },
        { etag: '"etag-1"' },
      );
    });

    return Effect.gen(function* () {
      const api = yield* GitHubWorkflowRuns.make;
      expect(api.supportsHost("github.com")).toBe(true);
      expect(api.supportsHost("ghe.corp.example")).toBe(true);
      expect(api.supportsHost("not a host/path")).toBe(false);

      const first = yield* api.readRun({
        host: "github.com",
        repository: "acme/app",
        runId: 4242,
        allowReserve: true,
      });
      expect(first).toEqual({
        kind: "ok",
        etag: '"etag-1"',
        run: {
          id: 4242,
          runAttempt: 2,
          name: "Release Desktop",
          status: "in_progress",
          conclusion: null,
          headBranch: "main",
          headSha: "a".repeat(40),
          headRepositoryFullName: "acme/app",
          htmlUrl: "https://github.com/acme/app/actions/runs/4242",
          createdAt: "2026-11-30T10:00:00Z",
          updatedAt: "2026-11-30T10:02:00Z",
        },
      });

      const second = yield* api.readRun({
        host: "github.com",
        repository: "acme/app",
        runId: 4242,
        ifNoneMatch: '"etag-1"',
        allowReserve: false,
      });
      expect(second).toEqual({ kind: "not_modified", etag: '"etag-1"' });
      expect(
        calls.map((c) => ({ path: c.path, allowReserve: c.allowReserve, etag: c.ifNoneMatch })),
      ).toEqual([
        { path: "repos/acme/app/actions/runs/4242", allowReserve: true, etag: undefined },
        { path: "repos/acme/app/actions/runs/4242", allowReserve: false, etag: '"etag-1"' },
      ]);
    }).pipe(Effect.provide(apiLayer));
  },
);

it.effect(
  "listRuns URL-encodes workflow and branch, rejects invalid SHA, and maps rate limits",
  () => {
    const paths: Array<string> = [];
    const apiLayer = makeRest((input) => {
      paths.push(input.path);
      if (input.host === "rate-limit.example") {
        return Effect.fail(
          new GitHubRequestPolicy.GitHubApiRateLimitError({
            host: input.host,
            operation: input.operation,
            retryAt: Date.parse("2026-11-30T10:10:00.000Z"),
          }),
        );
      }
      return jsonResponse({
        workflow_runs: [
          {
            id: 99,
            run_attempt: 1,
            name: "Build",
            status: "queued",
            conclusion: null,
            head_branch: "feat/ci",
            head_sha: "b".repeat(40),
            head_repository: { full_name: "fork-user/app" },
            html_url: "https://github.com/acme/app/actions/runs/99",
            created_at: "2026-11-30T10:00:00Z",
            updated_at: "2026-11-30T10:00:05Z",
          },
        ],
      });
    });

    return Effect.gen(function* () {
      const api = yield* GitHubWorkflowRuns.make;
      const sha = "b".repeat(40);
      const runs = yield* api.listRuns({
        host: "github.com",
        repository: "acme/app",
        workflow: "release t4.yml",
        branch: "feat/ci",
        headSha: sha,
        allowReserve: true,
      });
      expect(runs).toHaveLength(1);
      expect(runs[0]?.headRepositoryFullName).toBe("fork-user/app");
      expect(paths[0]).toBe(
        `repos/acme/app/actions/workflows/release%20t4.yml/runs?per_page=10&branch=feat%2Fci&head_sha=${sha}`,
      );

      const badSha = yield* api
        .listRuns({
          host: "github.com",
          repository: "acme/app",
          workflow: "release.yml",
          headSha: "not-a-sha",
        })
        .pipe(Effect.flip);
      expect(badSha.reason).toBe("failed");
      expect(paths).toHaveLength(1);

      const badRepo = yield* api
        .readRun({ host: "github.com", repository: "../etc", runId: 1 })
        .pipe(Effect.flip);
      expect(badRepo.reason).toBe("failed");

      const limited = yield* api
        .listRuns({
          host: "rate-limit.example",
          repository: "acme/app",
          workflow: "release.yml",
        })
        .pipe(Effect.flip);
      expect(limited.reason).toBe("rate-limited");
      expect(limited.retryAt).toBe(Date.parse("2026-11-30T10:10:00.000Z"));
    }).pipe(Effect.provide(apiLayer));
  },
);

it.effect(
  "readFailedJobs filters failing jobs, sanitizes control characters, and caps counts/lengths",
  () => {
    const longName = `job-\u0007\n\r${"x".repeat(200)}`;
    const jobs = Array.from({ length: 14 }, (_, i) => ({
      id: 100 + i,
      name: i === 0 ? longName : `failed-job-${i}`,
      conclusion: i === 1 ? "success" : "failure",
      html_url: `https://github.com/acme/app/runs/${i}`,
      steps: Array.from({ length: 8 }, (_, s) => ({
        name: `step-\n${s}-${"y".repeat(150)}`,
        conclusion: s === 0 ? "success" : "failure",
      })),
    }));
    const apiLayer = makeRest(() => jsonResponse({ jobs }));

    return Effect.gen(function* () {
      const api = yield* GitHubWorkflowRuns.make;
      const failed = yield* api.readFailedJobs({
        host: "github.com",
        repository: "acme/app",
        runId: 77,
      });
      expect(failed).toHaveLength(10);
      expect(failed[0]!.name).not.toMatch(/[\u0000-\u001F\u007F]/);
      expect(failed[0]!.name.length).toBeLessThanOrEqual(120);
      expect(failed[0]!.failedSteps).toHaveLength(5);
      expect(failed[0]!.failedSteps[0]!.length).toBeLessThanOrEqual(120);
      expect(failed.some((j) => j.name === "failed-job-1")).toBe(false);
    }).pipe(Effect.provide(apiLayer));
  },
);
