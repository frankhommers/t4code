import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vitest";
import {
  auditUpstreamRange,
  parseAndResolveRange,
  type SyncConfig,
} from "./check-t4-upstream-audit.ts";
import type { LockEntry } from "./check-t4-locks.ts";

function setupTempRepo() {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t4-audit-test-"));
  const git = (args: string[]) =>
    NodeChildProcess.execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  const write = (rel: string, content: string) => {
    const full = NodePath.join(dir, rel);
    NodeFS.mkdirSync(NodePath.dirname(full), { recursive: true });
    NodeFS.writeFileSync(full, content, "utf8");
  };
  const commit = (message: string) => {
    git(["add", "-A"]);
    git(["commit", "-m", message]);
    return git(["rev-parse", "HEAD"]);
  };

  git(["init", "-b", "main"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Test"]);

  write("apps/server/src/resourceTelemetry/HostResources.ts", "export const cpu = 1;\n");
  write("apps/server/src/telemetry/AnalyticsService.ts", "export const send = () => {};\n");
  write("apps/web/src/locked/Board.tsx", "export const Board = () => null;\n");
  write("apps/web/src/i18n/translations/zh.json", '{"a": "旧"}\n');
  write("apps/web/src/normal.ts", "export const x = 1;\n");
  const baseSha = commit("chore: base");

  return { dir, git, write, commit, baseSha };
}

describe("check-t4-upstream-audit", () => {
  it("rejects malformed ranges including symmetric three-dot, open-ended, and flag-like args", () => {
    const { dir, baseSha } = setupTempRepo();
    const cfg: SyncConfig = {
      upstreamRemote: "origin",
      upstreamBranch: "main",
      lastSyncedUpstreamCommit: baseSha,
      lastSyncedAt: "2026-12-02",
      redlinePathPatterns: [],
      permanentlySkippedPrs: [],
    };
    try {
      expect(() => parseAndResolveRange(dir, "-3", cfg)).toThrow(/cannot start with '-'/i);
      expect(() => parseAndResolveRange(dir, `${baseSha}...HEAD`, cfg)).toThrow(/symmetric range/i);
      expect(() => parseAndResolveRange(dir, `${baseSha}..`, cfg)).toThrow(
        /both endpoints required/i,
      );
      expect(() => parseAndResolveRange(dir, `..HEAD`, cfg)).toThrow(/both endpoints required/i);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("classifies I18N_ONLY, resourceTelemetry vs analytics redlines, locks-before-redline, merge commits, dirty-tree isolation, and deferredPrs", () => {
    const { dir, git, write, commit, baseSha } = setupTempRepo();
    try {
      // Create upstream branch with diverse commits
      git(["checkout", "-b", "upstream"]);

      write("apps/web/src/i18n/translations/zh.json", '{"a": "新"}\n');
      const i18nSha = commit("fix(i18n): update zh copy (#1001)");

      write("apps/server/src/resourceTelemetry/HostResources.ts", "export const cpu = 2;\n");
      const hostResSha = commit("fix(server): host cpu overload fix (#1002)");

      write("apps/server/src/telemetry/AnalyticsService.ts", "export const send = () => 1;\n");
      const analyticsSha = commit("chore(telemetry): add analytics event (#1003)");

      // Commit touching BOTH a locked file and a redline file must be TOUCHES_LOCK, not AUTO_SKIP_REDLINE.
      write("apps/web/src/locked/Board.tsx", "export const Board = () => 1;\n");
      write("apps/server/src/telemetry/AnalyticsService.ts", "export const send = () => 2;\n");
      const lockAndRedlineSha = commit("feat: board telemetry (#1004)");

      write("apps/web/src/normal.ts", "export const x = 2;\n");
      const cleanSha = commit("fix(web): clean non-locked fix (#1005)");

      // Side branch merged into upstream to test MERGE_COMMIT handling
      git(["checkout", "-b", "side", baseSha]);
      write("apps/web/src/side.ts", "export const side = true;\n");
      commit("feat: side branch");
      git(["checkout", "upstream"]);
      git(["merge", "--no-ff", "side", "-m", "Merge side (#1006)"]);
      const mergeSha = git(["rev-parse", "HEAD"]);

      // Return to main and introduce a DIRTY working tree edit on normal.ts — must NOT break CLEAN_DIRECT!
      git(["checkout", "main"]);
      write("apps/web/src/normal.ts", "export const x = 999999; // dirty local edit\n");

      const locks: LockEntry[] = [
        { number: 3, id: "task-board", title: "Task Board", paths: ["apps/web/src/locked/"] },
      ];
      const syncConfig: SyncConfig = {
        upstreamRemote: "upstream",
        upstreamBranch: "main",
        lastSyncedUpstreamCommit: baseSha,
        lastSyncedAt: "2026-12-02",
        redlinePathPatterns: ["^apps/server/src/telemetry/"],
        permanentlySkippedPrs: [],
        deferredPrs: [
          { sha: baseSha, pr: 999, reason: "Root commit deferred test" },
          { sha: hostResSha, pr: 1002, reason: "Deferred host resources" },
        ],
      };

      const report = auditUpstreamRange({
        repoRoot: dir,
        rangeArg: `${baseSha}..${mergeSha}`,
        syncConfig,
        locks,
      });

      const bySha = new Map(report.audits.map((a) => [a.sha, a]));
      expect(bySha.get(i18nSha)?.bucket).toBe("I18N_ONLY");
      expect(bySha.get(hostResSha)?.bucket).toBe("CLEAN_DIRECT");
      expect(bySha.get(analyticsSha)?.bucket).toBe("AUTO_SKIP_REDLINE");
      expect(bySha.get(lockAndRedlineSha)?.bucket).toBe("TOUCHES_LOCK");
      expect(bySha.get(cleanSha)?.bucket).toBe("CLEAN_DIRECT");
      expect(bySha.get(mergeSha)?.bucket).toBe("MERGE_COMMIT");

      // Root commit (baseSha) is already in HEAD, hostResSha is still deferred.
      expect(report.deferredAudits).toHaveLength(2);
      expect(report.deferredAudits[0]?.status).toBe("ALREADY_ABSORBED");
      expect(report.deferredAudits[1]?.status).toBe("STILL_DEFERRED");
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});
