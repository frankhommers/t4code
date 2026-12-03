#!/usr/bin/env node
// Audits upstream commits, batch-applies clean commits, and partitions the rest into disjoint buckets.
// Usage: vp run t4:sync-prep -- [start..end] [--apply] [--include-clean-locked] [--commit] [--buckets=N] [--out=<dir>] [--json]
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  auditUpstreamRange,
  buildCommitPatch,
  isI18nTranslationFile,
  listCommitFiles,
  type AuditBucket,
  type CommitAudit,
  type SyncConfig,
} from "./check-t4-upstream-audit.ts";

export interface BucketableCommit {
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
  readonly files: readonly string[];
  readonly hasI18n: boolean;
  readonly hasBrandingCopy: boolean;
}

export interface DisjointBucket<T extends BucketableCommit = BucketableCommit> {
  readonly index: number;
  readonly commitCount: number;
  readonly fileCount: number;
  readonly weight: number;
  readonly lockedCommitCount: number;
  readonly lockNumbers: readonly number[];
  readonly files: readonly string[];
  readonly commits: readonly T[];
}

export interface DisjointBucketPlan<T extends BucketableCommit = BucketableCommit> {
  readonly totalCommits: number;
  readonly totalFiles: number;
  readonly componentCount: number;
  readonly buckets: readonly DisjointBucket<T>[];
}

export interface SyncPrepResult {
  readonly range: string;
  readonly startSha: string;
  readonly endSha: string;
  readonly endDate: string;
  readonly totalUpstreamCommits: number;
  readonly alreadyAbsorbed: readonly CommitAudit[];
  readonly autoSkippedRedline: readonly CommitAudit[];
  readonly i18nOnly: readonly CommitAudit[];
  readonly appliedUnlocked: readonly {
    readonly sha: string;
    readonly shortSha: string;
    readonly pr: number | null;
    readonly subject: string;
    readonly mode: "exact" | "3way";
    readonly pass: number;
  }[];
  readonly appliedCleanLocked: readonly {
    readonly sha: string;
    readonly shortSha: string;
    readonly pr: number | null;
    readonly subject: string;
    readonly locks: readonly number[];
  }[];
  readonly unlockedCommitSha: string | null;
  readonly cleanLockedCommitSha: string | null;
  readonly bucketPlan: DisjointBucketPlan<BucketableCommit>;
}

const defaultRepoRoot = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "..",
);

const AUTO_APPLY_HOLD_PATTERNS: readonly RegExp[] = [
  /^pnpm-lock\.yaml$/u,
  /^patches\//u,
  /^\.t4-upstream-sync\.json$/u,
  /^T4_CUSTOMIZATIONS\.md$/u,
];

const HEAVY_PATH_PATTERNS: readonly RegExp[] = [
  /^apps\/server\/src\/git\//u,
  /^apps\/server\/src\/vcs\//u,
  /^apps\/server\/src\/orchestration-v2\//u,
  /^apps\/server\/src\/workspace\//u,
  /^apps\/server\/src\/persistence\/Migrations/u,
];

function gitExec(repoRoot: string, args: readonly string[]): string {
  return NodeChildProcess.execFileSync("git", [...args], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
  });
}

export function filterSyncCommitFiles(
  files: readonly string[],
  redlineRegexes: readonly RegExp[],
): {
  readonly kept: string[];
  readonly skippedI18n: string[];
  readonly skippedRedline: string[];
} {
  const kept: string[] = [];
  const skippedI18n: string[] = [];
  const skippedRedline: string[] = [];
  for (const file of files) {
    if (file.startsWith(".repos/")) continue;
    if (isI18nTranslationFile(file)) {
      skippedI18n.push(file);
      continue;
    }
    if (redlineRegexes.some((rx) => rx.test(file))) {
      skippedRedline.push(file);
      continue;
    }
    kept.push(file);
  }
  return { kept, skippedI18n, skippedRedline };
}

export function shouldHoldFromAutoApply(files: readonly string[]): boolean {
  return files.some((file) => AUTO_APPLY_HOLD_PATTERNS.some((rx) => rx.test(file)));
}

export function computeCommitComplexityWeight(item: {
  readonly files: readonly string[];
  readonly locks: readonly unknown[];
}): number {
  let weight = 1;
  if (item.locks.length > 0) weight += 2;
  if (item.files.some((file) => HEAVY_PATH_PATTERNS.some((rx) => rx.test(file)))) {
    weight += 1.5;
  }
  if (item.files.length >= 6) weight += 0.5;
  return weight;
}

export function partitionCommitsIntoDisjointBuckets<T extends BucketableCommit>(
  commits: readonly T[],
  options?: {
    readonly maxBuckets?: number;
    readonly targetCommitsPerBucket?: number;
  },
): DisjointBucketPlan<T> {
  if (commits.length === 0) {
    return { totalCommits: 0, totalFiles: 0, componentCount: 0, buckets: [] };
  }

  const maxBuckets = Math.max(1, options?.maxBuckets ?? 5);
  const targetCommitsPerBucket = Math.max(1, options?.targetCommitsPerBucket ?? 15);

  const parent = commits.map((_, idx) => idx);
  const find = (x: number): number => {
    let cur = x;
    while (parent[cur] !== cur) {
      parent[cur] = parent[parent[cur]!]!;
      cur = parent[cur]!;
    }
    return cur;
  };
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  const fileOwner = new Map<string, number>();
  for (let i = 0; i < commits.length; i += 1) {
    for (const file of commits[i]!.files) {
      const prev = fileOwner.get(file);
      if (prev === undefined) fileOwner.set(file, i);
      else union(prev, i);
    }
  }

  const componentMap = new Map<number, number[]>();
  for (let i = 0; i < commits.length; i += 1) {
    const root = find(i);
    const list = componentMap.get(root);
    if (list) list.push(i);
    else componentMap.set(root, [i]);
  }

  const components = [...componentMap.values()].map((indices) => {
    const fileSet = new Set<string>();
    let weight = 0;
    for (const idx of indices) {
      const commit = commits[idx]!;
      weight += computeCommitComplexityWeight(commit);
      for (const file of commit.files) fileSet.add(file);
    }
    return { indices, fileSet, weight };
  });

  // Longest Processing Time (LPT) packing by descending complexity weight keeps buckets balanced.
  components.sort((a, b) => b.weight - a.weight || b.indices.length - a.indices.length);

  const desiredBuckets = Math.min(
    maxBuckets,
    Math.max(1, Math.ceil(commits.length / targetCommitsPerBucket)),
    components.length,
  );

  const bins = Array.from({ length: desiredBuckets }, () => ({
    indices: [] as number[],
    weight: 0,
  }));

  for (const component of components) {
    let best = bins[0]!;
    for (const bin of bins) {
      if (
        bin.weight < best.weight ||
        (bin.weight === best.weight && bin.indices.length < best.indices.length)
      ) {
        best = bin;
      }
    }
    best.indices.push(...component.indices);
    best.weight += component.weight;
  }

  const seenFiles = new Map<string, number>();
  const buckets: DisjointBucket<T>[] = bins
    .filter((bin) => bin.indices.length > 0)
    .map((bin, idx) => {
      // Preserve chronological commit order inside each bucket so stacked upstream chains apply cleanly.
      const ordered = [...bin.indices].sort((a, b) => a - b).map((i) => commits[i]!);
      const files = [...new Set(ordered.flatMap((c) => c.files))].sort();
      const lockNumbers = [...new Set(ordered.flatMap((c) => c.locks.map((l) => l.number)))].sort(
        (a, b) => a - b,
      );

      for (const file of files) {
        const existingBucket = seenFiles.get(file);
        if (existingBucket !== undefined) {
          throw new Error(
            `[t4:sync-prep] Disjointness invariant violated: '${file}' appeared in both bucket ${existingBucket} and bucket ${idx + 1}`,
          );
        }
        seenFiles.set(file, idx + 1);
      }

      return {
        index: idx + 1,
        commitCount: ordered.length,
        fileCount: files.length,
        weight: Math.round(bin.weight * 10) / 10,
        lockedCommitCount: ordered.filter((c) => c.locks.length > 0).length,
        lockNumbers,
        files,
        commits: ordered,
      };
    });

  return {
    totalCommits: commits.length,
    totalFiles: seenFiles.size,
    componentCount: components.length,
    buckets,
  };
}

export function assertSafeSyncWorktree(repoRoot: string): void {
  const branch = gitExec(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
  if (branch === "main" || branch === "master" || branch === "HEAD") {
    throw new Error(
      `[t4:sync-prep] Refusing --apply on branch '${branch}'. Create an isolated sync worktree branch first (e.g. git worktree add ../t4code-sync-YYYYMMDD -b t4/upstream-sync-YYYYMMDD main).`,
    );
  }
  const dirty = gitExec(repoRoot, ["status", "--porcelain"]).trim();
  if (dirty.length > 0) {
    throw new Error(
      `[t4:sync-prep] Refusing --apply in a dirty worktree. Commit or clean pending edits first.`,
    );
  }
}

function tryApplyPatchToIndexAndWorktree(params: {
  readonly repoRoot: string;
  readonly patch: string;
  readonly files: readonly string[];
  readonly allowThreeWay: boolean;
}): "exact" | "3way" | null {
  const { repoRoot, patch, files, allowThreeWay } = params;
  if (!patch.trim()) return null;

  const exactCheck = NodeChildProcess.spawnSync("git", ["apply", "--index", "--check", "-"], {
    cwd: repoRoot,
    input: patch,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (exactCheck.status === 0) {
    const exactApply = NodeChildProcess.spawnSync("git", ["apply", "--index", "-"], {
      cwd: repoRoot,
      input: patch,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    if (exactApply.status === 0) return "exact";
  }

  if (!allowThreeWay) return null;

  // Snapshot the staged tree before attempting --3way so any failed merge rolls back atomically
  // without discarding earlier commits staged in the same pass.
  const savedTree = gitExec(repoRoot, ["write-tree"]).trim();
  const preexistingFiles = new Set(
    files.filter((file) => NodeFS.existsSync(NodePath.join(repoRoot, file))),
  );
  const threeWay = NodeChildProcess.spawnSync("git", ["apply", "--3way", "--index", "-"], {
    cwd: repoRoot,
    input: patch,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (threeWay.status === 0) return "3way";

  // Roll back index + tracked files to savedTree and remove any newly-created files from the failed attempt.
  gitExec(repoRoot, ["read-tree", "--reset", "-u", savedTree]);
  for (const file of files) {
    if (preexistingFiles.has(file)) continue;
    const absPath = NodePath.join(repoRoot, file);
    if (NodeFS.existsSync(absPath)) {
      NodeFS.rmSync(absPath, { force: true });
    }
  }
  return null;
}

export function runSyncPrep(options: {
  readonly repoRoot?: string;
  readonly rangeArg?: string;
  readonly apply?: boolean;
  readonly includeCleanLocked?: boolean;
  readonly commit?: boolean;
  readonly maxBuckets?: number;
  readonly outDir?: string;
}): SyncPrepResult {
  const repoRoot = options.repoRoot ?? defaultRepoRoot;
  const syncConfig = JSON.parse(
    NodeFS.readFileSync(NodePath.join(repoRoot, ".t4-upstream-sync.json"), "utf8"),
  ) as SyncConfig;
  const redlineRegexes = syncConfig.redlinePathPatterns.map((p) => new RegExp(p, "iu"));

  const report = auditUpstreamRange({
    repoRoot,
    ...(options.rangeArg ? { rangeArg: options.rangeArg } : {}),
    syncConfig,
  });

  if (options.apply) {
    assertSafeSyncWorktree(repoRoot);
  }

  const alreadyAbsorbed = report.audits.filter((a) => a.bucket === "ALREADY_ABSORBED");
  const autoSkippedRedline = report.audits.filter((a) => a.bucket === "AUTO_SKIP_REDLINE");
  const i18nOnly = report.audits.filter((a) => a.bucket === "I18N_ONLY");

  const candidateAudits = report.audits.filter(
    (a) =>
      a.bucket === "CLEAN_DIRECT" ||
      a.bucket === "NEEDS_ADAPT_UNLOCKED" ||
      a.bucket === "TOUCHES_LOCK" ||
      a.bucket === "MERGE_COMMIT",
  );

  const enriched = new Map<string, BucketableCommit>();
  for (const audit of candidateAudits) {
    const rawFiles = listCommitFiles(repoRoot, audit.sha);
    const { kept } = filterSyncCommitFiles(rawFiles, redlineRegexes);
    enriched.set(audit.sha, {
      sha: audit.sha,
      shortSha: audit.shortSha,
      pr: audit.pr,
      subject: audit.subject,
      bucket: audit.bucket,
      reason: audit.reason,
      locks: audit.locks,
      files: kept,
      hasI18n: audit.hasI18n,
      hasBrandingCopy: audit.hasBrandingCopy,
    });
  }

  const appliedUnlocked: Array<{
    readonly sha: string;
    readonly shortSha: string;
    readonly pr: number | null;
    readonly subject: string;
    readonly mode: "exact" | "3way";
    readonly pass: number;
  }> = [];
  const appliedCleanLocked: Array<{
    readonly sha: string;
    readonly shortSha: string;
    readonly pr: number | null;
    readonly subject: string;
    readonly locks: readonly number[];
  }> = [];
  let unlockedCommitSha: string | null = null;
  let cleanLockedCommitSha: string | null = null;

  const appliedShas = new Set<string>();

  if (options.apply) {
    // Pass 1: iterative fixpoint over unlocked commits (exact first, then clean --3way).
    let pendingUnlocked = candidateAudits.filter(
      (a) =>
        (a.bucket === "CLEAN_DIRECT" || a.bucket === "NEEDS_ADAPT_UNLOCKED") &&
        !shouldHoldFromAutoApply(enriched.get(a.sha)!.files),
    );
    let pass = 1;
    while (pendingUnlocked.length > 0 && pass <= 4) {
      let appliedInPass = 0;
      const nextPending: CommitAudit[] = [];
      for (const audit of pendingUnlocked) {
        const item = enriched.get(audit.sha)!;
        if (item.files.length === 0) continue;
        const patch = buildCommitPatch(repoRoot, audit.sha, false, item.files);
        const mode = tryApplyPatchToIndexAndWorktree({
          repoRoot,
          patch,
          files: item.files,
          allowThreeWay: true,
        });
        if (mode !== null) {
          appliedShas.add(audit.sha);
          appliedUnlocked.push({
            sha: audit.sha,
            shortSha: audit.shortSha,
            pr: audit.pr,
            subject: audit.subject,
            mode,
            pass,
          });
          appliedInPass += 1;
        } else {
          nextPending.push(audit);
        }
      }
      pendingUnlocked = nextPending;
      if (appliedInPass === 0) break;
      pass += 1;
    }

    if (options.commit && appliedUnlocked.length > 0) {
      gitExec(repoRoot, [
        "commit",
        "-m",
        `chore(sync): batch-apply ${appliedUnlocked.length} clean unlocked upstream commits (${report.range})`,
      ]);
      unlockedCommitSha = gitExec(repoRoot, ["rev-parse", "--short=10", "HEAD"]).trim();
    }

    // Pass 2 (optional): exact-only clean apply on lock-adjacent commits that add no T3 branding copy.
    if (options.includeCleanLocked) {
      const pendingLocked = candidateAudits.filter(
        (a) =>
          a.bucket === "TOUCHES_LOCK" &&
          !a.hasBrandingCopy &&
          !shouldHoldFromAutoApply(enriched.get(a.sha)!.files),
      );
      for (const audit of pendingLocked) {
        const item = enriched.get(audit.sha)!;
        if (item.files.length === 0) continue;
        const patch = buildCommitPatch(repoRoot, audit.sha, false, item.files);
        const mode = tryApplyPatchToIndexAndWorktree({
          repoRoot,
          patch,
          files: item.files,
          allowThreeWay: false,
        });
        if (mode === "exact") {
          appliedShas.add(audit.sha);
          appliedCleanLocked.push({
            sha: audit.sha,
            shortSha: audit.shortSha,
            pr: audit.pr,
            subject: audit.subject,
            locks: item.locks.map((l) => l.number),
          });
        }
      }
      if (options.commit && appliedCleanLocked.length > 0) {
        gitExec(repoRoot, [
          "commit",
          "-m",
          `chore(sync): port ${appliedCleanLocked.length} clean lock-adjacent upstream fixes (${report.range})`,
        ]);
        cleanLockedCommitSha = gitExec(repoRoot, ["rev-parse", "--short=10", "HEAD"]).trim();
      }
    }
  }

  const remaining = candidateAudits
    .filter((a) => !appliedShas.has(a.sha))
    .map((a) => enriched.get(a.sha)!)
    .filter((item) => item.files.length > 0);

  const bucketPlan = partitionCommitsIntoDisjointBuckets(
    remaining,
    options.maxBuckets !== undefined ? { maxBuckets: options.maxBuckets } : undefined,
  );

  const result: SyncPrepResult = {
    range: report.range,
    startSha: report.startSha,
    endSha: report.endSha,
    endDate: report.endDate,
    totalUpstreamCommits: report.counts.total,
    alreadyAbsorbed,
    autoSkippedRedline,
    i18nOnly,
    appliedUnlocked,
    appliedCleanLocked,
    unlockedCommitSha,
    cleanLockedCommitSha,
    bucketPlan,
  };

  if (options.outDir) {
    NodeFS.mkdirSync(options.outDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(options.outDir, "summary.json"),
      `${JSON.stringify(result, null, 2)}\n`,
      "utf8",
    );
    for (const bucket of bucketPlan.buckets) {
      NodeFS.writeFileSync(
        NodePath.join(options.outDir, `bucket-${bucket.index}.json`),
        `${JSON.stringify(bucket, null, 2)}\n`,
        "utf8",
      );
    }
  }

  return result;
}

function main(): void {
  const args = process.argv.slice(2).filter((a) => a !== "--");
  let apply = false;
  let includeCleanLocked = false;
  let commit = false;
  let asJson = false;
  let maxBuckets: number | undefined;
  let outDir: string | undefined;
  const positional: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--apply") apply = true;
    else if (arg === "--include-clean-locked") includeCleanLocked = true;
    else if (arg === "--commit") commit = true;
    else if (arg === "--json") asJson = true;
    else if (arg.startsWith("--buckets=")) {
      maxBuckets = Number.parseInt(arg.slice("--buckets=".length), 10);
    } else if (arg === "--buckets" && args[i + 1]) {
      maxBuckets = Number.parseInt(args[++i]!, 10);
    } else if (arg.startsWith("--out=")) {
      outDir = arg.slice("--out=".length);
    } else if (arg === "--out" && args[i + 1]) {
      outDir = args[++i]!;
    } else if (arg.startsWith("-")) {
      throw new Error(`[t4:sync-prep] Unknown flag: ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  if (positional.length > 1) {
    throw new Error(`[t4:sync-prep] Unexpected extra positional args: ${positional.join(" ")}`);
  }

  const result = runSyncPrep({
    ...(positional[0] ? { rangeArg: positional[0] } : {}),
    apply,
    includeCleanLocked,
    commit,
    ...(maxBuckets !== undefined && Number.isFinite(maxBuckets) ? { maxBuckets } : {}),
    ...(outDir ? { outDir } : {}),
  });

  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  console.log(
    `[t4:sync-prep] Range: ${result.range} (${result.totalUpstreamCommits} commits; target ${result.endSha.slice(0, 10)} @ ${result.endDate})`,
  );
  console.log(
    `  • Already absorbed: ${result.alreadyAbsorbed.length} | Redline skipped: ${result.autoSkippedRedline.length} | i18n-only: ${result.i18nOnly.length}`,
  );
  if (apply) {
    console.log(
      `  • Auto-applied unlocked: ${result.appliedUnlocked.length}${result.unlockedCommitSha ? ` (commit ${result.unlockedCommitSha})` : ""}`,
    );
    if (includeCleanLocked) {
      console.log(
        `  • Auto-applied clean lock-adjacent: ${result.appliedCleanLocked.length}${result.cleanLockedCommitSha ? ` (commit ${result.cleanLockedCommitSha})` : ""}`,
      );
    }
  }
  console.log(
    `  • Remaining for parallel porting: ${result.bucketPlan.totalCommits} commits across ${result.bucketPlan.totalFiles} files (${result.bucketPlan.componentCount} connected components -> ${result.bucketPlan.buckets.length} disjoint buckets):`,
  );
  for (const bucket of result.bucketPlan.buckets) {
    const lockNote =
      bucket.lockNumbers.length > 0 ? ` | locks: #${bucket.lockNumbers.join(", #")}` : "";
    console.log(
      `    - Bucket ${bucket.index}: ${bucket.commitCount} commits, ${bucket.fileCount} files, weight ${bucket.weight}${lockNote}`,
    );
  }
  if (outDir) {
    console.log(`  • Wrote bucket plan JSONs to ${outDir}`);
  }
}

const isMain =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url);

if (isMain) {
  main();
}
