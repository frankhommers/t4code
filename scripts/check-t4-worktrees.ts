#!/usr/bin/env node
// Audits all git worktrees, unmerged local branches, and stashes against the base ref
// so uncommitted or unmerged features are never silently omitted from a T4 Code release.
// Usage: vp run check:t4-worktrees [--base <ref>] [--strict]
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export interface WorktreeAuditEntry {
  readonly path: string;
  readonly branch: string | null;
  readonly headSha: string;
  readonly headSubject: string;
  readonly headDate: string;
  readonly missing: boolean;
  readonly dirtyFiles: string[];
  readonly ahead: number;
  readonly behind: number;
}

export interface UnmergedBranchEntry {
  readonly branch: string;
  readonly headSha: string;
  readonly headSubject: string;
  readonly headDate: string;
  readonly ahead: number;
}

export interface StashAuditEntry {
  readonly ref: string;
  readonly date: string;
  readonly summary: string;
}

export interface WorktreeAuditReport {
  readonly baseRef: string;
  readonly worktrees: WorktreeAuditEntry[];
  readonly unmergedBranches: UnmergedBranchEntry[];
  readonly stashes: StashAuditEntry[];
  readonly dirtyWorktrees: WorktreeAuditEntry[];
  readonly aheadWorktrees: WorktreeAuditEntry[];
}

const defaultRepoRoot = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "..",
);

function gitExec(cwd: string, args: readonly string[]): string {
  return NodeChildProcess.execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
}

function tryGitExec(cwd: string, args: readonly string[]): string | null {
  try {
    return gitExec(cwd, args);
  } catch {
    return null;
  }
}

function resolveDefaultBaseRef(repoRoot: string): string {
  for (const candidate of ["origin/main", "main", "HEAD"]) {
    if (tryGitExec(repoRoot, ["rev-parse", "--verify", "--quiet", candidate]) !== null) {
      return candidate;
    }
  }
  return "HEAD";
}

function parseWorktreeListPorcelain(raw: string): Array<{
  path: string;
  branch: string | null;
  headSha: string;
}> {
  const entries: Array<{ path: string; branch: string | null; headSha: string }> = [];
  let current: { path: string; branch: string | null; headSha: string } | null = null;

  for (const line of raw.split(/\r?\n/u)) {
    if (line.length === 0) {
      if (current) {
        entries.push(current);
        current = null;
      }
      continue;
    }
    if (line.startsWith("worktree ")) {
      if (current) entries.push(current);
      current = {
        path: line.slice("worktree ".length).trim(),
        branch: null,
        headSha: "",
      };
    } else if (current && line.startsWith("HEAD ")) {
      current.headSha = line.slice("HEAD ".length).trim();
    } else if (current && line.startsWith("branch ")) {
      const ref = line.slice("branch ".length).trim();
      current.branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
    }
  }
  if (current) entries.push(current);
  return entries;
}

function parseAheadBehind(cwd: string, baseRef: string, targetRef: string): [number, number] {
  const raw = tryGitExec(cwd, ["rev-list", "--left-right", "--count", `${targetRef}...${baseRef}`]);
  if (!raw) return [0, 0];
  const parts = raw.trim().split(/\s+/u);
  return [Number(parts[0] ?? 0) || 0, Number(parts[1] ?? 0) || 0];
}

function readCommitMeta(cwd: string, ref: string): { sha: string; date: string; subject: string } {
  const raw = tryGitExec(cwd, ["log", "-1", "--format=%h\t%cs\t%s", ref]);
  if (!raw) return { sha: ref.slice(0, 10), date: "", subject: "" };
  const [sha = "", date = "", ...rest] = raw.trim().split("\t");
  return { sha, date, subject: rest.join("\t") };
}

export function auditT4Worktrees(
  repoRoot: string = defaultRepoRoot,
  requestedBaseRef?: string,
): WorktreeAuditReport {
  const baseRef = requestedBaseRef ?? resolveDefaultBaseRef(repoRoot);
  const rawWorktrees = gitExec(repoRoot, ["worktree", "list", "--porcelain"]);
  const parsed = parseWorktreeListPorcelain(rawWorktrees);

  const attachedBranches = new Set<string>();
  const worktrees: WorktreeAuditEntry[] = [];

  for (const item of parsed) {
    if (item.branch) attachedBranches.add(item.branch);
    const missing = !NodeFS.existsSync(item.path);
    const dirtyFiles = missing
      ? []
      : (tryGitExec(item.path, ["status", "--porcelain"]) ?? "")
          .split(/\r?\n/u)
          .filter((line) => line.trim().length > 0);
    const meta = readCommitMeta(repoRoot, item.headSha || "HEAD");
    const [ahead, behind] = item.headSha
      ? parseAheadBehind(repoRoot, baseRef, item.headSha)
      : [0, 0];

    worktrees.push({
      path: item.path,
      branch: item.branch,
      headSha: meta.sha,
      headSubject: meta.subject,
      headDate: meta.date,
      missing,
      dirtyFiles,
      ahead,
      behind,
    });
  }

  const unmergedRaw =
    tryGitExec(repoRoot, [
      "for-each-ref",
      "--no-merged",
      baseRef,
      "--format=%(refname:short)\t%(objectname:short)\t%(committerdate:short)\t%(subject)",
      "refs/heads/",
    ]) ?? "";

  const unmergedBranches: UnmergedBranchEntry[] = [];
  for (const line of unmergedRaw.split(/\r?\n/u)) {
    if (line.trim().length === 0) continue;
    const [branch = "", headSha = "", headDate = "", ...subjectParts] = line.split("\t");
    if (!branch || attachedBranches.has(branch)) continue;
    const [ahead] = parseAheadBehind(repoRoot, baseRef, branch);
    unmergedBranches.push({
      branch,
      headSha,
      headDate,
      headSubject: subjectParts.join("\t"),
      ahead,
    });
  }

  const stashRaw = tryGitExec(repoRoot, ["stash", "list", "--format=%gd\t%cs\t%gs"]) ?? "";
  const stashes: StashAuditEntry[] = [];
  for (const line of stashRaw.split(/\r?\n/u)) {
    if (line.trim().length === 0) continue;
    const [ref = "", date = "", ...summaryParts] = line.split("\t");
    if (!ref) continue;
    stashes.push({ ref, date, summary: summaryParts.join("\t") });
  }

  const dirtyWorktrees = worktrees.filter((entry) => entry.dirtyFiles.length > 0);
  const aheadWorktrees = worktrees.filter((entry) => entry.ahead > 0);

  return {
    baseRef,
    worktrees,
    unmergedBranches,
    stashes,
    dirtyWorktrees,
    aheadWorktrees,
  };
}

function shortenPath(targetPath: string): string {
  const home = process.env.HOME;
  if (home && targetPath.startsWith(`${home}/`)) {
    return `~/${targetPath.slice(home.length + 1)}`;
  }
  return targetPath;
}

export function formatWorktreeAuditReport(report: WorktreeAuditReport): string {
  const lines: string[] = [];
  const hasBlockingFindings =
    report.dirtyWorktrees.length > 0 ||
    report.aheadWorktrees.length > 0 ||
    report.unmergedBranches.length > 0;

  if (!hasBlockingFindings) {
    lines.push(
      `[check:t4-worktrees] OK — ${report.worktrees.length} worktree(s) clean and 0 unmerged local branch(es) ahead of ${report.baseRef}.`,
    );
  } else {
    lines.push(
      `[check:t4-worktrees] WARNING — potential unshipped work found against ${report.baseRef}:`,
    );
  }

  for (const wt of report.worktrees) {
    const label = wt.branch ?? `(detached ${wt.headSha})`;
    const flags: string[] = [];
    if (wt.missing) flags.push("missing");
    if (wt.dirtyFiles.length > 0) flags.push(`dirty:${wt.dirtyFiles.length}`);
    if (wt.ahead > 0) flags.push(`ahead:${wt.ahead}`);
    const statusTag = flags.length > 0 ? `[${flags.join(", ")}]` : "[clean]";
    lines.push(`  • ${label} ${statusTag} — ${shortenPath(wt.path)}`);
    if (wt.dirtyFiles.length > 0) {
      const preview = wt.dirtyFiles.slice(0, 6).map((file) => `      ${file}`);
      lines.push(...preview);
      if (wt.dirtyFiles.length > 6) {
        lines.push(`      ... +${wt.dirtyFiles.length - 6} more modified/untracked file(s)`);
      }
    }
    if (wt.ahead > 0) {
      lines.push(`      latest: ${wt.headSha} (${wt.headDate}) ${wt.headSubject}`);
    }
  }

  if (report.unmergedBranches.length > 0) {
    lines.push(`  Unmerged local branches without a worktree (${report.unmergedBranches.length}):`);
    for (const branch of report.unmergedBranches) {
      lines.push(
        `  • ${branch.branch} [ahead:${branch.ahead}] — ${branch.headSha} (${branch.headDate}) ${branch.headSubject}`,
      );
    }
  }

  if (report.stashes.length > 0) {
    lines.push(`  Stashes (${report.stashes.length}, informational):`);
    for (const stash of report.stashes.slice(0, 5)) {
      lines.push(`  • ${stash.ref} (${stash.date}) ${stash.summary}`);
    }
  }

  return lines.join("\n");
}

function main() {
  const args = process.argv.slice(2);
  let baseRef: string | undefined;
  let strict = false;
  let dirtyOnly = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--strict") {
      strict = true;
    } else if (arg === "--dirty-only") {
      dirtyOnly = true;
    } else if (arg === "--base" && args[i + 1]) {
      baseRef = args[i + 1]!;
      i += 1;
    } else if (arg.startsWith("--base=")) {
      baseRef = arg.slice("--base=".length);
    }
  }

  const report = auditT4Worktrees(defaultRepoRoot, baseRef);
  console.log(formatWorktreeAuditReport(report));

  if (strict) {
    const failed = dirtyOnly
      ? report.dirtyWorktrees.length > 0
      : report.dirtyWorktrees.length > 0 ||
        report.aheadWorktrees.length > 0 ||
        report.unmergedBranches.length > 0;
    if (failed) {
      process.exitCode = 1;
    }
  }
}

if (import.meta.main) {
  main();
}
