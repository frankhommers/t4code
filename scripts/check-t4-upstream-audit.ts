#!/usr/bin/env node
// Audits upstream commits against .t4-upstream-sync.json, T4 locks, redlines, and patch cleanliness (sans i18n).
// Usage: vp run check:t4-upstream-audit [start..end] [--drift] [--json]
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { matchesProtectedPath, parseT4LocksManifest, type LockEntry } from "./check-t4-locks.ts";

export interface DeferredPrEntry {
  readonly sha: string;
  readonly pr?: number;
  readonly reason: string;
}

export interface SyncConfig {
  readonly upstreamRemote: string;
  readonly upstreamBranch: string;
  readonly lastSyncedUpstreamCommit: string;
  readonly lastSyncedAt: string;
  readonly redlinePathPatterns: readonly string[];
  readonly permanentlySkippedPrs: readonly { readonly pr: number; readonly reason: string }[];
  readonly deferredPrs?: readonly DeferredPrEntry[];
}

export type AuditBucket =
  | "ALREADY_ABSORBED"
  | "AUTO_SKIP_REDLINE"
  | "CLEAN_DIRECT"
  | "I18N_ONLY"
  | "MERGE_COMMIT"
  | "NEEDS_ADAPT_UNLOCKED"
  | "TOUCHES_LOCK";

export interface CommitAudit {
  readonly sha: string;
  readonly shortSha: string;
  readonly pr: number | null;
  readonly subject: string;
  readonly bucket: AuditBucket;
  readonly reason: string | null;
  readonly locks: readonly {
    readonly number: number;
    readonly id: string;
    readonly files: string[];
  }[];
  readonly hasI18n: boolean;
  readonly hasBrandingCopy: boolean;
  readonly fileCount: number;
  readonly nonI18nFileCount: number;
  readonly applyCleanWithoutI18n: boolean;
}

export interface DeferredPrAudit {
  readonly sha: string;
  readonly pr: number | null;
  readonly reason: string;
  readonly status: "STILL_DEFERRED" | "ALREADY_ABSORBED" | "UNRESOLVED_SHA";
  readonly subject: string | null;
}

export interface AuditReport {
  readonly range: string;
  readonly startSha: string;
  readonly endSha: string;
  readonly endDate: string;
  readonly counts: {
    readonly total: number;
    readonly ALREADY_ABSORBED: number;
    readonly CLEAN_DIRECT: number;
    readonly I18N_ONLY: number;
    readonly MERGE_COMMIT: number;
    readonly NEEDS_ADAPT_UNLOCKED: number;
    readonly TOUCHES_LOCK: number;
    readonly AUTO_SKIP_REDLINE: number;
    readonly hasI18n: number;
    readonly hasBrandingCopy: number;
  };
  readonly topDriftFiles: readonly { readonly file: string; readonly failCount: number }[];
  readonly deferredAudits: readonly DeferredPrAudit[];
  readonly audits: readonly CommitAudit[];
}

const defaultRepoRoot = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "..",
);
const BRAND_ADDED_LINE = /^\+.*\bT3(?:[\s-]|%20)(?:Code|Connect)\b/mu;

export function isI18nTranslationFile(file: string): boolean {
  return /\/i18n\/translations\/[^/]+\.json$/u.test(file);
}

export function extractPrNumber(subject: string): number | null {
  const m = /\(#(\d+)\)\s*$/u.exec(subject);
  return m ? Number(m[1]!) : null;
}

function gitExec(repoRoot: string, args: readonly string[], env?: NodeJS.ProcessEnv): string {
  return NodeChildProcess.execFileSync("git", [...args], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
    ...(env ? { env } : {}),
  });
}

function splitNull(raw: string): string[] {
  return raw
    .split("\0")
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !s.startsWith(".repos/"));
}

export function parseAndResolveRange(
  repoRoot: string,
  rangeArg: string | undefined,
  syncConfig: SyncConfig,
): {
  readonly range: string;
  readonly startSha: string;
  readonly endSha: string;
  readonly endDate: string;
} {
  const defaultRange = `${syncConfig.lastSyncedUpstreamCommit}..${syncConfig.upstreamRemote}/${syncConfig.upstreamBranch}`;
  const raw = rangeArg ?? defaultRange;

  if (raw.startsWith("-")) {
    throw new Error(
      `[check:t4-upstream-audit] Invalid range '${raw}': ranges cannot start with '-'. Expected '<start>..<end>'.`,
    );
  }
  if (raw.includes("...")) {
    throw new Error(
      `[check:t4-upstream-audit] Unsupported symmetric range '${raw}'. Use two-dot '<start>..<end>'.`,
    );
  }

  const parts = raw.split("..");
  if (parts.length !== 2 || !parts[0]!.trim() || !parts[1]!.trim()) {
    throw new Error(
      `[check:t4-upstream-audit] Invalid range '${raw}'. Expected explicit '<start>..<end>' (both endpoints required).`,
    );
  }

  const resolveCommit = (ref: string): string => {
    const res = NodeChildProcess.spawnSync("git", ["rev-parse", "--verify", `${ref}^{commit}`], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    if (res.status !== 0 || !res.stdout.trim()) {
      throw new Error(
        `[check:t4-upstream-audit] Cannot resolve git ref '${ref}': ${(res.stderr || "").trim()}`,
      );
    }
    return res.stdout.trim();
  };

  const startSha = resolveCommit(parts[0]!.trim());
  const endSha = resolveCommit(parts[1]!.trim());
  const endDate = gitExec(repoRoot, ["show", "-s", "--format=%cI", endSha]).trim();
  return { range: raw, startSha, endSha, endDate };
}

function createTempHeadIndex(repoRoot: string): {
  readonly indexPath: string;
  readonly env: NodeJS.ProcessEnv;
  readonly cleanup: () => void;
} {
  const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t4-audit-index-"));
  const indexPath = NodePath.join(tmpDir, "index");
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_INDEX_FILE: indexPath };
  gitExec(repoRoot, ["read-tree", "HEAD"], env);
  return {
    indexPath,
    env,
    cleanup: () => {
      NodeFS.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

export function buildCommitPatch(
  repoRoot: string,
  sha: string,
  isRootCommit: boolean,
  nonI18nFiles: readonly string[],
): string {
  if (nonI18nFiles.length === 0) return "";
  if (isRootCommit) {
    return gitExec(repoRoot, [
      "diff-tree",
      "-p",
      "--root",
      "--binary",
      "--full-index",
      "--no-commit-id",
      sha,
      "--",
      ...nonI18nFiles,
    ]);
  }
  return gitExec(repoRoot, [
    "diff",
    "--binary",
    "--full-index",
    `${sha}^`,
    sha,
    "--",
    ...nonI18nFiles,
  ]);
}

export function listCommitFiles(repoRoot: string, sha: string): string[] {
  return splitNull(
    gitExec(repoRoot, [
      "diff-tree",
      "--no-commit-id",
      "--name-only",
      "--no-renames",
      "--root",
      "-r",
      "-z",
      sha,
    ]),
  );
}

function getCommitParents(repoRoot: string, sha: string): string[] {
  const line = gitExec(repoRoot, ["rev-list", "--parents", "-n", "1", sha]).trim();
  return line.split(/\s+/u).slice(1);
}

function checkPatchAgainstHeadIndex(
  repoRoot: string,
  indexEnv: NodeJS.ProcessEnv,
  patch: string,
  reverse: boolean,
): { readonly ok: boolean; readonly stderr: string } {
  const args = reverse
    ? ["apply", "--cached", "--reverse", "--check", "-"]
    : ["apply", "--cached", "--check", "-"];
  const res = NodeChildProcess.spawnSync("git", args, {
    cwd: repoRoot,
    env: indexEnv,
    input: patch,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return { ok: res.status === 0, stderr: res.stderr ?? "" };
}

function auditSingleCommit(params: {
  readonly repoRoot: string;
  readonly sha: string;
  readonly shortSha: string;
  readonly subject: string;
  readonly locks: readonly LockEntry[];
  readonly skippedPrMap: ReadonlyMap<number, string>;
  readonly redlineRegexes: readonly RegExp[];
  readonly headFilesDiffingEnd: ReadonlySet<string> | null;
  readonly indexEnv: NodeJS.ProcessEnv;
  readonly failingNonLockedFiles?: Map<string, number>;
}): CommitAudit {
  const { sha, shortSha, subject } = params;
  const pr = extractPrNumber(subject);
  const parents = getCommitParents(params.repoRoot, sha);
  const isMergeCommit = parents.length > 1;
  const isRootCommit = parents.length === 0;

  if (isMergeCommit) {
    return {
      sha,
      shortSha,
      pr,
      subject,
      bucket: "MERGE_COMMIT",
      reason: `merge commit (${parents.length} parents) — inspect manually`,
      locks: [],
      hasI18n: false,
      hasBrandingCopy: false,
      fileCount: 0,
      nonI18nFileCount: 0,
      applyCleanWithoutI18n: false,
    };
  }

  const files = listCommitFiles(params.repoRoot, sha);
  const hasI18n = files.some(isI18nTranslationFile);
  const nonI18nFiles = files.filter((f) => !isI18nTranslationFile(f));

  const lockHits: { number: number; id: string; files: string[] }[] = [];
  for (const lock of params.locks) {
    const matched = nonI18nFiles.filter((f) => lock.paths.some((p) => matchesProtectedPath(f, p)));
    if (matched.length > 0) {
      lockHits.push({ number: lock.number, id: lock.id, files: matched });
    }
  }

  const redlineHits = nonI18nFiles.filter((f) => params.redlineRegexes.some((rx) => rx.test(f)));
  const allRedline = nonI18nFiles.length > 0 && redlineHits.length === nonI18nFiles.length;
  const skippedReason = pr !== null ? (params.skippedPrMap.get(pr) ?? null) : null;

  const patch = buildCommitPatch(params.repoRoot, sha, isRootCommit, nonI18nFiles);
  const hasBrandingCopy = BRAND_ADDED_LINE.test(patch);

  let applyCleanWithoutI18n = false;
  let alreadyAbsorbed =
    nonI18nFiles.length > 0 &&
    params.headFilesDiffingEnd !== null &&
    nonI18nFiles.every((f) => !params.headFilesDiffingEnd!.has(f));

  if (!alreadyAbsorbed && patch.trim().length > 0) {
    const fwd = checkPatchAgainstHeadIndex(params.repoRoot, params.indexEnv, patch, false);
    applyCleanWithoutI18n = fwd.ok;
    if (!applyCleanWithoutI18n) {
      const rev = checkPatchAgainstHeadIndex(params.repoRoot, params.indexEnv, patch, true);
      alreadyAbsorbed = rev.ok;
    }
    if (
      !applyCleanWithoutI18n &&
      !alreadyAbsorbed &&
      lockHits.length === 0 &&
      !allRedline &&
      !skippedReason &&
      params.failingNonLockedFiles
    ) {
      for (const errLine of fwd.stderr.split(/\r?\n/u)) {
        const m = /^error: (?:patch failed: |)([^:]+):/u.exec(errLine.trim());
        if (m && !m[1]!.startsWith("patch ")) {
          params.failingNonLockedFiles.set(
            m[1]!,
            (params.failingNonLockedFiles.get(m[1]!) ?? 0) + 1,
          );
        }
      }
    }
  }

  let bucket: AuditBucket;
  let reason: string | null = null;
  if (skippedReason) {
    bucket = "AUTO_SKIP_REDLINE";
    reason = `permanentlySkipped PR #${pr}: ${skippedReason}`;
  } else if (nonI18nFiles.length === 0 && hasI18n) {
    bucket = "I18N_ONLY";
    reason = "i18n translation catalogs only (handled by sync:t4-i18n)";
  } else if (alreadyAbsorbed) {
    bucket = "ALREADY_ABSORBED";
  } else if (lockHits.length > 0) {
    // Evaluate locks BEFORE redline so a commit touching both a locked file and a redline file is never silently skipped.
    bucket = "TOUCHES_LOCK";
    reason = lockHits.map((l) => `#${l.number}(${l.id})`).join(", ");
  } else if (allRedline) {
    bucket = "AUTO_SKIP_REDLINE";
    reason = `redline paths only (${redlineHits.slice(0, 2).join(", ")})`;
  } else if (applyCleanWithoutI18n) {
    bucket = "CLEAN_DIRECT";
  } else {
    bucket = "NEEDS_ADAPT_UNLOCKED";
  }

  return {
    sha,
    shortSha,
    pr,
    subject,
    bucket,
    reason,
    locks: lockHits,
    hasI18n,
    hasBrandingCopy,
    fileCount: files.length,
    nonI18nFileCount: nonI18nFiles.length,
    applyCleanWithoutI18n,
  };
}

export function auditUpstreamRange(options: {
  readonly repoRoot?: string;
  readonly rangeArg?: string;
  readonly syncConfig?: SyncConfig;
  readonly locks?: readonly LockEntry[];
}): AuditReport {
  const repoRoot = options.repoRoot ?? defaultRepoRoot;
  const syncConfig =
    options.syncConfig ??
    (JSON.parse(
      NodeFS.readFileSync(NodePath.join(repoRoot, ".t4-upstream-sync.json"), "utf8"),
    ) as SyncConfig);
  const locks =
    options.locks ??
    parseT4LocksManifest(
      NodeFS.readFileSync(NodePath.join(repoRoot, "T4_CUSTOMIZATIONS.md"), "utf8"),
    );

  const { range, startSha, endSha, endDate } = parseAndResolveRange(
    repoRoot,
    options.rangeArg,
    syncConfig,
  );
  const skippedPrMap = new Map(syncConfig.permanentlySkippedPrs.map((s) => [s.pr, s.reason]));
  const redlineRegexes = syncConfig.redlinePathPatterns.map((p) => new RegExp(p, "iu"));

  const logRaw = gitExec(repoRoot, [
    "log",
    "--reverse",
    "--first-parent",
    "--format=%H%x00%h%x00%s%x1e",
    `${startSha}..${endSha}`,
  ]).trim();

  const headFilesDiffingEnd = new Set(
    splitNull(gitExec(repoRoot, ["diff", "--name-only", "--no-renames", "-z", "HEAD", endSha])),
  );

  const audits: CommitAudit[] = [];
  const failingNonLockedFiles = new Map<string, number>();
  const deferredAudits: DeferredPrAudit[] = [];

  const tempIndex = createTempHeadIndex(repoRoot);
  try {
    if (logRaw) {
      const records = logRaw
        .split("\x1e")
        .map((r) => r.trim())
        .filter(Boolean);
      for (const record of records) {
        const [sha, shortSha, subject] = record.split("\0");
        if (!sha || !shortSha || subject === undefined) continue;
        audits.push(
          auditSingleCommit({
            repoRoot,
            sha,
            shortSha,
            subject,
            locks,
            skippedPrMap,
            redlineRegexes,
            headFilesDiffingEnd,
            indexEnv: tempIndex.env,
            failingNonLockedFiles,
          }),
        );
      }
    }

    for (const deferred of syncConfig.deferredPrs ?? []) {
      const res = NodeChildProcess.spawnSync(
        "git",
        ["rev-parse", "--verify", `${deferred.sha}^{commit}`],
        { cwd: repoRoot, encoding: "utf8" },
      );
      if (res.status !== 0 || !res.stdout.trim()) {
        deferredAudits.push({
          sha: deferred.sha,
          pr: deferred.pr ?? null,
          reason: deferred.reason,
          status: "UNRESOLVED_SHA",
          subject: null,
        });
        continue;
      }
      const fullSha = res.stdout.trim();
      const subject = gitExec(repoRoot, ["show", "-s", "--format=%s", fullSha]).trim();
      const shortSha = fullSha.slice(0, 10);
      const result = auditSingleCommit({
        repoRoot,
        sha: fullSha,
        shortSha,
        subject,
        locks,
        skippedPrMap: new Map(),
        redlineRegexes,
        headFilesDiffingEnd: null,
        indexEnv: tempIndex.env,
      });
      deferredAudits.push({
        sha: shortSha,
        pr: deferred.pr ?? extractPrNumber(subject),
        reason: deferred.reason,
        status: result.bucket === "ALREADY_ABSORBED" ? "ALREADY_ABSORBED" : "STILL_DEFERRED",
        subject,
      });
    }
  } finally {
    tempIndex.cleanup();
  }

  const counts = {
    total: audits.length,
    ALREADY_ABSORBED: audits.filter((a) => a.bucket === "ALREADY_ABSORBED").length,
    CLEAN_DIRECT: audits.filter((a) => a.bucket === "CLEAN_DIRECT").length,
    I18N_ONLY: audits.filter((a) => a.bucket === "I18N_ONLY").length,
    MERGE_COMMIT: audits.filter((a) => a.bucket === "MERGE_COMMIT").length,
    NEEDS_ADAPT_UNLOCKED: audits.filter((a) => a.bucket === "NEEDS_ADAPT_UNLOCKED").length,
    TOUCHES_LOCK: audits.filter((a) => a.bucket === "TOUCHES_LOCK").length,
    AUTO_SKIP_REDLINE: audits.filter((a) => a.bucket === "AUTO_SKIP_REDLINE").length,
    hasI18n: audits.filter((a) => a.hasI18n).length,
    hasBrandingCopy: audits.filter((a) => a.hasBrandingCopy).length,
  };

  return {
    range,
    startSha,
    endSha,
    endDate,
    counts,
    topDriftFiles: [...failingNonLockedFiles.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 30)
      .map(([file, failCount]) => ({ file, failCount })),
    deferredAudits,
    audits,
  };
}

function main(): void {
  const args = process.argv.slice(2).filter((a) => a !== "--");
  const asJson = args.includes("--json");
  const showDrift = args.includes("--drift");
  const knownFlags = new Set(["--json", "--drift"]);
  const positional = args.filter((a) => !knownFlags.has(a));
  if (positional.length > 1) {
    throw new Error(
      `[check:t4-upstream-audit] Unexpected extra arguments: ${positional.join(" ")}`,
    );
  }
  const rangeArg = positional[0];

  const report = auditUpstreamRange({ rangeArg });

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  const { counts } = report;
  const pct = (n: number) => (counts.total === 0 ? "0.0" : ((n / counts.total) * 100).toFixed(1));
  console.log(
    `[check:t4-upstream-audit] Range: ${report.range} (${counts.total} commits; target ${report.endSha.slice(0, 10)} @ ${report.endDate})`,
  );
  console.log(`  • ALREADY_ABSORBED (reverse git apply OK):       ${counts.ALREADY_ABSORBED}`);
  console.log(
    `  • CLEAN_DIRECT (0 locks, git apply OK w/o i18n): ${counts.CLEAN_DIRECT} (${pct(counts.CLEAN_DIRECT)}%)`,
  );
  console.log(`  • I18N_ONLY (catalogs only -> sync:t4-i18n):     ${counts.I18N_ONLY}`);
  console.log(`  • NEEDS_ADAPT_UNLOCKED (0 locks, drift/dep):     ${counts.NEEDS_ADAPT_UNLOCKED}`);
  console.log(`  • TOUCHES_LOCK (needs locked-module review):     ${counts.TOUCHES_LOCK}`);
  console.log(`  • AUTO_SKIP_REDLINE (telemetry/marketing/skip):  ${counts.AUTO_SKIP_REDLINE}`);
  if (counts.MERGE_COMMIT > 0) {
    console.log(`  • MERGE_COMMIT (manual review):                  ${counts.MERGE_COMMIT}`);
  }
  console.log(
    `  • Metadata flags: ${counts.hasI18n} touch i18n JSON, ${counts.hasBrandingCopy} add T3 Code/Connect copy`,
  );

  const lockItems = report.audits.filter((a) => a.bucket === "TOUCHES_LOCK");
  if (lockItems.length > 0) {
    console.log(`\n=== TOUCHES_LOCK (${lockItems.length}) ===`);
    for (const item of lockItems) {
      const flags = [item.hasI18n ? "I18N" : "", item.hasBrandingCopy ? "BRAND" : ""]
        .filter(Boolean)
        .join(",");
      console.log(
        `  ${item.shortSha} | ${item.reason}${flags ? ` [${flags}]` : ""} | ${item.subject}`,
      );
    }
  }

  const redlineItems = report.audits.filter((a) => a.bucket === "AUTO_SKIP_REDLINE");
  if (redlineItems.length > 0) {
    console.log(`\n=== AUTO_SKIP_REDLINE (${redlineItems.length}) ===`);
    for (const item of redlineItems) {
      console.log(`  ${item.shortSha} | ${item.reason} | ${item.subject}`);
    }
  }

  if (report.deferredAudits.length > 0) {
    console.log(`\n=== DEFERRED PRS (${report.deferredAudits.length}) ===`);
    for (const item of report.deferredAudits) {
      const prLabel = item.pr !== null ? `#${item.pr}` : item.sha;
      console.log(`  ${item.sha} | ${item.status} | ${prLabel}: ${item.reason}`);
    }
  }

  if (showDrift && report.topDriftFiles.length > 0) {
    console.log(`\n=== TOP UNLOCKED DRIFT / CONFLICT HOTSPOTS (excluding i18n) ===`);
    for (const { file, failCount } of report.topDriftFiles.slice(0, 25)) {
      console.log(`  ${String(failCount).padStart(3)}x | ${file}`);
    }
  }
}

const isMain =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url);

if (isMain) {
  main();
}
