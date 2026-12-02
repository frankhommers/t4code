#!/usr/bin/env node
// Audits upstream commits against .t4-upstream-sync.json, T4 locks, redlines, and patch cleanliness (sans i18n).
// Usage: vp run check:t4-upstream-audit [range] [--drift] [--json]
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

interface SyncConfig {
  readonly upstreamRemote: string;
  readonly upstreamBranch: string;
  readonly lastSyncedUpstreamCommit: string;
  readonly lastSyncedAt: string;
  readonly redlinePathPatterns: readonly string[];
  readonly permanentlySkippedPrs: readonly { readonly pr: number; readonly reason: string }[];
}

interface LockEntry {
  readonly number: number;
  readonly id: string;
  readonly title: string;
  readonly paths: string[];
}

type AuditBucket =
  | "ALREADY_ABSORBED"
  | "AUTO_SKIP_REDLINE"
  | "CLEAN_DIRECT"
  | "NEEDS_ADAPT_UNLOCKED"
  | "TOUCHES_LOCK";

interface CommitAudit {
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

const repoRoot = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const GIT_OPTS = { cwd: repoRoot, encoding: "utf8" as const, maxBuffer: 128 * 1024 * 1024 };
const BRAND_ADDED_LINE = /^\+.*\bT3(?:[\s-]|%20)(?:Code|Connect)\b/mu;

function parseLocks(markdown: string): LockEntry[] {
  const entries: LockEntry[] = [];
  let current: LockEntry | null = null;
  let inPaths = false;
  for (const rawLine of markdown.split(/\r?\n/u)) {
    const line = rawLine.trim();
    const h = /^###\s+(\d+)\.\s+(.+)$/u.exec(line);
    if (h) {
      current = { number: Number(h[1]!), id: "", title: h[2]!.trim(), paths: [] };
      entries.push(current);
      inPaths = false;
      continue;
    }
    const idm = /^<!--\s*t4-lock:\s*([a-z0-9-]+)\s*-->$/u.exec(line);
    if (idm && current) {
      current.id = idm[1]!;
      continue;
    }
    if (line.startsWith("- **Protected Paths**:")) {
      inPaths = true;
      continue;
    }
    if (inPaths) {
      const pm = /^-\s+`([^`]+)`$/u.exec(line);
      if (pm && current) current.paths.push(pm[1]!);
      else if (line.startsWith("- **") || line.startsWith("### ") || line === "---")
        inPaths = false;
    }
  }
  return entries.filter((e) => e.id.length > 0 && e.paths.length > 0);
}

function isI18nTranslationFile(file: string): boolean {
  return /\/i18n\/translations\/[^/]+\.json$/u.test(file);
}

function extractPrNumber(subject: string): number | null {
  const m = /\(#(\d+)\)\s*$/u.exec(subject);
  return m ? Number(m[1]!) : null;
}

function matchesLockPath(file: string, protectedPath: string): boolean {
  return protectedPath.endsWith("/") ? file.startsWith(protectedPath) : file === protectedPath;
}

function main(): void {
  const args = process.argv.slice(2);
  const asJson = args.includes("--json");
  const showDrift = args.includes("--drift");
  const rangeArg = args.find((a) => !a.startsWith("--"));

  const syncConfig = JSON.parse(
    NodeFS.readFileSync(NodePath.join(repoRoot, ".t4-upstream-sync.json"), "utf8"),
  ) as SyncConfig;
  const locks = parseLocks(
    NodeFS.readFileSync(NodePath.join(repoRoot, "T4_CUSTOMIZATIONS.md"), "utf8"),
  );

  const range =
    rangeArg ??
    `${syncConfig.lastSyncedUpstreamCommit}..${syncConfig.upstreamRemote}/${syncConfig.upstreamBranch}`;
  const skippedPrMap = new Map(syncConfig.permanentlySkippedPrs.map((s) => [s.pr, s.reason]));
  const redlineRegexes = syncConfig.redlinePathPatterns.map((p) => new RegExp(p, "iu"));

  const logRaw = NodeChildProcess.execFileSync(
    "git",
    ["log", "--reverse", "--first-parent", "--format=%H|%h|%s", range],
    GIT_OPTS,
  ).trim();

  if (!logRaw) {
    console.log(`[check:t4-upstream-audit] 0 upstream commits in range ${range}.`);
    process.exit(0);
  }

  const endRef = range.includes("..")
    ? range.split("..").pop()!
    : `${syncConfig.upstreamRemote}/${syncConfig.upstreamBranch}`;
  const headFilesDiffingEnd = new Set(
    NodeChildProcess.execFileSync("git", ["diff", "--name-only", "HEAD", endRef], GIT_OPTS)
      .split(/\r?\n/u)
      .map((s) => s.trim())
      .filter(Boolean),
  );

  const lines = logRaw.split(/\r?\n/u).filter(Boolean);
  const audits: CommitAudit[] = [];
  const failingNonLockedFiles = new Map<string, number>();

  for (const line of lines) {
    const [sha, shortSha, ...rest] = line.split("|");
    const subject = rest.join("|");
    const pr = extractPrNumber(subject);
    const files = NodeChildProcess.execFileSync(
      "git",
      ["diff-tree", "--no-commit-id", "--name-only", "-r", sha!],
      GIT_OPTS,
    )
      .split(/\r?\n/u)
      .map((s) => s.trim())
      .filter((f) => f.length > 0 && !f.startsWith(".repos/"));

    const hasI18n = files.some(isI18nTranslationFile);
    const nonI18nFiles = files.filter((f) => !isI18nTranslationFile(f));

    const lockHits: { number: number; id: string; files: string[] }[] = [];
    for (const lock of locks) {
      const matched = nonI18nFiles.filter((f) => lock.paths.some((p) => matchesLockPath(f, p)));
      if (matched.length > 0) {
        lockHits.push({ number: lock.number, id: lock.id, files: matched });
      }
    }

    const redlineHits = nonI18nFiles.filter((f) => redlineRegexes.some((rx) => rx.test(f)));
    const allRedline = nonI18nFiles.length > 0 && redlineHits.length === nonI18nFiles.length;
    const skippedReason = pr !== null ? (skippedPrMap.get(pr) ?? null) : null;

    // Generate patch excluding i18n/translations/*.json and .repos/ to test real apply cleanliness.
    const patch =
      nonI18nFiles.length === 0
        ? ""
        : NodeChildProcess.execFileSync(
            "git",
            ["diff", `${sha!}^`, sha!, "--", ...nonI18nFiles],
            GIT_OPTS,
          );

    const hasBrandingCopy = BRAND_ADDED_LINE.test(patch);

    let applyCleanWithoutI18n = true;
    let alreadyAbsorbed =
      nonI18nFiles.length > 0 && nonI18nFiles.every((f) => !headFilesDiffingEnd.has(f));
    if (!alreadyAbsorbed && patch.trim().length > 0) {
      const check = NodeChildProcess.spawnSync("git", ["apply", "--check", "-"], {
        cwd: repoRoot,
        input: patch,
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
      });
      applyCleanWithoutI18n = check.status === 0;
      if (!applyCleanWithoutI18n) {
        const rev = NodeChildProcess.spawnSync("git", ["apply", "--reverse", "--check", "-"], {
          cwd: repoRoot,
          input: patch,
          encoding: "utf8",
          maxBuffer: 32 * 1024 * 1024,
        });
        alreadyAbsorbed = rev.status === 0;
      }
      if (
        !applyCleanWithoutI18n &&
        !alreadyAbsorbed &&
        lockHits.length === 0 &&
        !allRedline &&
        !skippedReason
      ) {
        for (const errLine of (check.stderr ?? "").split(/\r?\n/u)) {
          const m = /^error: (?:patch failed: |)([^:]+):/u.exec(errLine.trim());
          if (m && !m[1]!.startsWith("patch ")) {
            failingNonLockedFiles.set(m[1]!, (failingNonLockedFiles.get(m[1]!) ?? 0) + 1);
          }
        }
      }
    }

    let bucket: AuditBucket;
    let reason: string | null = null;
    if (skippedReason) {
      bucket = "AUTO_SKIP_REDLINE";
      reason = `permanentlySkipped PR #${pr}: ${skippedReason}`;
    } else if (
      allRedline ||
      (nonI18nFiles.length === 0 && hasI18n && /^chore\(i18n\)/u.test(subject))
    ) {
      bucket = "AUTO_SKIP_REDLINE";
      reason = allRedline
        ? `redline paths only (${redlineHits.slice(0, 2).join(", ")})`
        : "i18n-only chore handled by sync:t4-i18n";
    } else if (alreadyAbsorbed) {
      bucket = "ALREADY_ABSORBED";
    } else if (lockHits.length > 0) {
      bucket = "TOUCHES_LOCK";
      reason = lockHits.map((l) => `#${l.number}(${l.id})`).join(", ");
    } else if (applyCleanWithoutI18n) {
      bucket = "CLEAN_DIRECT";
    } else {
      bucket = "NEEDS_ADAPT_UNLOCKED";
    }

    audits.push({
      sha: sha!,
      shortSha: shortSha!,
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
    });
  }

  const counts = {
    total: audits.length,
    ALREADY_ABSORBED: audits.filter((a) => a.bucket === "ALREADY_ABSORBED").length,
    CLEAN_DIRECT: audits.filter((a) => a.bucket === "CLEAN_DIRECT").length,
    NEEDS_ADAPT_UNLOCKED: audits.filter((a) => a.bucket === "NEEDS_ADAPT_UNLOCKED").length,
    TOUCHES_LOCK: audits.filter((a) => a.bucket === "TOUCHES_LOCK").length,
    AUTO_SKIP_REDLINE: audits.filter((a) => a.bucket === "AUTO_SKIP_REDLINE").length,
    hasI18n: audits.filter((a) => a.hasI18n).length,
    hasBrandingCopy: audits.filter((a) => a.hasBrandingCopy).length,
  };

  if (asJson) {
    console.log(
      JSON.stringify(
        {
          range,
          counts,
          topDriftFiles: [...failingNonLockedFiles.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 30)
            .map(([file, failCount]) => ({ file, failCount })),
          audits,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(`[check:t4-upstream-audit] Range: ${range} (${counts.total} commits)`);
  console.log(`  • ALREADY_ABSORBED (reverse git apply OK):       ${counts.ALREADY_ABSORBED}`);
  console.log(
    `  • CLEAN_DIRECT (0 locks, git apply OK w/o i18n): ${counts.CLEAN_DIRECT} (${((counts.CLEAN_DIRECT / counts.total) * 100).toFixed(1)}%)`,
  );
  console.log(`  • NEEDS_ADAPT_UNLOCKED (0 locks, drift/dep):     ${counts.NEEDS_ADAPT_UNLOCKED}`);
  console.log(`  • TOUCHES_LOCK (needs locked-module review):     ${counts.TOUCHES_LOCK}`);
  console.log(`  • AUTO_SKIP_REDLINE (telemetry/marketing/skip):  ${counts.AUTO_SKIP_REDLINE}`);
  console.log(
    `  • Metadata flags: ${counts.hasI18n} touch i18n JSON, ${counts.hasBrandingCopy} add T3 Code/Connect copy`,
  );

  const lockItems = audits.filter((a) => a.bucket === "TOUCHES_LOCK");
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

  const redlineItems = audits.filter((a) => a.bucket === "AUTO_SKIP_REDLINE");
  if (redlineItems.length > 0) {
    console.log(`\n=== AUTO_SKIP_REDLINE (${redlineItems.length}) ===`);
    for (const item of redlineItems) {
      console.log(`  ${item.shortSha} | ${item.reason} | ${item.subject}`);
    }
  }

  if (showDrift) {
    const topDrift = [...failingNonLockedFiles.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25);
    console.log(`\n=== TOP UNLOCKED DRIFT / CONFLICT HOTSPOTS (excluding i18n) ===`);
    for (const [file, failCount] of topDrift) {
      console.log(`  ${String(failCount).padStart(3)}x | ${file}`);
    }
  }
}

main();
