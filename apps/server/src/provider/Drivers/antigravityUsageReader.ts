// @effect-diagnostics-next-line nodeBuiltinImport:off - Effect's File.Info has no ctime, which the cache fingerprint needs.
import * as NodeFSP from "node:fs/promises";
import { pipe } from "effect/Function";

import type { UsageRecord } from "@t3tools/provider-core/server/usage";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

type FieldValue = number | bigint | Uint8Array;
type Fields = Map<number, FieldValue[]>;

function fields(bytes: Uint8Array): Fields {
  let offset = 0;
  const result: Fields = new Map();
  const varint = () => {
    let value = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      const byte = bytes[offset++];
      if (byte === undefined || (shift === 63n && byte > 1)) {
        throw new Error("Invalid Antigravity protobuf varint");
      }
      value |= BigInt(byte & 127) << shift;
      if (byte < 128) {
        return value > BigInt(Number.MAX_SAFE_INTEGER) ? value : Number(value);
      }
    }
    throw new Error("Invalid Antigravity protobuf varint");
  };
  while (offset < bytes.length) {
    const tag = varint();
    if (typeof tag !== "number") throw new Error("Invalid protobuf field");
    const number = Math.floor(tag / 8);
    const wire = tag % 8;
    if (number === 0) throw new Error("Invalid protobuf field");
    let value: FieldValue;
    if (wire === 0) {
      value = varint();
    } else if (wire === 1 || wire === 5 || wire === 2) {
      const length = wire === 2 ? varint() : wire === 1 ? 8 : 4;
      if (typeof length !== "number") throw new Error("Invalid protobuf field length");
      if (length > bytes.length - offset) throw new Error("Truncated protobuf field");
      value = bytes.subarray(offset, offset + length);
      offset += length;
      if (wire !== 2) continue;
    } else {
      throw new Error("Unsupported protobuf wire type");
    }
    const entries = result.get(number) ?? [];
    entries.push(value);
    result.set(number, entries);
  }
  return result;
}

const numberAt = (value: Fields, key: number) => {
  const entry = value.get(key)?.[0];
  return typeof entry === "number" ? entry : 0;
};
const bytesAt = (value: Fields, key: number) => {
  const entry = value.get(key)?.[0];
  return entry instanceof Uint8Array ? entry : undefined;
};
const nested = (value: Fields, key: number) => {
  const bytes = bytesAt(value, key);
  return bytes === undefined ? new Map<number, FieldValue[]>() : fields(bytes);
};
const textAt = (value: Fields, key: number) => {
  const bytes = bytesAt(value, key);
  return bytes === undefined ? "" : new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim();
};
const timestamp = (value: Fields) => {
  const seconds = numberAt(value, 1);
  return seconds > 0 ? seconds * 1000 + Math.floor(numberAt(value, 2) / 1_000_000) : null;
};

// Offline fallback for records without names. New names are learned from the scanned metadata.
// Cross-checked against ccusage's Antigravity parser and mrexodia/agent-cost-dashboard.
const MODEL_IDS: Record<number, string> = {
  246: "gemini-2.5-pro",
  312: "gemini-2.5-flash",
  313: "gemini-2.5-flash-thinking",
  329: "gemini-2.5-flash-thinking",
  330: "gemini-2.5-flash-lite",
  281: "claude-sonnet-4",
  282: "claude-sonnet-4",
  290: "claude-opus-4",
  291: "claude-opus-4",
  333: "claude-sonnet-4-5",
  334: "claude-sonnet-4-5",
  340: "claude-haiku-4-5",
  341: "claude-haiku-4-5",
  342: "gpt-oss-120b-medium",
  1026: "claude-opus-4-6",
  1035: "claude-sonnet-4-6",
  1016: "gemini-3.1-pro",
  1036: "gemini-3.1-pro",
  1037: "gemini-3.1-pro",
  1018: "gemini-3-flash-preview",
  1084: "gemini-3-flash-preview",
  1047: "gemini-3-flash-preview",
  1020: "gemini-3.5-flash-medium",
  1021: "gemini-3.1-flash-image",
  1050: "gemini-3.1-flash-lite",
  1071: "gemini-3.6-flash-high",
  1072: "gemini-3.6-flash-medium",
  1073: "gemini-3.6-flash-low",
  1132: "gemini-3.5-flash-high",
  1133: "gemini-3.5-flash-high",
  1187: "gemini-3.5-flash-extra-low",
  1196: "gemini-3.6-flash",
  1266: "gemini-3.6-flash",
  1298: "gemini-3.7-flash-high",
  1299: "gemini-3.7-flash-medium",
  1300: "gemini-3.7-flash-low",
  1301: "gemini-3.7-flash-tiered",
  1318: "gemini-3.8-flash-high",
  1319: "gemini-3.8-flash-medium",
  1320: "gemini-3.8-flash-low",
  1322: "gemini-3.8-flash-tiered",
  1402: "claude-opus-5-5",
  1417: "gemini-4-argon",
  1418: "gemini-4-argon",
  1419: "gemini-4-argon",
  1427: "gemini-4-carbon",
  1437: "gemini-4-carbon",
  1525: "gemini-4-hydrogen",
  1526: "gemini-4-hydrogen",
  1527: "gemini-4-hydrogen",
  1532: "gemini-4-neon",
  1533: "gemini-4-neon",
  1535: "gemini-4-neon",
  1537: "gemini-pro-orchestrator-neon",
  1667: "gemini-pro-orchestrator",
  1669: "gemini-4-hydrogen-orchestrator",
  1681: "gemini-pro-orchestrator-argon",
};

// Effort and routing variants share the base model's price.
export const antigravityRateModel = (model: string) => {
  const base = model.replace(
    /-(?:extra-low|low|medium|high|xhigh|tiered|control|thinking|agent|orchestrator|trial|n|r)$/,
    "",
  );
  return /^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(model)
    ? "gemini-3.5-flash"
    : model === "gemini-3.7-flash-safety-le"
      ? "gemini-3.7-flash"
      : model === "gemini-pro-orchestrator-neon"
        ? "gemini-4-neon"
        : model === "gemini-pro-orchestrator-argon" || model === "gemini-pro-orchestrator-g1-pro"
          ? "gemini-4-argon"
          : model === "gemini-pro-orchestrator"
            ? "gemini-4-carbon"
            : base === "gemini-3-flash"
              ? "gemini-3-flash-preview"
              : base;
};

function withRateModel(record: UsageRecord): UsageRecord {
  const rateModel = antigravityRateModel(record.model);
  return rateModel === record.model ? record : { ...record, rateModel };
}

function modelName(name: string): string {
  if (name) {
    const normalized = name
      .toLowerCase()
      .replace(/\s*\(([^)]*)\)\s*$/, "-$1")
      .replace(/\s+/g, "-");
    if (normalized.startsWith("claude-")) {
      return normalized
        .replace(/^claude-(\d+(?:\.\d+)?)-(sonnet|opus|haiku)/, "claude-$2-$1")
        .replaceAll(".", "-");
    }
    return normalized;
  }
  return "";
}

function isConcreteModel(model: string): boolean {
  return (
    /^(?:gemini-\d|claude-(?:sonnet|opus|haiku)-\d|gpt-)/.test(model) &&
    !/^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(model)
  );
}

function rememberModel(models: Map<number, string | null>, id: number, model: string | null) {
  const previous = models.get(id);
  if (previous === undefined) models.set(id, model);
  else if (
    previous !== model &&
    (previous === null ||
      model === null ||
      antigravityRateModel(previous) !== antigravityRateModel(model))
  )
    models.set(id, null);
}

interface Metadata {
  model: string;
  modelId: number;
  timestampMs: number | null;
  usages: Fields[];
}

function metadata(bytes: Uint8Array, step: boolean): Metadata {
  const root = fields(bytes);
  if (!step && bytesAt(root, 1) === undefined) {
    throw new Error("Missing Antigravity generation metadata");
  }
  const data = step ? root : nested(root, 1);
  const model = step ? nested(data, 24) : data;
  const usage = bytesAt(data, step ? 9 : 4);
  // Copy the usage bytes: subarrays kept in usages would hold each row's whole blob alive.
  const primaryUsage = usage === undefined ? undefined : fields(usage.slice());
  const usages = primaryUsage === undefined ? [] : [primaryUsage];
  for (const retry of data.get(step ? 28 : 17) ?? []) {
    if (!(retry instanceof Uint8Array)) throw new Error("Invalid retry metadata");
    const retryUsage = bytesAt(fields(retry), 2);
    if (retryUsage !== undefined) usages.push(fields(retryUsage.slice()));
  }
  const names = [textAt(model, step ? 12 : 19), textAt(model, step ? 8 : 21)].map(modelName);
  return {
    model:
      names.find(isConcreteModel) ?? names.find((name) => name && !/^model[_-]/.test(name)) ?? "",
    modelId:
      numberAt(model, step ? 1 : 3) || (primaryUsage === undefined ? 0 : numberAt(primaryUsage, 1)),
    timestampMs: step
      ? (timestamp(nested(data, 8)) ?? timestamp(nested(data, 1)))
      : timestamp(nested(nested(data, 9), 4)),
    usages,
  };
}

function blob(value: unknown): Uint8Array {
  if (!(value instanceof Uint8Array)) throw new Error("Invalid Antigravity metadata blob");
  return value;
}

interface UsageCandidate {
  record: UsageRecord;
  modelId: number;
  modelQuality: number;
  keys: readonly string[];
  timestampQuality: number;
}

class AntigravityDatabaseDecodeError extends Schema.TaggedError<AntigravityDatabaseDecodeError>()(
  "AntigravityDatabaseDecodeError",
  { path: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Antigravity usage could not be decoded from ${this.path}.`;
  }
}

/** Generation rows can hold megabytes of context; read one at a time to bound blocking statement.all(). */
const GENERATION_PAGE_ROWS = 1;
const STEP_PAGE_ROWS = 64;

const readDatabase = Effect.fn("readDatabase")(function* (
  path: string,
  sessionId: string,
  fallbackTimestamp: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const decode = <A>(evaluate: () => A) =>
    Effect.try({
      try: evaluate,
      catch: (cause) => new AntigravityDatabaseDecodeError({ path, cause }),
    });
  yield* sql.unsafe("PRAGMA busy_timeout = 100");
  return yield* Effect.gen(function* () {
    const tables = new Set(
      (yield* sql.unsafe<{ readonly name: unknown }>(
        "SELECT name FROM sqlite_master WHERE type = 'table'",
      )).map((row) => row.name),
    );
    // Not a conversation store, e.g. agy's conversation_summaries.db index.
    if (!tables.has("gen_metadata") && !tables.has("steps")) return null;
    // Seek by rowid regardless of indexes; idx normally aliases rowid, but sort for layouts where it does not.
    const readMetadata = Effect.fnUntraced(function* (
      query: string,
      pageRows: number,
      step: boolean,
    ) {
      const entries: Array<{ idx: number; entry: Metadata }> = [];
      let after = -Infinity;
      while (true) {
        const rows = yield* sql
          .unsafe<{
            readonly row_id: number;
            readonly idx: unknown;
            readonly data: unknown;
          }>(query, [after, pageRows])
          .pipe(Effect.withTracerEnabled(false));
        for (const row of rows) {
          // Filter outside SQL to bound scans to one page, including rows without metadata.
          if (step && row.data === null) continue;
          const idx = row.idx;
          if (typeof idx !== "number") {
            return yield* new AntigravityDatabaseDecodeError({ path });
          }
          entries.push({ idx, entry: yield* decode(() => metadata(blob(row.data), step)) });
        }
        if (rows.length < pageRows) break;
        after = rows[rows.length - 1]!.row_id;
        yield* Effect.yieldNow;
      }
      return entries.sort((a, b) => a.idx - b.idx);
    });
    const generations = tables.has("gen_metadata")
      ? yield* readMetadata(
          "SELECT rowid AS row_id, idx, data FROM gen_metadata WHERE rowid > ? ORDER BY rowid LIMIT ?",
          GENERATION_PAGE_ROWS,
          false,
        )
      : [];
    let trajectoryTimestamp: number | null = null;
    if (tables.has("trajectory_metadata_blob")) {
      for (const row of yield* sql.unsafe<{ readonly data: unknown }>(
        "SELECT data FROM trajectory_metadata_blob",
      )) {
        trajectoryTimestamp ??= yield* decode(() =>
          pipe(blob(row.data), fields, (message) => nested(message, 2), timestamp),
        );
      }
    }
    const steps = tables.has("steps")
      ? yield* readMetadata(
          "SELECT rowid AS row_id, idx, metadata AS data FROM steps WHERE rowid > ? ORDER BY rowid LIMIT ?",
          STEP_PAGE_ROWS,
          true,
        )
      : [];
    return yield* decode(() => {
      const models = new Map<number, string | null>();
      for (const { entry } of [...generations, ...steps]) {
        if (entry.modelId > 0 && isConcreteModel(entry.model))
          rememberModel(models, entry.modelId, entry.model);
      }
      return {
        candidates: usageCandidates(
          sessionId,
          generations,
          steps,
          trajectoryTimestamp,
          fallbackTimestamp,
        ),
        models,
      };
    });
  }).pipe(sql.withTransaction);
});

function usageCandidates(
  sessionId: string,
  generations: ReadonlyArray<{ idx: number; entry: Metadata }>,
  steps: ReadonlyArray<{ idx: number; entry: Metadata }>,
  trajectoryTimestamp: number | null,
  fallbackTimestamp: number,
): UsageCandidate[] {
  const records: UsageCandidate[] = [];
  const generationModels = new Map(generations.map(({ idx, entry }) => [idx, entry]));
  for (const [source, entries] of [
    ["step", steps],
    ["generation", generations],
  ] as const) {
    for (const [index, { idx, entry }] of entries.entries()) {
      for (const [usageIndex, usage] of entry.usages.entries()) {
        const modelId = numberAt(usage, 1) || entry.modelId;
        const generation = source === "step" ? generationModels.get(idx) : undefined;
        // A retry can use a different model than its enclosing generation or step.
        const matches = (metadata: Metadata) => modelId === 0 || metadata.modelId === modelId;
        const model =
          matches(entry) && entry.model
            ? entry.model
            : generation && matches(generation)
              ? generation.model
              : "";
        const outputTokens = Math.max(numberAt(usage, 3), numberAt(usage, 9) + numberAt(usage, 10));
        const totals = {
          uncachedInputTokens: numberAt(usage, 2),
          cachedInputTokens: numberAt(usage, 5),
          cacheCreationTokens: numberAt(usage, 4),
          outputTokens,
          reasoningTokens: Math.min(outputTokens, numberAt(usage, 9)),
        };
        if (
          totals.uncachedInputTokens +
            totals.cachedInputTokens +
            totals.cacheCreationTokens +
            outputTokens ===
          0
        )
          continue;
        const keys = ([11, 12, 7] as const).flatMap((key) => {
          const id = textAt(usage, key);
          return id ? [`antigravity:${key}:${id}`] : [];
        });
        const record: UsageRecord = {
          provider: "antigravity",
          sessionId,
          timestampMs: entry.timestampMs ?? trajectoryTimestamp ?? fallbackTimestamp,
          model,
          totals,
          reportedCostUsd: null,
          speed: "standard",
          dedupeKey: keys[0] ?? `antigravity:${sessionId}:${source}:${index}:${usageIndex}`,
        };
        records.push({
          record,
          modelId,
          modelQuality: isConcreteModel(model) ? 4 : model ? 1 : 0,
          keys,
          timestampQuality: entry.timestampMs !== null ? 2 : trajectoryTimestamp !== null ? 1 : 0,
        });
      }
    }
  }
  return records;
}

export interface CachedDatabase {
  readonly fingerprint: string;
  readonly data: Effect.Success<ReturnType<typeof readDatabase>>;
}

export type AntigravityUsageCache = Map<string, CachedDatabase>;

/** Fingerprint canonical DB/WAL paths by size, mtime and ctime; WAL holds new rows, and ctime catches restored mtimes. */
export const makeAntigravityUsageCache = (): AntigravityUsageCache => new Map();

export const ANTIGRAVITY_USAGE_CACHE_FILE_NAME = "usage-antigravity-cache-v1.json";
const ANTIGRAVITY_USAGE_CACHE_VERSION = 1 as const;
const ANTIGRAVITY_READ_CONCURRENCY = 8;

interface StatPart {
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
}

const formatStatPart = (part: StatPart | null) =>
  part === null ? "-" : `${part.size}:${part.mtimeMs}:${part.ctimeMs}`;

const sameFileContentMeta = (a: StatPart | null, b: StatPart | null) =>
  a === null ? b === null : b !== null && a.size === b.size && a.mtimeMs === b.mtimeMs;

const statPartOf = (file: string) =>
  Effect.tryPromise({
    try: () => NodeFSP.stat(file),
    catch: (cause) => new AntigravityDatabaseDecodeError({ path: file, cause }),
  }).pipe(
    Effect.map((stat): StatPart => ({
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
    })),
  );

type SerializedAntigravityCandidate = readonly [
  timestampMs: number,
  modelIndex: number,
  sessionIndex: number,
  uncachedInputTokens: number,
  cachedInputTokens: number,
  cacheCreationTokens: number,
  outputTokens: number,
  reasoningTokens: number,
  dedupeKey: string | null,
  modelId: number,
  modelQuality: number,
  timestampQuality: number,
  keys: readonly string[],
];

interface SerializedAntigravityDatabase {
  readonly f: string;
  readonly d: null | {
    readonly m: readonly (readonly [number, string | null])[];
    readonly c: readonly SerializedAntigravityCandidate[];
  };
}

interface SerializedAntigravityCache {
  readonly version: number;
  readonly models: readonly string[];
  readonly sessions: readonly string[];
  readonly files: Readonly<Record<string, SerializedAntigravityDatabase>>;
}

export function encodeAntigravityUsageCache(cache: AntigravityUsageCache): Iterable<string> {
  const entries = [...cache];
  function* encode() {
    const models: string[] = [];
    const sessions: string[] = [];
    const modelIndex = new Map<string, number>();
    const sessionIndex = new Map<string, number>();
    const intern = (table: string[], index: Map<string, number>, value: string) => {
      const existing = index.get(value);
      if (existing !== undefined) return existing;
      const next = table.length;
      table.push(value);
      index.set(value, next);
      return next;
    };
    yield '{"files":{';
    let first = true;
    for (const [filePath, entry] of entries) {
      const serialized: SerializedAntigravityDatabase = {
        f: entry.fingerprint,
        d:
          entry.data === null
            ? null
            : {
                m: [...entry.data.models.entries()],
                c: entry.data.candidates.map((candidate) => [
                  candidate.record.timestampMs,
                  intern(models, modelIndex, candidate.record.model),
                  intern(sessions, sessionIndex, candidate.record.sessionId),
                  candidate.record.totals.uncachedInputTokens,
                  candidate.record.totals.cachedInputTokens,
                  candidate.record.totals.cacheCreationTokens,
                  candidate.record.totals.outputTokens,
                  candidate.record.totals.reasoningTokens,
                  candidate.record.dedupeKey,
                  candidate.modelId,
                  candidate.modelQuality,
                  candidate.timestampQuality,
                  candidate.keys,
                ]),
              },
      };
      yield `${first ? "" : ","}${JSON.stringify(filePath)}:${JSON.stringify(serialized)}`;
      first = false;
    }
    const tail = JSON.stringify({
      version: ANTIGRAVITY_USAGE_CACHE_VERSION,
      models,
      sessions,
    });
    yield `},${tail.slice(1)}`;
  }
  return encode();
}

export function decodeAntigravityUsageCache(document: unknown): AntigravityUsageCache {
  const cache: AntigravityUsageCache = new Map();
  if (typeof document !== "object" || document === null) return cache;
  const root = document as Partial<SerializedAntigravityCache>;
  if (root.version !== ANTIGRAVITY_USAGE_CACHE_VERSION) return cache;
  if (!Array.isArray(root.models) || !Array.isArray(root.sessions)) return cache;
  if (typeof root.files !== "object" || root.files === null) return cache;
  if (!root.models.every((value) => typeof value === "string")) return cache;
  if (!root.sessions.every((value) => typeof value === "string")) return cache;
  const models = root.models as readonly string[];
  const sessions = root.sessions as readonly string[];

  for (const [filePath, raw] of Object.entries(root.files)) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as Partial<SerializedAntigravityDatabase>;
    if (typeof entry.f !== "string") continue;
    if (entry.d === null) {
      cache.set(filePath, { fingerprint: entry.f, data: null });
      continue;
    }
    if (typeof entry.d !== "object" || entry.d === undefined) continue;
    if (!Array.isArray(entry.d.m) || !Array.isArray(entry.d.c)) continue;
    const decodedModels = new Map<number, string | null>();
    let valid = true;
    for (const pair of entry.d.m) {
      if (
        !Array.isArray(pair) ||
        pair.length !== 2 ||
        typeof pair[0] !== "number" ||
        !Number.isFinite(pair[0]) ||
        (pair[1] !== null && typeof pair[1] !== "string")
      ) {
        valid = false;
        break;
      }
      decodedModels.set(pair[0], pair[1]);
    }
    if (!valid) continue;
    const candidates: UsageCandidate[] = [];
    for (const row of entry.d.c) {
      if (!Array.isArray(row) || row.length < 13) {
        valid = false;
        break;
      }
      const [
        timestampMs,
        modelIdx,
        sessionIdx,
        uncached,
        cached,
        cacheCreation,
        output,
        reasoning,
        dedupeKey,
        modelId,
        modelQuality,
        timestampQuality,
        keys,
      ] = row as SerializedAntigravityCandidate;
      const model = typeof modelIdx === "number" ? models[modelIdx] : undefined;
      const sessionId = typeof sessionIdx === "number" ? sessions[sessionIdx] : undefined;
      if (
        typeof timestampMs !== "number" ||
        !Number.isFinite(timestampMs) ||
        model === undefined ||
        sessionId === undefined ||
        !Number.isFinite(uncached) ||
        !Number.isFinite(cached) ||
        !Number.isFinite(cacheCreation) ||
        !Number.isFinite(output) ||
        !Number.isFinite(reasoning) ||
        (dedupeKey !== null && typeof dedupeKey !== "string") ||
        typeof modelId !== "number" ||
        !Number.isFinite(modelId) ||
        typeof modelQuality !== "number" ||
        !Number.isFinite(modelQuality) ||
        typeof timestampQuality !== "number" ||
        !Number.isFinite(timestampQuality) ||
        !Array.isArray(keys) ||
        !keys.every((key) => typeof key === "string")
      ) {
        valid = false;
        break;
      }
      candidates.push({
        record: {
          provider: "antigravity",
          sessionId,
          timestampMs,
          model,
          totals: {
            uncachedInputTokens: uncached,
            cachedInputTokens: cached,
            cacheCreationTokens: cacheCreation,
            outputTokens: output,
            reasoningTokens: reasoning,
          },
          reportedCostUsd: null,
          speed: "standard",
          dedupeKey,
        },
        modelId,
        modelQuality,
        keys,
        timestampQuality,
      });
    }
    if (!valid) continue;
    cache.set(filePath, {
      fingerprint: entry.f,
      data: { candidates, models: decodedModels },
    });
  }
  return cache;
}

interface ResolvedMergedSnapshot {
  readonly key: string;
  readonly files: ReadonlyArray<{ readonly root: string; readonly path: string }>;
  readonly records: ReadonlyArray<{ readonly fileIndex: number; readonly record: UsageRecord }>;
}

const mergedSnapshotByCache = new WeakMap<AntigravityUsageCache, ResolvedMergedSnapshot>();
const cacheMutationVersion = new WeakMap<AntigravityUsageCache, number>();

export const antigravityUsageCacheVersion = (cache: AntigravityUsageCache): number =>
  cacheMutationVersion.get(cache) ?? 0;

const bumpCacheVersion = (cache: AntigravityUsageCache) => {
  cacheMutationVersion.set(cache, (cacheMutationVersion.get(cache) ?? 0) + 1);
};

interface PendingDatabase {
  readonly root: string;
  readonly path: string;
  readonly fingerprint: string;
  readonly data: NonNullable<CachedDatabase["data"]>;
}

const materializeAntigravityFiles = Effect.fnUntraced(function* (
  pending: ReadonlyArray<PendingDatabase>,
  sinceMs: number,
  cache?: AntigravityUsageCache,
) {
  const snapshotKey =
    cache === undefined
      ? null
      : pending.map((entry) => `${entry.root}\0${entry.path}\0${entry.fingerprint}`).join("\n");
  const cachedSnapshot = snapshotKey === null ? undefined : mergedSnapshotByCache.get(cache!);

  let snapshot: ResolvedMergedSnapshot;
  if (cachedSnapshot !== undefined && cachedSnapshot.key === snapshotKey) {
    snapshot = cachedSnapshot;
  } else {
    const models = new Map<number, string | null>();
    for (const { data } of pending) {
      for (const [id, model] of data.models) {
        rememberModel(models, id, model);
      }
    }
    const identities = new Map<string, number>();
    const groups: Array<
      UsageCandidate & { parent: number; size: number; owner: number; fileIndex: number }
    > = [];
    const find = (index: number): number => {
      let root = index;
      while (groups[root]!.parent !== root) root = groups[root]!.parent;
      while (index !== root) {
        const parent = groups[index]!.parent;
        groups[index]!.parent = root;
        index = parent;
      }
      return root;
    };
    const merge = (left: number, right: number): number => {
      let a = find(left);
      let b = find(right);
      if (a === b) return a;
      if (groups[a]!.size < groups[b]!.size) [a, b] = [b, a];
      const target = groups[a]!;
      const source = groups[b]!;
      const first = target.owner < source.owner ? target : source;
      const bestModel =
        source.modelQuality === target.modelQuality
          ? first
          : source.modelQuality > target.modelQuality
            ? source
            : target;
      const bestTime =
        source.timestampQuality > target.timestampQuality ||
        (source.timestampQuality === target.timestampQuality &&
          source.record.timestampMs < target.record.timestampMs)
          ? source
          : target;
      const x = target.record.totals;
      const y = source.record.totals;
      target.record = {
        ...first.record,
        model: bestModel.record.model,
        timestampMs: bestTime.record.timestampMs,
        totals: {
          uncachedInputTokens: Math.max(x.uncachedInputTokens, y.uncachedInputTokens),
          cachedInputTokens: Math.max(x.cachedInputTokens, y.cachedInputTokens),
          cacheCreationTokens: Math.max(x.cacheCreationTokens, y.cacheCreationTokens),
          outputTokens: Math.max(x.outputTokens, y.outputTokens),
          reasoningTokens: Math.max(x.reasoningTokens, y.reasoningTokens),
        },
      };
      target.timestampQuality = bestTime.timestampQuality;
      target.modelQuality = bestModel.modelQuality;
      target.owner = first.owner;
      target.fileIndex = first.fileIndex;
      target.size += source.size;
      source.parent = a;
      return a;
    };
    const append = (candidate: UsageCandidate, fileIndex: number) => {
      const index = groups.length;
      groups.push({ ...candidate, parent: index, size: 1, owner: index, fileIndex });
      for (const key of candidate.keys) {
        const existing = identities.get(key);
        if (existing !== undefined) merge(index, existing);
        identities.set(key, index);
      }
    };
    for (const [fileIndex, { data }] of pending.entries()) {
      for (const [index, candidate] of data.candidates.entries()) {
        const learned = models.get(candidate.modelId);
        const fallback = learned === null ? undefined : MODEL_IDS[candidate.modelId];
        const model =
          (candidate.modelQuality === 4 ? candidate.record.model : "") ||
          learned ||
          fallback ||
          candidate.record.model ||
          (candidate.modelId > 0
            ? `antigravity-model-${candidate.modelId}`
            : "antigravity-unknown");
        append(
          {
            ...candidate,
            record: { ...candidate.record, model },
            modelQuality:
              candidate.modelQuality === 4
                ? 4
                : learned
                  ? 3
                  : fallback
                    ? 2
                    : candidate.modelQuality,
          },
          fileIndex,
        );
        if (index % 256 === 255) yield* Effect.yieldNow;
      }
    }
    const resolvedRecords: Array<{ readonly fileIndex: number; readonly record: UsageRecord }> = [];
    for (const [index, group] of groups.entries()) {
      if (group.parent === index) {
        resolvedRecords.push({ fileIndex: group.fileIndex, record: withRateModel(group.record) });
      }
    }
    snapshot = {
      key: snapshotKey ?? "",
      files: pending.map(({ root, path }) => ({ root, path })),
      records: resolvedRecords,
    };
    if (cache !== undefined && snapshotKey !== null) {
      mergedSnapshotByCache.set(cache, snapshot);
    }
  }

  const files: Array<{ root: string; path: string; records: UsageRecord[] }> = snapshot.files.map(
    ({ root, path }) => ({ root, path, records: [] }),
  );
  for (const { fileIndex, record } of snapshot.records) {
    if (record.timestampMs >= sinceMs) {
      files[fileIndex]!.records.push(record);
    }
  }
  return files;
});

const isPathWithinRoot = (pathService: Path.Path, filePath: string, root: string): boolean => {
  const relative = pathService.relative(root, filePath);
  return (
    relative.length > 0 &&
    relative !== ".." &&
    !relative.startsWith(`..${pathService.sep}`) &&
    !pathService.isAbsolute(relative)
  );
};

export const readAntigravityUsageFromCache = Effect.fn("readAntigravityUsageFromCache")(function* (
  conversationsDirectories: string | readonly string[],
  sinceMs: number,
  cache: AntigravityUsageCache,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const roots =
    typeof conversationsDirectories === "string"
      ? [conversationsDirectories]
      : conversationsDirectories;
  const canonicalRoots = yield* Effect.forEach(roots, (root) =>
    fileSystem.realPath(root).pipe(
      Effect.orElseSucceed(() => root),
      Effect.map((canonical) => ({ root, canonical })),
    ),
  );
  const visited = new Set<string>();
  const pending: PendingDatabase[] = [];
  for (const { root, canonical } of canonicalRoots) {
    const matched: Array<{ path: string; entry: CachedDatabase }> = [];
    for (const [filePath, entry] of cache) {
      if (visited.has(filePath) || !isPathWithinRoot(pathService, filePath, canonical)) continue;
      visited.add(filePath);
      matched.push({ path: filePath, entry });
    }
    matched.sort((a, b) => a.path.localeCompare(b.path));
    for (const { path, entry } of matched) {
      if (entry.data === null) continue;
      pending.push({ root, path, fingerprint: entry.fingerprint, data: entry.data });
    }
  }
  const files = yield* materializeAntigravityFiles(pending, sinceMs, cache);
  return { files, errors: [] as string[] };
});

export const readAntigravityUsage = Effect.fn("readAntigravityUsage")(function* (
  conversationsDirectories: string | readonly string[],
  sinceMs: number,
  cache?: AntigravityUsageCache,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const roots =
    typeof conversationsDirectories === "string"
      ? [conversationsDirectories]
      : conversationsDirectories;
  const errors: string[] = [];
  const discovered: Array<{
    readonly root: string;
    readonly path: string;
    readonly canonical: string;
  }> = [];
  const visited = new Set<string>();

  const walk = Effect.fnUntraced(function* (
    directory: string,
    canonicalDirectory: string,
    root: string,
  ): Effect.fn.Return<void> {
    const dirents = yield* Effect.tryPromise({
      try: () => NodeFSP.readdir(directory, { withFileTypes: true }),
      catch: (cause) => cause as NodeJS.ErrnoException,
    }).pipe(
      Effect.catch((cause) => {
        if (cause?.code !== "ENOENT") errors.push(directory);
        return Effect.succeed(null);
      }),
    );
    if (dirents === null) return;
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of dirents) {
      if (dirent.isSymbolicLink()) continue;
      const entryPath = pathService.join(directory, dirent.name);
      const canonicalEntryPath = pathService.join(canonicalDirectory, dirent.name);
      if (dirent.isDirectory()) {
        yield* walk(entryPath, canonicalEntryPath, root);
        continue;
      }
      if (dirent.isFile()) {
        if (!dirent.name.endsWith(".db")) continue;
        if (visited.has(canonicalEntryPath)) continue;
        visited.add(canonicalEntryPath);
        discovered.push({ root, path: entryPath, canonical: canonicalEntryPath });
        continue;
      }
      // Fallback for filesystems that report DT_UNKNOWN in dirents.
      const lstat = yield* Effect.tryPromise({
        try: () => NodeFSP.lstat(entryPath),
        catch: () => null,
      }).pipe(Effect.catch(() => Effect.succeed(null)));
      if (lstat === null || lstat.isSymbolicLink()) continue;
      if (lstat.isDirectory()) {
        yield* walk(entryPath, canonicalEntryPath, root);
      } else if (lstat.isFile() && dirent.name.endsWith(".db")) {
        if (visited.has(canonicalEntryPath)) continue;
        visited.add(canonicalEntryPath);
        discovered.push({ root, path: entryPath, canonical: canonicalEntryPath });
      }
    }
  });

  for (const root of roots) {
    const canonicalRoot = yield* fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root));
    yield* walk(root, canonicalRoot, root);
  }

  let parsedCount = 0;
  let cacheMutated = false;

  const readFile = Effect.fnUntraced(function* (entry: {
    readonly root: string;
    readonly path: string;
    readonly canonical: string;
  }) {
    const preDb = yield* statPartOf(entry.path);
    const preWal = yield* statPartOf(`${entry.path}-wal`).pipe(Effect.orElseSucceed(() => null));
    const preFingerprint = `${formatStatPart(preDb)}/${formatStatPart(preWal)}`;
    const cached = cache?.get(entry.canonical);
    if (cached?.fingerprint === preFingerprint) {
      return { ...entry, fingerprint: cached.fingerprint, data: cached.data };
    }
    const data = yield* readDatabase(
      entry.path,
      pathService.basename(entry.path, ".db"),
      preDb.mtimeMs,
    ).pipe(Effect.provide(NodeSqliteClient.layer({ filename: entry.path, readonly: true })));
    parsedCount += 1;
    // Readonly SQLite WAL opens on macOS can bump the companion -wal inode's ctime; recapture the
    // settled fingerprint when size and mtime did not change so the next scan hits the cache.
    const postDb = yield* statPartOf(entry.path).pipe(Effect.orElseSucceed(() => null));
    const postWal = yield* statPartOf(`${entry.path}-wal`).pipe(Effect.orElseSucceed(() => null));
    const fingerprint =
      postDb !== null && sameFileContentMeta(preDb, postDb) && sameFileContentMeta(preWal, postWal)
        ? `${formatStatPart(postDb)}/${formatStatPart(postWal)}`
        : preFingerprint;
    if (cache !== undefined) {
      cache.set(entry.canonical, { fingerprint, data });
      cacheMutated = true;
    }
    return { ...entry, fingerprint, data };
  });

  const readResults = yield* Effect.forEach(
    discovered,
    (entry) =>
      readFile(entry).pipe(
        Effect.catch(() => {
          errors.push(entry.path);
          return Effect.succeed(null);
        }),
      ),
    { concurrency: ANTIGRAVITY_READ_CONCURRENCY },
  );

  if (cache !== undefined) {
    for (const key of cache.keys()) {
      if (!visited.has(key)) {
        cache.delete(key);
        cacheMutated = true;
      }
    }
    if (cacheMutated) bumpCacheVersion(cache);
  }

  const pending: PendingDatabase[] = [];
  for (const result of readResults) {
    if (result === null || result.data === null) continue;
    pending.push({
      root: result.root,
      path: result.path,
      fingerprint: result.fingerprint,
      data: result.data,
    });
  }

  yield* Effect.annotateCurrentSpan({
    "usage.files": discovered.length,
    "usage.files_parsed": parsedCount,
  });

  const files = yield* materializeAntigravityFiles(pending, sinceMs, cache);
  return { files, errors };
});
