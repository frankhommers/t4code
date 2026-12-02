#!/usr/bin/env node
// Syncs i18n catalogs from gt generate + upstream/main with automatic T4 branding normalization,
// GT re-key carry-over, 3-way upstream correction merging, ambiguity checks, and mass-prune guards.
// Usage: vp run sync:t4-i18n [--dry-run] [--check] [--allow-prune] [--ref <git-ref>] [--base <git-ref>] [--apps <csv>]
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export type Catalog = Record<string, unknown>;

const GENERATE: Record<string, readonly [string, ...string[]]> = {
  "apps/web": [process.execPath, "node_modules/gt/bin/main.js", "generate"],
  "apps/mobile": [process.execPath, "node_modules/gt/bin/main.js", "generate"],
  "apps/desktop": [process.execPath, "node_modules/gt/bin/main.js", "generate"],
};

// Keep in sync with scripts/check-t4-branding.ts I18N_ALLOWLIST_KEYS.
export const I18N_BRAND_ALLOWLIST_KEYS = new Set<string>([
  "17acf807aa38a29a", // Revoke "T3 Code · …"
  "d68983a388835743", // Enable T3 Code SnapShots
  "b699ae86604091ff", // Check T3 Code SnapShots
]);

const SIMPLE_ICU_VAR_REGEX = /\{([A-Za-z0-9_$-]+)\}/gu;

/**
 * Converts a simple GT v11 ICU interpolation string (e.g. `"Hello {name}!"`) into a GT v12 AST
 * array (`["Hello ", ["name"], "!"]`). Returns null for plain strings, non-strings, or complex
 * ICU plural/select syntax.
 */
export function convertV11SimpleIcuToV12Ast(value: unknown): readonly unknown[] | null {
  if (typeof value !== "string" || !value.includes("{")) return null;
  if (/\{[^}]*[,{]/u.test(value)) return null;
  const parts: unknown[] = [];
  let lastIndex = 0;
  let varCount = 0;
  for (const match of value.matchAll(SIMPLE_ICU_VAR_REGEX)) {
    const start = match.index ?? 0;
    if (start > lastIndex) parts.push(value.slice(lastIndex, start));
    parts.push([match[1]!]);
    lastIndex = start + match[0].length;
    varCount++;
  }
  if (varCount === 0) return null;
  if (lastIndex < value.length) parts.push(value.slice(lastIndex));
  return parts;
}

function astVariableSignature(ast: readonly unknown[]): string {
  const names = new Set<string>();
  for (const part of ast) {
    if (Array.isArray(part) && part.length === 1 && typeof part[0] === "string") {
      names.add(part[0]);
    }
  }
  return [...names].sort().join(",");
}

const T3_TO_T4_BRAND_REGEX = /\bT3([\s-]|%20)(Code|Connect)(s?)\b/gu;
const T4_TO_T3_BRAND_REGEX = /\bT4([\s-]|%20)(Code|Connect)(s?)\b/gu;

export function rewriteBrandToT4(value: unknown): unknown {
  if (typeof value === "string") {
    return value.replace(T3_TO_T4_BRAND_REGEX, "T4$1$2$3");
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
    if (typeof v === "string") return v.replace(T4_TO_T3_BRAND_REGEX, "T3$1$2$3");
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

type IndexEntry =
  | {
      readonly status: "unique";
      readonly key: string;
      readonly value: unknown;
      readonly serialized: string;
    }
  | { readonly status: "ambiguous" };

function buildUnambiguousIndex(
  enCatalog: Catalog | null | undefined,
  localeCatalog: Catalog | null | undefined,
  keyForEn: (enVal: unknown) => string,
  valueForLocale: (key: string, rawVal: unknown) => unknown,
): Map<string, IndexEntry> {
  const map = new Map<string, IndexEntry>();
  if (!enCatalog || !localeCatalog) return map;

  for (const [key, enVal] of Object.entries(enCatalog)) {
    if (!Object.hasOwn(localeCatalog, key)) continue;
    const lookupKey = keyForEn(enVal);
    const value = valueForLocale(key, localeCatalog[key]);
    const serialized = JSON.stringify(value);
    const prev = map.get(lookupKey);
    if (!prev) {
      map.set(lookupKey, { status: "unique", key, value, serialized });
    } else if (prev.status === "unique" && prev.serialized !== serialized) {
      map.set(lookupKey, { status: "ambiguous" });
    }
  }
  return map;
}

export interface MergeLocaleResult {
  readonly nextCatalog: Catalog;
  readonly carriedOverFromLocal: number;
  readonly updatedFromUpstream: number;
  readonly addedFromUpstreamDirect: number;
  readonly addedFromUpstreamBrandMatch: number;
  readonly pruned: number;
  readonly stillMissing: readonly string[];
  readonly ambiguousKeys: readonly string[];
  readonly changed: boolean;
}

export function mergeLocaleCatalog(params: {
  readonly sourceEn: Catalog;
  readonly previousEn?: Catalog | null;
  readonly existingLocale: Catalog;
  readonly baseLocale?: Catalog | null;
  readonly upstreamEn: Catalog | null;
  readonly upstreamLocale: Catalog | null;
  readonly allowlistKeys?: ReadonlySet<string>;
  /** Optional explicit `newKey -> oldKey` map for context-disambiguated GT key migrations. */
  readonly rekeyMap?: ReadonlyMap<string, string>;
}): MergeLocaleResult {
  const allowlist = params.allowlistKeys ?? I18N_BRAND_ALLOWLIST_KEYS;
  const sourceKeys = Object.keys(params.sourceEn);
  if (sourceKeys.length === 0) {
    throw new Error("Refusing to merge against an empty source English catalog (0 keys).");
  }

  const normalizeUpstreamValue = (key: string, raw: unknown) =>
    allowlist.has(key) ? raw : rewriteBrandToT4(raw);

  // Unambiguous index of existing local translations by previous English value (for GT re-key carry-over).
  const localCarryIndex = buildUnambiguousIndex(
    params.previousEn,
    params.existingLocale,
    (enVal) => JSON.stringify(enVal),
    (_key, raw) => raw,
  );

  // One-time v11 ICU -> v12 AST carry-over index for simple `{var}` strings whose placeholders match.
  const v11SimpleCarryIndex = new Map<string, IndexEntry>();
  if (params.previousEn) {
    for (const [oldKey, oldEnVal] of Object.entries(params.previousEn)) {
      if (!Object.hasOwn(params.existingLocale, oldKey)) continue;
      const enAst = convertV11SimpleIcuToV12Ast(oldEnVal);
      if (!enAst) continue;
      const locAst = convertV11SimpleIcuToV12Ast(params.existingLocale[oldKey]);
      if (!locAst || astVariableSignature(locAst) !== astVariableSignature(enAst)) continue;
      const lookupKey = JSON.stringify(enAst);
      const serialized = JSON.stringify(locAst);
      const prev = v11SimpleCarryIndex.get(lookupKey);
      if (!prev) {
        v11SimpleCarryIndex.set(lookupKey, {
          status: "unique",
          key: oldKey,
          value: locAst,
          serialized,
        });
      } else if (prev.status === "unique" && prev.serialized !== serialized) {
        v11SimpleCarryIndex.set(lookupKey, { status: "ambiguous" });
      }
    }
  }

  // Unambiguous index of upstream translations by brand-normalized English value.
  const upstreamBrandIndex = buildUnambiguousIndex(
    params.upstreamEn,
    params.upstreamLocale,
    (enVal) => JSON.stringify(enVal),
    normalizeUpstreamValue,
  );

  const nextCatalog: Catalog = {};
  let carriedOverFromLocal = 0;
  let updatedFromUpstream = 0;
  let addedFromUpstreamDirect = 0;
  let addedFromUpstreamBrandMatch = 0;
  const stillMissing: string[] = [];
  const ambiguousKeys: string[] = [];

  for (const [key, enVal] of Object.entries(params.sourceEn)) {
    if (Object.hasOwn(params.existingLocale, key)) {
      const existingVal = params.existingLocale[key];
      // Three-way merge: adopt upstream correction when T4 has not diverged from last-synced base.
      if (
        params.baseLocale &&
        Object.hasOwn(params.baseLocale, key) &&
        params.upstreamLocale &&
        Object.hasOwn(params.upstreamLocale, key)
      ) {
        const baseNorm = normalizeUpstreamValue(key, params.baseLocale[key]);
        const upNorm = normalizeUpstreamValue(key, params.upstreamLocale[key]);
        if (
          JSON.stringify(existingVal) === JSON.stringify(baseNorm) &&
          JSON.stringify(upNorm) !== JSON.stringify(baseNorm)
        ) {
          nextCatalog[key] = upNorm;
          updatedFromUpstream++;
          continue;
        }
      }
      nextCatalog[key] = existingVal;
      continue;
    }

    // Explicit context-aware rekey carry-over (preserves same-English different-context T4 wording).
    const mappedOldKey = params.rekeyMap?.get(key);
    if (mappedOldKey !== undefined && Object.hasOwn(params.existingLocale, mappedOldKey)) {
      const oldLocVal = params.existingLocale[mappedOldKey];
      const oldEnVal = params.previousEn?.[mappedOldKey];
      let carriedVal: unknown = undefined;
      if (oldEnVal !== undefined && JSON.stringify(oldEnVal) === JSON.stringify(enVal)) {
        carriedVal = oldLocVal;
      } else if (oldEnVal !== undefined) {
        const oldEnAst = convertV11SimpleIcuToV12Ast(oldEnVal);
        const oldLocAst = convertV11SimpleIcuToV12Ast(oldLocVal);
        if (
          oldEnAst &&
          oldLocAst &&
          JSON.stringify(oldEnAst) === JSON.stringify(enVal) &&
          astVariableSignature(oldLocAst) === astVariableSignature(oldEnAst)
        ) {
          carriedVal = oldLocAst;
        }
      }
      if (carriedVal !== undefined) {
        if (
          params.baseLocale &&
          Object.hasOwn(params.baseLocale, mappedOldKey) &&
          params.upstreamLocale &&
          Object.hasOwn(params.upstreamLocale, key)
        ) {
          const baseNorm = normalizeUpstreamValue(mappedOldKey, params.baseLocale[mappedOldKey]);
          if (JSON.stringify(oldLocVal) === JSON.stringify(baseNorm)) {
            nextCatalog[key] = normalizeUpstreamValue(key, params.upstreamLocale[key]);
            addedFromUpstreamDirect++;
            continue;
          }
        }
        nextCatalog[key] = carriedVal;
        carriedOverFromLocal++;
        continue;
      }
    }

    // Re-key carry-over from previous local catalog (preserves T4-only and T4-curated wording across GT hash changes).
    const localCarry = localCarryIndex.get(JSON.stringify(enVal));
    if (localCarry?.status === "unique") {
      if (
        params.baseLocale &&
        Object.hasOwn(params.baseLocale, localCarry.key) &&
        params.upstreamLocale &&
        Object.hasOwn(params.upstreamLocale, key)
      ) {
        const baseNorm = normalizeUpstreamValue(localCarry.key, params.baseLocale[localCarry.key]);
        if (JSON.stringify(localCarry.value) === JSON.stringify(baseNorm)) {
          nextCatalog[key] = normalizeUpstreamValue(key, params.upstreamLocale[key]);
          addedFromUpstreamDirect++;
          continue;
        }
      }
      nextCatalog[key] = localCarry.value;
      carriedOverFromLocal++;
      continue;
    }

    // v11 ICU -> v12 AST carry-over before upstream direct so T4-curated variable wording survives
    // a format upgrade, while unmodified entries still adopt upstream's v12 value (three-way rule).
    const v11Carry =
      v11SimpleCarryIndex.size > 0 ? v11SimpleCarryIndex.get(JSON.stringify(enVal)) : undefined;
    if (v11Carry?.status === "unique") {
      if (
        params.baseLocale &&
        Object.hasOwn(params.baseLocale, v11Carry.key) &&
        params.upstreamLocale &&
        Object.hasOwn(params.upstreamLocale, key)
      ) {
        const baseNorm = normalizeUpstreamValue(v11Carry.key, params.baseLocale[v11Carry.key]);
        if (JSON.stringify(params.existingLocale[v11Carry.key]) === JSON.stringify(baseNorm)) {
          nextCatalog[key] = normalizeUpstreamValue(key, params.upstreamLocale[key]);
          addedFromUpstreamDirect++;
          continue;
        }
      }
      nextCatalog[key] = v11Carry.value;
      carriedOverFromLocal++;
      continue;
    }

    if (params.upstreamLocale && Object.hasOwn(params.upstreamLocale, key)) {
      nextCatalog[key] = normalizeUpstreamValue(key, params.upstreamLocale[key]);
      addedFromUpstreamDirect++;
      continue;
    }

    // When the same English string had multiple distinct local translations (different GT contexts),
    // never let text-only upstreamBrandIndex silently collapse a T4-only context key onto one generic wording.
    if (localCarry?.status === "ambiguous" || v11Carry?.status === "ambiguous") {
      ambiguousKeys.push(key);
      stillMissing.push(key);
      continue;
    }

    if (upstreamBrandIndex.size > 0) {
      const normalizedEn = normalizeBrandToUpstream(enVal);
      const matched = upstreamBrandIndex.get(normalizedEn);
      if (matched?.status === "unique") {
        nextCatalog[key] = allowlist.has(key)
          ? params.upstreamLocale?.[matched.key]
          : matched.value;
        addedFromUpstreamBrandMatch++;
        continue;
      }
      if (matched?.status === "ambiguous") {
        ambiguousKeys.push(key);
        stillMissing.push(key);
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
    carriedOverFromLocal,
    updatedFromUpstream,
    addedFromUpstreamDirect,
    addedFromUpstreamBrandMatch,
    pruned,
    stillMissing,
    ambiguousKeys,
    changed,
  };
}

export function assertSafePrune(params: {
  readonly label: string;
  readonly existingCount: number;
  readonly nextCount: number;
  readonly allowPrune: boolean;
  readonly maxDropRatio?: number;
}): void {
  const maxDropRatio = params.maxDropRatio ?? 0.05;
  if (params.nextCount === 0 && params.existingCount > 0) {
    throw new Error(
      `[sync:t4-i18n] Aborting: ${params.label} dropped from ${params.existingCount} keys to 0 keys.`,
    );
  }
  if (params.allowPrune || params.existingCount < 20) return;
  const dropped = params.existingCount - params.nextCount;
  if (dropped <= 0) return;
  const ratio = dropped / params.existingCount;
  if (ratio > maxDropRatio) {
    throw new Error(
      `[sync:t4-i18n] Aborting mass prune on ${params.label}: net key count dropped from ${params.existingCount} to ${params.nextCount} (-${(ratio * 100).toFixed(1)}%, guard=${(maxDropRatio * 100).toFixed(0)}%). Re-run with --allow-prune if this deletion is intentional.`,
    );
  }
}

export function resolveGitCommit(repoRoot: string, ref: string): string {
  const res = NodeChildProcess.spawnSync("git", ["rev-parse", "--verify", `${ref}^{commit}`], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (res.status !== 0 || !res.stdout.trim()) {
    throw new Error(
      `[sync:t4-i18n] Invalid git ref '${ref}': ${(res.stderr || "cannot resolve commit").trim()}`,
    );
  }
  return res.stdout.trim();
}

export function readGitJson(
  repoRoot: string,
  commitSha: string,
  repoRelPath: string,
): Catalog | null {
  const exists = NodeChildProcess.spawnSync(
    "git",
    ["cat-file", "-e", `${commitSha}:${repoRelPath}`],
    {
      cwd: repoRoot,
      encoding: "utf8",
    },
  );
  if (exists.status !== 0) return null;

  const res = NodeChildProcess.spawnSync("git", ["show", `${commitSha}:${repoRelPath}`], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error(
      `[sync:t4-i18n] Failed reading ${commitSha}:${repoRelPath}: ${(res.stderr || "").trim()}`,
    );
  }
  try {
    return JSON.parse(res.stdout) as Catalog;
  } catch (error) {
    throw new Error(
      `[sync:t4-i18n] Invalid JSON in ${commitSha}:${repoRelPath}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

function readJsonFile(filePath: string): Catalog {
  return JSON.parse(NodeFS.readFileSync(filePath, "utf8")) as Catalog;
}

function writeJsonFile(filePath: string, data: Catalog): void {
  NodeFS.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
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
  const entryScript = args[0];
  if (entryScript && !NodeFS.existsSync(NodePath.join(appDir, entryScript))) {
    throw new Error(
      `[sync:t4-i18n] Generator entry '${entryScript}' is missing in ${appDir}. If porting GT v12 (#46460), update GENERATE and I18N_BRAND_ALLOWLIST_KEYS in scripts/sync-t4-i18n.ts.`,
    );
  }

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
    const generated = readJsonFile(NodePath.join(tmp, `${config.defaultLocale}.json`));
    if (Object.keys(generated).length === 0) {
      throw new Error(
        `[sync:t4-i18n] gt generate produced an empty catalog (0 keys) in ${appDir}.`,
      );
    }
    return generated;
  } finally {
    NodeFS.rmSync(tmp, { recursive: true, force: true });
  }
}

function parseFlagValue(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx < 0) return undefined;
  const value = args[idx + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`[sync:t4-i18n] Missing value for ${flag}`);
  }
  return value;
}

function readDefaultBaseCommit(repoRoot: string): string | null {
  const syncPath = NodePath.join(repoRoot, ".t4-upstream-sync.json");
  if (!NodeFS.existsSync(syncPath)) return null;
  try {
    const cfg = JSON.parse(NodeFS.readFileSync(syncPath, "utf8")) as {
      readonly lastSyncedUpstreamCommit?: string;
    };
    return cfg.lastSyncedUpstreamCommit ?? null;
  } catch {
    return null;
  }
}

function main(): void {
  const repoRoot = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
  const args = process.argv.slice(2);
  const checkMode = args.includes("--check");
  const dryRun = args.includes("--dry-run") || checkMode;
  const allowPrune = args.includes("--allow-prune");
  const noThreeWay = args.includes("--no-three-way");

  const upstreamRef = parseFlagValue(args, "--ref") ?? "upstream/main";
  const upstreamSha = resolveGitCommit(repoRoot, upstreamRef);

  const explicitBase = parseFlagValue(args, "--base");
  let baseSha: string | null = null;
  if (!noThreeWay) {
    const candidateBase = explicitBase ?? readDefaultBaseCommit(repoRoot);
    if (candidateBase) {
      baseSha = explicitBase
        ? resolveGitCommit(repoRoot, candidateBase)
        : (() => {
            try {
              return resolveGitCommit(repoRoot, candidateBase);
            } catch {
              return null;
            }
          })();
    }
  }

  const appsArg = parseFlagValue(args, "--apps");
  const selectedApps = appsArg
    ? appsArg
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : Object.keys(GENERATE);

  const pendingWrites: Array<{
    readonly filePath: string;
    readonly catalog: Catalog;
    readonly logLine: string;
  }> = [];
  let totalCarried = 0;
  let totalUpdated = 0;
  let totalDirect = 0;
  let totalBrandMatch = 0;
  let totalPruned = 0;
  const missingReport: string[] = [];
  const ambiguousReport: string[] = [];
  const orphanLocales: string[] = [];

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
    const existingEn = NodeFS.existsSync(enPath) ? readJsonFile(enPath) : {};
    const generatedEn = generateSourceCatalog(appDir, config, commandTuple);

    assertSafePrune({
      label: `${catalogRelDir}/${config.defaultLocale}.json`,
      existingCount: Object.keys(existingEn).length,
      nextCount: Object.keys(generatedEn).length,
      allowPrune,
    });

    if (JSON.stringify(generatedEn) !== JSON.stringify(existingEn)) {
      pendingWrites.push({
        filePath: enPath,
        catalog: generatedEn,
        logLine: `[sync:t4-i18n] ${dryRun ? "would update" : "updated"} ${catalogRelDir}/${config.defaultLocale}.json`,
      });
    }

    const upstreamEn = readGitJson(
      repoRoot,
      upstreamSha,
      `${catalogRelDir}/${config.defaultLocale}.json`,
    );

    const configuredJsonNames = new Set([
      `${config.defaultLocale}.json`,
      ...config.locales.map((l) => `${l}.json`),
    ]);
    if (NodeFS.existsSync(catalogAbsDir)) {
      for (const name of NodeFS.readdirSync(catalogAbsDir).filter((f) => f.endsWith(".json"))) {
        if (!configuredJsonNames.has(name)) {
          orphanLocales.push(`${catalogRelDir}/${name}`);
        }
      }
    }

    for (const locale of config.locales) {
      const localeFile = NodePath.join(catalogAbsDir, `${locale}.json`);
      const existingLocale = NodeFS.existsSync(localeFile) ? readJsonFile(localeFile) : {};
      const upstreamLocale = readGitJson(repoRoot, upstreamSha, `${catalogRelDir}/${locale}.json`);
      const baseLocale =
        baseSha && baseSha !== upstreamSha
          ? readGitJson(repoRoot, baseSha, `${catalogRelDir}/${locale}.json`)
          : null;

      const merged = mergeLocaleCatalog({
        sourceEn: generatedEn,
        previousEn: existingEn,
        existingLocale,
        baseLocale,
        upstreamEn,
        upstreamLocale,
      });

      assertSafePrune({
        label: `${catalogRelDir}/${locale}.json`,
        existingCount: Object.keys(existingLocale).length,
        nextCount: Object.keys(merged.nextCatalog).length,
        allowPrune,
      });

      totalCarried += merged.carriedOverFromLocal;
      totalUpdated += merged.updatedFromUpstream;
      totalDirect += merged.addedFromUpstreamDirect;
      totalBrandMatch += merged.addedFromUpstreamBrandMatch;
      totalPruned += merged.pruned;

      if (merged.changed) {
        const parts = [
          `+${merged.addedFromUpstreamDirect} direct`,
          `+${merged.addedFromUpstreamBrandMatch} brand-matched`,
          ...(merged.carriedOverFromLocal > 0 ? [`+${merged.carriedOverFromLocal} carried`] : []),
          ...(merged.updatedFromUpstream > 0 ? [`~${merged.updatedFromUpstream} updated`] : []),
          `-${merged.pruned} pruned`,
        ];
        pendingWrites.push({
          filePath: localeFile,
          catalog: merged.nextCatalog,
          logLine: `[sync:t4-i18n] ${dryRun ? "would update" : "updated"} ${catalogRelDir}/${locale}.json (${parts.join(", ")})`,
        });
      }

      const ambiguousSet = new Set(merged.ambiguousKeys);
      for (const key of merged.stillMissing) {
        const suffix = ambiguousSet.has(key) ? " [AMBIGUOUS English context]" : "";
        const line = `${catalogRelDir}/${locale}.json missing ${key}: ${JSON.stringify(generatedEn[key])}${suffix}`;
        missingReport.push(line);
        if (ambiguousSet.has(key)) ambiguousReport.push(line);
      }
    }
  }

  // Only write files after every app & locale passes validation and prune guards.
  for (const item of pendingWrites) {
    if (!dryRun) {
      writeJsonFile(item.filePath, item.catalog);
    }
    console.log(item.logLine);
  }

  if (orphanLocales.length > 0) {
    console.warn(
      `[sync:t4-i18n] WARNING — orphan locale file(s) not listed in gt.config.json: ${orphanLocales.join(", ")}`,
    );
  }

  const modeLabel = checkMode ? "CHECK" : dryRun ? "DRY RUN" : "DONE";
  console.log(
    `[sync:t4-i18n] ${modeLabel} (${upstreamRef} @ ${upstreamSha.slice(0, 10)}) — ${pendingWrites.length} file(s) ${dryRun ? "need updates" : "updated"}, +${totalDirect} direct, +${totalBrandMatch} brand-matched, +${totalCarried} carried, ~${totalUpdated} 3-way updated, -${totalPruned} pruned, ${missingReport.length} untranslated (${ambiguousReport.length} ambiguous).`,
  );

  if (missingReport.length > 0) {
    console.warn(
      `\nKeys not resolved from local carry-over or ${upstreamRef} (needing manual/disambiguated translation):`,
    );
    for (const line of missingReport.slice(0, 40)) {
      console.warn(`  - ${line}`);
    }
    if (missingReport.length > 40) {
      console.warn(`  ... and ${missingReport.length - 40} more`);
    }
    process.exitCode = 1;
  } else if (checkMode && pendingWrites.length > 0) {
    process.exitCode = 1;
  }
}

const isMain =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url);

if (isMain) {
  main();
}
