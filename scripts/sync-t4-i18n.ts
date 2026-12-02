#!/usr/bin/env node
// Syncs i18n catalogs from gt generate + upstream/main with automatic T4 branding normalization.
// Usage: vp run sync:t4-i18n [--dry-run] [--ref <git-ref>] [--apps <csv>]
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export type Catalog = Record<string, unknown>;

const GENERATE: Record<string, readonly [string, ...string[]]> = {
  "apps/web": [process.execPath, "node_modules/gt/bin/main.js", "generate"],
  "apps/mobile": [process.execPath, "node_modules/gt/bin/main.js", "generate"],
  "apps/desktop": [process.execPath, "scripts/i18n-generate.mjs"],
};

// Keep in sync with scripts/check-t4-branding.ts I18N_ALLOWLIST_KEYS.
export const I18N_BRAND_ALLOWLIST_KEYS = new Set<string>([
  "34ccbdf619b83be3", // Revoke "T3 Code · …"
  "badde72b8abcf6f1", // Enable T3 Code SnapShots
  "ccf65aac5ca40975", // Check T3 Code SnapShots
]);

const T3_TO_T4_BRAND_REGEX = /\bT3([\s-]|%20)(Code|Connect)\b/gu;
const T4_TO_T3_BRAND_REGEX = /\bT4([\s-]|%20)(Code|Connect)\b/gu;

export function rewriteBrandToT4(value: unknown): unknown {
  if (typeof value === "string") {
    return value.replace(T3_TO_T4_BRAND_REGEX, "T4$1$2");
  }
  if (Array.isArray(value)) {
    return value.map((item) => rewriteBrandToT4(item));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = rewriteBrandToT4(v);
    }
    return out;
  }
  return value;
}

export function normalizeBrandToUpstream(value: unknown): string {
  const rewrite = (v: unknown): unknown => {
    if (typeof v === "string") return v.replace(T4_TO_T3_BRAND_REGEX, "T3$1$2");
    if (Array.isArray(v)) return v.map(rewrite);
    if (v !== null && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, inner] of Object.entries(v)) out[k] = rewrite(inner);
      return out;
    }
    return v;
  };
  return JSON.stringify(rewrite(value));
}

export interface MergeLocaleResult {
  readonly nextCatalog: Catalog;
  readonly addedFromUpstreamDirect: number;
  readonly addedFromUpstreamBrandMatch: number;
  readonly pruned: number;
  readonly stillMissing: readonly string[];
  readonly changed: boolean;
}

export function mergeLocaleCatalog(params: {
  readonly sourceEn: Catalog;
  readonly existingLocale: Catalog;
  readonly upstreamEn: Catalog | null;
  readonly upstreamLocale: Catalog | null;
  readonly allowlistKeys?: ReadonlySet<string>;
}): MergeLocaleResult {
  const allowlist = params.allowlistKeys ?? I18N_BRAND_ALLOWLIST_KEYS;

  // Build reverse index from upstream English serialized value -> upstream hash for brand-renamed keys.
  const upstreamKeyByNormalizedEn = new Map<string, string>();
  if (params.upstreamEn) {
    for (const [upKey, upVal] of Object.entries(params.upstreamEn)) {
      const serialized = JSON.stringify(upVal);
      if (!upstreamKeyByNormalizedEn.has(serialized)) {
        upstreamKeyByNormalizedEn.set(serialized, upKey);
      }
    }
  }

  const nextCatalog: Catalog = {};
  let addedFromUpstreamDirect = 0;
  let addedFromUpstreamBrandMatch = 0;
  const stillMissing: string[] = [];

  for (const [key, enVal] of Object.entries(params.sourceEn)) {
    if (Object.hasOwn(params.existingLocale, key)) {
      nextCatalog[key] = params.existingLocale[key];
      continue;
    }

    if (params.upstreamLocale && Object.hasOwn(params.upstreamLocale, key)) {
      const raw = params.upstreamLocale[key];
      nextCatalog[key] = allowlist.has(key) ? raw : rewriteBrandToT4(raw);
      addedFromUpstreamDirect++;
      continue;
    }

    if (params.upstreamLocale && upstreamKeyByNormalizedEn.size > 0) {
      const normalizedEn = normalizeBrandToUpstream(enVal);
      const matchedUpstreamKey = upstreamKeyByNormalizedEn.get(normalizedEn);
      if (matchedUpstreamKey && Object.hasOwn(params.upstreamLocale, matchedUpstreamKey)) {
        const raw = params.upstreamLocale[matchedUpstreamKey];
        nextCatalog[key] = allowlist.has(key) ? raw : rewriteBrandToT4(raw);
        addedFromUpstreamBrandMatch++;
        continue;
      }
    }

    stillMissing.push(key);
  }

  let pruned = 0;
  for (const oldKey of Object.keys(params.existingLocale)) {
    if (!Object.hasOwn(params.sourceEn, oldKey)) {
      pruned++;
    }
  }

  const changed = JSON.stringify(nextCatalog) !== JSON.stringify(params.existingLocale);

  return {
    nextCatalog,
    addedFromUpstreamDirect,
    addedFromUpstreamBrandMatch,
    pruned,
    stillMissing,
    changed,
  };
}

function readJsonFile(filePath: string): Catalog {
  return JSON.parse(NodeFS.readFileSync(filePath, "utf8")) as Catalog;
}

function writeJsonFile(filePath: string, data: Catalog): void {
  NodeFS.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function readGitJson(repoRoot: string, ref: string, repoRelPath: string): Catalog | null {
  const res = NodeChildProcess.spawnSync("git", ["show", `${ref}:${repoRelPath}`], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status !== 0 || !res.stdout) return null;
  try {
    return JSON.parse(res.stdout) as Catalog;
  } catch {
    return null;
  }
}

function generateSourceCatalog(
  appDir: string,
  config: {
    readonly defaultLocale: string;
    readonly files: { readonly gt: { readonly output: string } };
  },
  commandTuple: readonly [string, ...string[]],
): Catalog {
  const [command, ...args] = commandTuple;
  const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t4-i18n-sync-"));
  try {
    const tmpConfig = NodePath.join(tmp, "gt.config.json");
    NodeFS.writeFileSync(
      tmpConfig,
      JSON.stringify({ ...config, locales: [], files: { gt: { output: `${tmp}/[locale].json` } } }),
    );
    const gt = NodeChildProcess.spawnSync(command, [...args, "--config", tmpConfig], {
      cwd: appDir,
      encoding: "utf8",
    });
    if (gt.status !== 0) {
      throw new Error(`gt generate failed in ${appDir}:\n${gt.stdout}${gt.stderr}`);
    }
    return readJsonFile(NodePath.join(tmp, `${config.defaultLocale}.json`));
  } finally {
    NodeFS.rmSync(tmp, { recursive: true, force: true });
  }
}

function main(): void {
  const repoRoot = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run") || args.includes("--check");

  const refIdx = args.indexOf("--ref");
  const upstreamRef = refIdx >= 0 && args[refIdx + 1] ? args[refIdx + 1]! : "upstream/main";

  const appsIdx = args.indexOf("--apps");
  const selectedApps =
    appsIdx >= 0 && args[appsIdx + 1]
      ? args[appsIdx + 1]!.split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : Object.keys(GENERATE);

  let totalFilesChanged = 0;
  let totalDirect = 0;
  let totalBrandMatch = 0;
  let totalPruned = 0;
  const missingReport: string[] = [];

  for (const app of selectedApps) {
    const commandTuple = GENERATE[app];
    if (!commandTuple) {
      throw new Error(`Unknown app '${app}'. Expected one of: ${Object.keys(GENERATE).join(", ")}`);
    }

    const appDir = NodePath.join(repoRoot, app);
    const config = JSON.parse(
      NodeFS.readFileSync(NodePath.join(appDir, "gt.config.json"), "utf8"),
    ) as {
      readonly defaultLocale: string;
      readonly locales: readonly string[];
      readonly files: { readonly gt: { readonly output: string } };
    };

    const catalogRelDir = NodePath.join(app, NodePath.dirname(config.files.gt.output))
      .split(NodePath.sep)
      .join("/");
    const catalogAbsDir = NodePath.join(repoRoot, catalogRelDir);
    const enPath = NodePath.join(catalogAbsDir, `${config.defaultLocale}.json`);
    const existingEn = readJsonFile(enPath);
    const generatedEn = generateSourceCatalog(appDir, config, commandTuple);

    if (JSON.stringify(generatedEn) !== JSON.stringify(existingEn)) {
      totalFilesChanged++;
      if (!dryRun) writeJsonFile(enPath, generatedEn);
      console.log(
        `[sync:t4-i18n] ${dryRun ? "would update" : "updated"} ${catalogRelDir}/${config.defaultLocale}.json`,
      );
    }

    const upstreamEn = readGitJson(
      repoRoot,
      upstreamRef,
      `${catalogRelDir}/${config.defaultLocale}.json`,
    );

    for (const locale of config.locales) {
      const localeFile = NodePath.join(catalogAbsDir, `${locale}.json`);
      const existingLocale = NodeFS.existsSync(localeFile) ? readJsonFile(localeFile) : {};
      const upstreamLocale = readGitJson(repoRoot, upstreamRef, `${catalogRelDir}/${locale}.json`);

      const merged = mergeLocaleCatalog({
        sourceEn: generatedEn,
        existingLocale,
        upstreamEn,
        upstreamLocale,
      });

      totalDirect += merged.addedFromUpstreamDirect;
      totalBrandMatch += merged.addedFromUpstreamBrandMatch;
      totalPruned += merged.pruned;

      if (merged.changed) {
        totalFilesChanged++;
        if (!dryRun) writeJsonFile(localeFile, merged.nextCatalog);
        console.log(
          `[sync:t4-i18n] ${dryRun ? "would update" : "updated"} ${catalogRelDir}/${locale}.json (+${merged.addedFromUpstreamDirect} direct, +${merged.addedFromUpstreamBrandMatch} brand-matched, -${merged.pruned} pruned)`,
        );
      }

      if (merged.stillMissing.length > 0) {
        for (const key of merged.stillMissing) {
          missingReport.push(
            `${catalogRelDir}/${locale}.json missing ${key}: ${JSON.stringify(generatedEn[key])}`,
          );
        }
      }
    }
  }

  console.log(
    `[sync:t4-i18n] ${dryRun ? "DRY RUN" : "DONE"} (${upstreamRef}) — ${totalFilesChanged} file(s) ${dryRun ? "need updates" : "updated"}, +${totalDirect} direct, +${totalBrandMatch} brand-matched, -${totalPruned} pruned, ${missingReport.length} untranslated entry(ies).`,
  );

  if (missingReport.length > 0) {
    console.warn(
      `\nKeys not found in ${upstreamRef} (likely new T4-only copy needing translation):`,
    );
    for (const line of missingReport.slice(0, 40)) {
      console.warn(`  - ${line}`);
    }
    if (missingReport.length > 40) {
      console.warn(`  ... and ${missingReport.length - 40} more`);
    }
    process.exitCode = 1;
  }
}

const isMain =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url);

if (isMain) {
  main();
}
