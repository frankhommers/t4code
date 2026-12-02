#!/usr/bin/env node
// Audits git changes against T4_CUSTOMIZATIONS.md, validates locked paths exist, and checks t4-overrides.css.
// Usage: vp run check:t4-locks [range] [--summary]
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

interface LockEntry {
  readonly number: number;
  readonly id: string;
  readonly title: string;
  readonly paths: string[];
}

const repoRoot = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const manifestPath = NodePath.join(repoRoot, "T4_CUSTOMIZATIONS.md");
const GIT_OPTS = { cwd: repoRoot, encoding: "utf8" as const, maxBuffer: 64 * 1024 * 1024 };

function parseManifest(markdown: string): LockEntry[] {
  const entries: LockEntry[] = [];
  let current: LockEntry | null = null;
  let inPaths = false;

  for (const rawLine of markdown.split(/\r?\n/u)) {
    const line = rawLine.trim();
    const headingMatch = /^###\s+(\d+)\.\s+(.+)$/u.exec(line);
    if (headingMatch) {
      current = {
        number: Number(headingMatch[1]!),
        id: "",
        title: headingMatch[2]!.trim(),
        paths: [],
      };
      entries.push(current);
      inPaths = false;
      continue;
    }

    const idMatch = /^<!--\s*t4-lock:\s*([a-z0-9-]+)\s*-->$/u.exec(line);
    if (idMatch && current) {
      current.id = idMatch[1]!;
      continue;
    }

    if (line.startsWith("- **Protected Paths**:")) {
      inPaths = true;
      continue;
    }

    if (inPaths) {
      const pathMatch = /^-\s+`([^`]+)`$/u.exec(line);
      if (pathMatch && current) {
        current.paths.push(pathMatch[1]!);
      } else if (line.startsWith("- **") || line.startsWith("### ") || line === "---") {
        inPaths = false;
      }
    }
  }

  return entries.filter((entry) => entry.id.length > 0 && entry.paths.length > 0);
}

function getTrackedFiles(): string[] {
  const out = NodeChildProcess.execFileSync("git", ["ls-files"], GIT_OPTS);
  return out
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith(".repos/"));
}

function getUpstreamFiles(): Set<string> | null {
  try {
    const out = NodeChildProcess.execFileSync(
      "git",
      ["ls-tree", "-r", "--name-only", "upstream/main"],
      GIT_OPTS,
    );
    return new Set(
      out
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith(".repos/")),
    );
  } catch {
    return null;
  }
}

function getChangedFiles(rangeArg: string | undefined): string[] {
  if (rangeArg) {
    const out = NodeChildProcess.execFileSync("git", ["diff", "--name-only", rangeArg], GIT_OPTS);
    return out
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean);
  }

  const staged = NodeChildProcess.execFileSync(
    "git",
    ["diff", "--cached", "--name-only"],
    GIT_OPTS,
  );
  const unstaged = NodeChildProcess.execFileSync("git", ["diff", "--name-only"], GIT_OPTS);
  return [
    ...new Set(
      [...staged.split(/\r?\n/u), ...unstaged.split(/\r?\n/u)].map((l) => l.trim()).filter(Boolean),
    ),
  ];
}

function matchesProtectedPath(changedFile: string, protectedPath: string): boolean {
  if (protectedPath.endsWith("/")) {
    return changedFile.startsWith(protectedPath);
  }
  return changedFile === protectedPath;
}

function validateInvariants(
  locks: readonly LockEntry[],
  trackedFiles: readonly string[],
): string[] {
  const errors: string[] = [];

  for (const lock of locks) {
    for (const protectedPath of lock.paths) {
      if (protectedPath.endsWith("/")) {
        const hasMatch = trackedFiles.some((file) => file.startsWith(protectedPath));
        const dirExists = NodeFS.existsSync(NodePath.join(repoRoot, protectedPath));
        if (!hasMatch && !dirExists) {
          errors.push(`Stale directory lock in #${lock.number} [${lock.id}]: ${protectedPath}`);
        }
      } else if (!NodeFS.existsSync(NodePath.join(repoRoot, protectedPath))) {
        errors.push(`Stale file lock in #${lock.number} [${lock.id}]: ${protectedPath}`);
      }
    }
  }

  const indexCssPath = NodePath.join(repoRoot, "apps/web/src/index.css");
  if (NodeFS.existsSync(indexCssPath)) {
    const indexCss = NodeFS.readFileSync(indexCssPath, "utf8");
    if (!/@import\s+["']\.\/t4-overrides\.css["'];/u.test(indexCss)) {
      errors.push(
        `Missing T4 CSS override entry: apps/web/src/index.css must contain '@import "./t4-overrides.css";'`,
      );
    }
  }

  return errors;
}

function printSummary(locks: readonly LockEntry[], trackedFiles: readonly string[]): void {
  const upstreamFiles = getUpstreamFiles();
  const uniqueFiles = new Map<string, number[]>();
  let totalRules = 0;

  for (const lock of locks) {
    for (const p of lock.paths) {
      totalRules++;
      const matched = p.endsWith("/")
        ? trackedFiles.filter((file) => file.startsWith(p))
        : NodeFS.existsSync(NodePath.join(repoRoot, p))
          ? [p]
          : [];
      for (const file of matched) {
        const nums = uniqueFiles.get(file) ?? [];
        if (!nums.includes(lock.number)) nums.push(lock.number);
        uniqueFiles.set(file, nums);
      }
    }
  }

  let t4Only = 0;
  let shared = 0;
  if (upstreamFiles) {
    for (const file of uniqueFiles.keys()) {
      if (upstreamFiles.has(file)) shared++;
      else t4Only++;
    }
  }

  console.log(
    `[check:t4-locks] Summary — ${locks.length} locked module(s), ${totalRules} path rule(s), ${uniqueFiles.size} unique file(s)` +
      (upstreamFiles
        ? ` (${t4Only} T4-only / zero-conflict, ${shared} upstream-shared / ${((shared / trackedFiles.length) * 100).toFixed(2)}% of repo)`
        : ""),
  );
}

const manifest = NodeFS.readFileSync(manifestPath, "utf8");
const locks = parseManifest(manifest);
const args = process.argv.slice(2);
const showSummary = args.includes("--summary");
const rangeArg = args.find((arg) => !arg.startsWith("--"));
const trackedFiles = getTrackedFiles();

const invariantErrors = validateInvariants(locks, trackedFiles);
if (invariantErrors.length > 0) {
  console.error(`[check:t4-locks] FAILED — ${invariantErrors.length} manifest invariant error(s):`);
  for (const error of invariantErrors) {
    console.error(`  - ${error}`);
  }
  process.exit(1);
}

if (showSummary) {
  printSummary(locks, trackedFiles);
  if (!rangeArg) process.exit(0);
}

const changedFiles = getChangedFiles(rangeArg);

const hits = new Map<LockEntry, string[]>();
for (const file of changedFiles) {
  for (const lock of locks) {
    if (lock.paths.some((protectedPath) => matchesProtectedPath(file, protectedPath))) {
      const list = hits.get(lock) ?? [];
      list.push(file);
      hits.set(lock, list);
    }
  }
}

if (hits.size === 0) {
  console.log(
    `[check:t4-locks] OK — ${changedFiles.length} changed file(s), 0 locked T4 modules touched.`,
  );
  process.exit(0);
}

console.log(
  `[check:t4-locks] WARNING — ${hits.size} locked T4 module(s) touched across ${changedFiles.length} changed file(s):`,
);
for (const [lock, files] of hits) {
  console.log(`\n  • #${lock.number} [${lock.id}] ${lock.title}`);
  for (const file of files) {
    console.log(`      - ${file}`);
  }
}
console.log(
  `\nReview T4_CUSTOMIZATIONS.md invariants before merging/releasing. Never silently overwrite locked T4 features.`,
);
