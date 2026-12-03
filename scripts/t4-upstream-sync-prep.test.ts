import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  assertSafeSyncWorktree,
  computeCommitComplexityWeight,
  filterSyncCommitFiles,
  partitionCommitsIntoDisjointBuckets,
  shouldHoldFromAutoApply,
  type BucketableCommit,
} from "./t4-upstream-sync-prep.ts";

function makeCommit(
  index: number,
  files: string[],
  options?: { readonly locks?: number[] },
): BucketableCommit {
  return {
    sha: `sha-${String(index).padStart(4, "0")}`,
    shortSha: `s${index}`,
    pr: 47000 + index,
    subject: `fix: commit ${index}`,
    bucket: options?.locks?.length ? "TOUCHES_LOCK" : "NEEDS_ADAPT_UNLOCKED",
    reason: null,
    locks: (options?.locks ?? []).map((n) => ({ number: n, id: `lock-${n}`, files })),
    files,
    hasI18n: false,
    hasBrandingCopy: false,
  };
}

describe("t4-upstream-sync-prep", () => {
  it("strips i18n catalogs, redline paths, and .repos while keeping regular source files", () => {
    const redlines = [
      /^apps\/marketing\//iu,
      /^apps\/docs\//iu,
      /^apps\/server\/src\/telemetry\//iu,
    ];
    const result = filterSyncCommitFiles(
      [
        "apps/web/src/components/ChatView.tsx",
        "apps/web/src/i18n/translations/zh.json",
        "apps/mobile/src/i18n/translations/en.json",
        "apps/marketing/src/page.tsx",
        "apps/docs/content/index.mdx",
        "apps/server/src/telemetry/PostHog.ts",
        ".repos/effect/README.md",
      ],
      redlines,
    );
    expect(result.kept).toEqual(["apps/web/src/components/ChatView.tsx"]);
    expect(result.skippedI18n).toEqual([
      "apps/web/src/i18n/translations/zh.json",
      "apps/mobile/src/i18n/translations/en.json",
    ]);
    expect(result.skippedRedline).toEqual([
      "apps/marketing/src/page.tsx",
      "apps/docs/content/index.mdx",
      "apps/server/src/telemetry/PostHog.ts",
    ]);
  });

  it("holds lockfile, patch, and sync-manifest commits out of blind auto-apply", () => {
    expect(shouldHoldFromAutoApply(["pnpm-lock.yaml", "apps/web/src/a.ts"])).toBe(true);
    expect(shouldHoldFromAutoApply(["patches/effect@4.2.0.patch"])).toBe(true);
    expect(shouldHoldFromAutoApply(["T4_CUSTOMIZATIONS.md"])).toBe(true);
    expect(
      shouldHoldFromAutoApply(["packages/shared/package.json", "packages/shared/src/a.ts"]),
    ).toBe(false);
  });

  it("weights locked and server git/vcs/orchestration commits higher for load balancing", () => {
    const simpleUi = computeCommitComplexityWeight({
      files: ["apps/web/src/a.ts"],
      locks: [],
    });
    const heavyServerGit = computeCommitComplexityWeight({
      files: ["apps/server/src/vcs/GitVcsDriverCore.ts"],
      locks: [],
    });
    const heavyLockedServer = computeCommitComplexityWeight({
      files: ["apps/server/src/git/GitManager.ts", "a.ts", "b.ts", "c.ts", "d.ts", "e.ts"],
      locks: [{ number: 1 }],
    });
    expect(heavyServerGit).toBeGreaterThan(simpleUi);
    expect(heavyLockedServer).toBeGreaterThan(heavyServerGit);
  });

  it("partitions commits into mathematically file-disjoint, complexity-balanced buckets in chronological order", () => {
    const commits = [
      makeCommit(1, ["apps/server/src/git/GitManager.ts"]),
      makeCommit(2, [
        "apps/server/src/vcs/GitVcsDriverCore.ts",
        "apps/server/src/git/GitManager.ts",
      ]),
      makeCommit(3, ["apps/server/src/orchestration-v2/Orchestrator.ts"]),
      makeCommit(4, ["apps/web/src/components/ChatView.tsx"], { locks: [31] }),
      makeCommit(
        5,
        ["apps/web/src/components/ChatView.tsx", "apps/web/src/components/chat/useSideChat.ts"],
        {
          locks: [31],
        },
      ),
      makeCommit(6, ["apps/mobile/src/features/threads/ThreadSettingsSheet.tsx"], { locks: [1] }),
      makeCommit(7, ["packages/shared/src/String.ts"]),
      makeCommit(8, ["packages/client-runtime/src/pullRequestQuery.ts"]),
    ];

    const plan = partitionCommitsIntoDisjointBuckets(commits, {
      maxBuckets: 4,
      targetCommitsPerBucket: 2,
    });

    expect(plan.totalCommits).toBe(8);
    expect(plan.buckets.length).toBe(4);

    // Every file appears in strictly one bucket.
    const seen = new Set<string>();
    for (const bucket of plan.buckets) {
      for (const file of bucket.files) {
        expect(seen.has(file)).toBe(false);
        seen.add(file);
      }
      // Commits inside each bucket remain strictly chronological.
      const prs = bucket.commits.map((c) => c.pr!);
      expect(prs).toEqual([...prs].sort((a, b) => a - b));
    }

    // Commits sharing GitManager.ts MUST land in the same bucket; Orchestrator.ts separates into another bucket.
    const gitBucket = plan.buckets.find((b) =>
      b.files.includes("apps/server/src/git/GitManager.ts"),
    )!;
    expect(gitBucket.commits.map((c) => c.pr)).toContain(47001);
    expect(gitBucket.commits.map((c) => c.pr)).toContain(47002);
    expect(gitBucket.files).not.toContain("apps/server/src/orchestration-v2/Orchestrator.ts");
  });

  it("refuses --apply on main or dirty worktree", () => {
    const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t4-sync-prep-guard-"));
    try {
      const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
      const run = (args: string[]) =>
        NodeChildProcess.execFileSync("git", args, { cwd: tmpDir, env, encoding: "utf8" });
      run(["init", "-b", "main"]);
      run(["config", "user.name", "Test"]);
      run(["config", "user.email", "test@example.com"]);
      NodeFS.writeFileSync(NodePath.join(tmpDir, "README.md"), "hi\n");
      run(["add", "README.md"]);
      run(["commit", "-m", "init"]);

      expect(() => assertSafeSyncWorktree(tmpDir)).toThrow(/Refusing --apply on branch 'main'/u);

      run(["checkout", "-b", "t4/upstream-sync-test"]);
      expect(() => assertSafeSyncWorktree(tmpDir)).not.toThrow();

      NodeFS.writeFileSync(NodePath.join(tmpDir, "README.md"), "dirty\n");
      expect(() => assertSafeSyncWorktree(tmpDir)).toThrow(/Refusing --apply in a dirty worktree/u);
    } finally {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
