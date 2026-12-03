// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  IsoDateTime,
  matchPluginLinkUrl,
  NonNegativeInt,
  T4_PLUGIN_DEFAULT_CACHE_MAX_ENTRIES,
  T4_PLUGIN_ID_PATTERN,
  T4PluginError,
  T4PluginId,
  T4PluginPermissions,
  type T4BuiltinPluginCatalogItem,
  type T4InstalledPluginSummary,
  type T4MatchedPluginLink,
  type T4PluginCommandInput,
  type T4PluginCommandResult,
  type T4PluginConfigValue,
  type T4PluginHealthResult,
  type T4PluginLinkBadge,
  type T4PluginManifest,
  type T4PluginRegistrySnapshot,
  type T4PluginResolvedLink,
  type T4PluginResolvedLinkStatus,
  type T4PluginResolveLinksInput,
  type T4PluginResolveLinksResult,
  type T4PluginSourceKind,
  type T4PluginStatus,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import { getBuiltinPluginBundles, type T4BuiltinPluginBundle } from "./builtins/index.ts";
import { T4PluginCacheStore, type T4CachedLinkPayload } from "./T4PluginCacheStore.ts";
import {
  copyPluginDirectory,
  pluginSecretName,
  resolvePluginCachePath,
  resolvePluginConfigPath,
  resolvePluginDataDir,
  resolvePluginFilesDir,
  resolvePluginLayoutPaths,
  resolvePluginLogPath,
  resolvePluginPackageDir,
  resolveSafeSubpath,
  validateAndLoadPluginPackage,
  type T4PluginLayoutPaths,
} from "./T4PluginPaths.ts";
import {
  appendPluginLog,
  createPluginCancellationSource,
  readPluginLogTail,
  runPluginExecJsonRpc,
  T4_PLUGIN_DEFAULT_TIMEOUT_MS,
  T4_PLUGIN_HEALTH_TIMEOUT_MS,
  type PluginCancellationToken,
} from "./T4PluginRunner.ts";

const CIRCUIT_BREAKER_THRESHOLD = 3;
const CIRCUIT_BREAKER_COOLDOWN_MS = 5 * 60 * 1000;
const GLOBAL_MAX_CONCURRENT_EXEC = 3;
const SERVER_BATCH_COALESCE_MS = 30;
const MAX_PENDING_RESOLVE_QUEUE = 400;

const isT4PluginError = Schema.is(T4PluginError);
const encodePermissionsJson = Schema.encodeSync(Schema.fromJsonString(T4PluginPermissions));
const decodePermissionsJson = Schema.decodeUnknownSync(Schema.fromJsonString(T4PluginPermissions));

interface PersistedPluginEntry {
  readonly id: T4PluginId;
  readonly source: T4PluginSourceKind;
  readonly sourcePath: string | null;
  readonly version: string;
  readonly packageHash: string;
  readonly packageDir: string;
  readonly enabled: boolean;
  readonly approvedPermissionsJson: string;
  readonly installedAt: IsoDateTime;
  readonly updatedAt: IsoDateTime;
}

interface PersistedRegistryFile {
  readonly version: 1;
  readonly plugins: ReadonlyArray<PersistedPluginEntry>;
  readonly dismissedBuiltins: ReadonlyArray<string>;
}

interface ReadRegistryOutcome {
  readonly registry: PersistedRegistryFile;
  readonly corrupted: boolean;
}

interface LoadedPluginRuntime {
  entry: PersistedPluginEntry;
  manifest: T4PluginManifest;
  icons: Readonly<Record<string, string>>;
  config: Record<string, T4PluginConfigValue>;
  configuredSecretKeys: string[];
  cache: T4PluginCacheStore;
  consecutiveFailures: number;
  circuitBrokenUntilMs: number | null;
  lastError: string | null;
  lastHealth: T4PluginHealthResult | null;
  activeExecs: number;
  execWaiters: Array<() => void>;
  cancelSource: { readonly token: PluginCancellationToken; readonly abort: () => void };
}

interface BatchPendingRequest {
  readonly match: T4MatchedPluginLink;
  readonly cacheKey: string;
  readonly bypassCache: boolean;
  readonly resolve: (value: T4PluginResolvedLink) => void;
}

interface PluginBatchQueue {
  timer: ReturnType<typeof setTimeout> | null;
  items: BatchPendingRequest[];
}

export class T4PluginService extends Context.Service<
  T4PluginService,
  {
    readonly getSnapshot: () => Effect.Effect<T4PluginRegistrySnapshot, T4PluginError>;
    readonly subscribe: () => Stream.Stream<T4PluginRegistrySnapshot, T4PluginError>;
    readonly resolveLinks: (
      input: T4PluginResolveLinksInput,
    ) => Effect.Effect<T4PluginResolveLinksResult, T4PluginError>;
    readonly runCommand: (
      input: T4PluginCommandInput,
    ) => Effect.Effect<T4PluginCommandResult, T4PluginError>;
  }
>()("t3/t4/plugins/T4PluginService") {}

function nowEpochMs(): number {
  return DateTime.toEpochMillis(DateTime.nowUnsafe());
}

function nowIso(): IsoDateTime {
  return IsoDateTime.make(DateTime.formatIso(DateTime.nowUnsafe()));
}

function epochMsToIso(epochMs: number): IsoDateTime {
  return IsoDateTime.make(DateTime.formatIso(DateTime.makeUnsafe(epochMs)));
}

function isPluginsDisabledByEnv(): boolean {
  const raw = process.env.T4_PLUGINS_DISABLED?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${NodeCrypto.randomBytes(4).toString("hex")}.tmp`;
  NodeFS.writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  NodeFS.renameSync(tempPath, filePath);
}

function isValidPersistedEntry(raw: unknown): raw is PersistedPluginEntry {
  if (!raw || typeof raw !== "object") return false;
  const candidate = raw as Record<string, unknown>;
  return (
    typeof candidate.id === "string" &&
    T4_PLUGIN_ID_PATTERN.test(candidate.id) &&
    (candidate.source === "builtin" || candidate.source === "local") &&
    (candidate.sourcePath === null || typeof candidate.sourcePath === "string") &&
    typeof candidate.version === "string" &&
    candidate.version.length > 0 &&
    typeof candidate.packageHash === "string" &&
    typeof candidate.packageDir === "string" &&
    candidate.packageDir.length > 0 &&
    typeof candidate.enabled === "boolean" &&
    typeof candidate.approvedPermissionsJson === "string" &&
    typeof candidate.installedAt === "string" &&
    typeof candidate.updatedAt === "string"
  );
}

function backupCorruptRegistry(registryPath: string, logsDir: string, reason: string): void {
  try {
    const backupPath = `${registryPath}.corrupt.${nowEpochMs()}.bak`;
    NodeFS.copyFileSync(registryPath, backupPath);
    appendPluginLog(NodePath.join(logsDir, "_registry.log"), [
      `[registry-corrupt] Backed up corrupted registry to ${backupPath}: ${reason}`,
    ]);
  } catch {
    // Ignore backup error.
  }
}

function readRegistryFileSafe(
  registryPath: string,
  logsDir: string,
  builtinIds: ReadonlyArray<T4PluginId>,
): ReadRegistryOutcome {
  if (!NodeFS.existsSync(registryPath)) {
    return {
      registry: { version: 1, plugins: [], dismissedBuiltins: [] },
      corrupted: false,
    };
  }
  try {
    const raw = JSON.parse(NodeFS.readFileSync(registryPath, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("Registry root must be a JSON object.");
    }
    const obj = raw as Record<string, unknown>;
    const pluginsIsArray = Array.isArray(obj.plugins);
    const rawPlugins = pluginsIsArray ? (obj.plugins as ReadonlyArray<unknown>) : [];
    const validPlugins = rawPlugins.filter(isValidPersistedEntry);
    const dismissedIsValid =
      obj.dismissedBuiltins === undefined || Array.isArray(obj.dismissedBuiltins);
    const rawDismissed = Array.isArray(obj.dismissedBuiltins) ? obj.dismissedBuiltins : [];
    const dismissedBuiltins = rawDismissed.filter((id): id is string => typeof id === "string");

    const hadCorruption =
      !pluginsIsArray ||
      validPlugins.length !== rawPlugins.length ||
      !dismissedIsValid ||
      dismissedBuiltins.length !== rawDismissed.length;

    if (hadCorruption) {
      backupCorruptRegistry(
        registryPath,
        logsDir,
        `Dropped ${rawPlugins.length - validPlugins.length} invalid plugin entry(s) or invalid top-level fields.`,
      );
      const validIds = new Set(validPlugins.map((entry) => entry.id));
      const nextDismissed = new Set(dismissedBuiltins);
      for (const builtinId of builtinIds) {
        if (!validIds.has(builtinId)) {
          nextDismissed.add(builtinId);
        }
      }
      return {
        registry: {
          version: 1,
          plugins: validPlugins,
          dismissedBuiltins: [...nextDismissed].toSorted((a, b) => a.localeCompare(b)),
        },
        corrupted: true,
      };
    }

    return {
      registry: {
        version: 1,
        plugins: validPlugins,
        dismissedBuiltins,
      },
      corrupted: false,
    };
  } catch (error) {
    // Back up corrupted registry and tombstone builtins so uninstalled/disabled plugins never resurrect.
    backupCorruptRegistry(
      registryPath,
      logsDir,
      error instanceof Error ? error.message : String(error),
    );
    return {
      registry: {
        version: 1,
        plugins: [],
        dismissedBuiltins: [...builtinIds].toSorted((a, b) => a.localeCompare(b)),
      },
      corrupted: true,
    };
  }
}

function buildDefaultConfig(manifest: T4PluginManifest): Record<string, T4PluginConfigValue> {
  const result: Record<string, T4PluginConfigValue> = {};
  const properties = manifest.configSchema?.properties ?? {};
  for (const [key, prop] of Object.entries(properties)) {
    if (prop["x-t4-secret"]) continue;
    if (prop.default !== undefined) {
      result[key] = Array.isArray(prop.default) ? [...prop.default] : prop.default;
      continue;
    }
    if (prop.type === "string") result[key] = "";
    else if (prop.type === "boolean") result[key] = false;
    else if (prop.type === "integer") result[key] = 0;
    else if (prop.type === "array") result[key] = [];
  }
  return result;
}

function sanitizeConfigValues(
  manifest: T4PluginManifest,
  incoming: Readonly<Record<string, unknown>>,
  base?: Readonly<Record<string, T4PluginConfigValue>>,
): Record<string, T4PluginConfigValue> {
  const result: Record<string, T4PluginConfigValue> = {
    ...buildDefaultConfig(manifest),
    ...base,
  };
  const properties = manifest.configSchema?.properties ?? {};
  for (const [key, prop] of Object.entries(properties)) {
    if (prop["x-t4-secret"]) continue;
    if (!Object.hasOwn(incoming, key)) continue;
    const raw = incoming[key];
    if (prop.type === "string" && typeof raw === "string") {
      if (!prop.enum || prop.enum.includes(raw)) {
        result[key] = raw;
      }
    } else if (prop.type === "boolean" && typeof raw === "boolean") {
      result[key] = raw;
    } else if (prop.type === "integer" && typeof raw === "number" && Number.isInteger(raw)) {
      result[key] = raw;
    } else if (prop.type === "array" && Array.isArray(raw)) {
      result[key] = raw
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
    }
  }
  return result;
}

function readPluginConfig(
  layout: T4PluginLayoutPaths,
  pluginId: T4PluginId,
  manifest: T4PluginManifest,
): Record<string, T4PluginConfigValue> {
  const configPath = resolvePluginConfigPath(layout, pluginId);
  if (!NodeFS.existsSync(configPath)) {
    return buildDefaultConfig(manifest);
  }
  try {
    const raw = JSON.parse(NodeFS.readFileSync(configPath, "utf8")) as Record<string, unknown>;
    return sanitizeConfigValues(manifest, raw);
  } catch {
    return buildDefaultConfig(manifest);
  }
}

function writePluginConfig(
  layout: T4PluginLayoutPaths,
  pluginId: T4PluginId,
  config: Readonly<Record<string, T4PluginConfigValue>>,
): void {
  const configPath = resolvePluginConfigPath(layout, pluginId);
  writeJsonAtomic(configPath, config);
}

function materializeBuiltinFiles(
  layout: T4PluginLayoutPaths,
  bundle: T4BuiltinPluginBundle,
): { readonly packageDir: string; readonly packageHash: string } {
  const tempStage = NodePath.join(
    layout.packagesDir,
    `.stage-${bundle.id}-${process.pid}-${NodeCrypto.randomBytes(4).toString("hex")}`,
  );
  try {
    NodeFS.mkdirSync(tempStage, { recursive: true });
    for (const [relPath, content] of Object.entries(bundle.files)) {
      const target = resolveSafeSubpath(tempStage, relPath);
      NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
      NodeFS.writeFileSync(target, content);
    }
    const validated = validateAndLoadPluginPackage(tempStage);
    const finalDir = resolvePluginPackageDir(
      layout,
      bundle.id,
      validated.manifest.version,
      validated.packageHash,
    );
    if (!NodeFS.existsSync(finalDir)) {
      NodeFS.mkdirSync(NodePath.dirname(finalDir), { recursive: true });
      NodeFS.renameSync(tempStage, finalDir);
    } else {
      NodeFS.rmSync(tempStage, { recursive: true, force: true });
    }
    return { packageDir: finalDir, packageHash: validated.packageHash };
  } catch (error) {
    NodeFS.rmSync(tempStage, { recursive: true, force: true });
    throw error;
  }
}

function stageAndVerifyLocalPlugin(
  layout: T4PluginLayoutPaths,
  sourcePath: string,
  expectedPackageHash: string,
): {
  readonly manifest: T4PluginManifest;
  readonly packageHash: string;
  readonly packageDir: string;
} {
  const tempStage = NodePath.join(
    layout.packagesDir,
    `.stage-local-${process.pid}-${NodeCrypto.randomBytes(4).toString("hex")}`,
  );
  try {
    copyPluginDirectory(sourcePath, tempStage);
    const validated = validateAndLoadPluginPackage(tempStage);
    if (validated.packageHash !== expectedPackageHash) {
      throw new T4PluginError({
        code: "conflict",
        message:
          "Plugin directory changed after inspection. Re-inspect and review permissions before installing.",
      });
    }
    const finalDir = resolvePluginPackageDir(
      layout,
      validated.manifest.id,
      validated.manifest.version,
      validated.packageHash,
    );
    if (!NodeFS.existsSync(finalDir)) {
      NodeFS.mkdirSync(NodePath.dirname(finalDir), { recursive: true });
      NodeFS.renameSync(tempStage, finalDir);
    } else {
      NodeFS.rmSync(tempStage, { recursive: true, force: true });
    }
    return {
      manifest: validated.manifest,
      packageHash: validated.packageHash,
      packageDir: finalDir,
    };
  } catch (error) {
    NodeFS.rmSync(tempStage, { recursive: true, force: true });
    throw error;
  }
}

function normalizeBadges(raw: unknown): ReadonlyArray<T4PluginLinkBadge> {
  if (!Array.isArray(raw)) return [];
  const badges: T4PluginLinkBadge[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const label = "label" in item && typeof item.label === "string" ? item.label.trim() : "";
    if (!label) continue;
    const rawTone = "tone" in item && typeof item.tone === "string" ? item.tone : undefined;
    const tone =
      rawTone === "default" ||
      rawTone === "info" ||
      rawTone === "warning" ||
      rawTone === "danger" ||
      rawTone === "success"
        ? rawTone
        : undefined;
    badges.push(tone ? { label, tone } : { label });
  }
  return badges;
}

function normalizeResolvedStatus(raw: unknown): T4PluginResolvedLinkStatus {
  if (raw === "ok" || raw === "forbidden" || raw === "not_found" || raw === "unsupported") {
    return raw;
  }
  return "error";
}

function computeConfigCacheFingerprint(
  config: Readonly<Record<string, T4PluginConfigValue>>,
): string {
  const keys = Object.keys(config).toSorted((a, b) => a.localeCompare(b));
  const hash = NodeCrypto.createHash("sha256");
  for (const key of keys) {
    hash.update(key);
    hash.update("=");
    hash.update(JSON.stringify(config[key]));
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 12);
}

function removePluginFilesystemArtifacts(layout: T4PluginLayoutPaths, pluginId: T4PluginId): void {
  try {
    NodeFS.rmSync(NodePath.join(layout.packagesDir, pluginId), {
      recursive: true,
      force: true,
    });
    NodeFS.rmSync(resolvePluginDataDir(layout, pluginId), {
      recursive: true,
      force: true,
    });
    const logPath = resolvePluginLogPath(layout, pluginId);
    if (NodeFS.existsSync(logPath)) NodeFS.unlinkSync(logPath);
  } catch {
    // Best-effort filesystem cleanup.
  }
}

const makeWithBuiltins = Effect.fn("T4PluginService.make")(function* (
  builtins: ReadonlyArray<T4BuiltinPluginBundle>,
) {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const layout = resolvePluginLayoutPaths(serverConfig.stateDir);
  const builtinsById = new Map(builtins.map((bundle) => [bundle.id, bundle]));

  const pubsub = yield* PubSub.unbounded<T4PluginRegistrySnapshot>();
  const runtimes = new Map<T4PluginId, LoadedPluginRuntime>();
  // Preserve persisted entries that failed to load transiently so their enabled/disabled state is never lost.
  const unloadedEntries = new Map<T4PluginId, PersistedPluginEntry>();
  const unloadedErrors = new Map<T4PluginId, string>();
  const dismissedBuiltins = new Set<string>();
  const batchQueues = new Map<string, PluginBatchQueue>();
  const inFlightByCacheKey = new Map<string, Promise<T4PluginResolvedLink>>();
  const swrInFlightKeys = new Set<string>();
  let generation = 0;
  let globalActiveExecs = 0;
  const globalExecWaiters: Array<() => void> = [];

  const textEncoder = new TextEncoder();
  const textDecoder = new TextDecoder();

  const loadConfiguredSecretKeys = Effect.fn("T4PluginService.loadConfiguredSecretKeys")(function* (
    pluginId: T4PluginId,
    manifest: T4PluginManifest,
  ) {
    const properties = manifest.configSchema?.properties ?? {};
    const keys: string[] = [];
    for (const [key, prop] of Object.entries(properties)) {
      if (!prop["x-t4-secret"]) continue;
      const stored = yield* secretStore
        .get(pluginSecretName(pluginId, key))
        .pipe(Effect.catch(() => Effect.succeedNone));
      if (Option.isSome(stored) && stored.value.byteLength > 0) {
        keys.push(key);
      }
    }
    return keys;
  });

  const loadSecretValuesForExec = Effect.fn("T4PluginService.loadSecretValuesForExec")(function* (
    pluginId: T4PluginId,
    manifest: T4PluginManifest,
  ) {
    const properties = manifest.configSchema?.properties ?? {};
    const secrets: Record<string, string> = {};
    for (const [key, prop] of Object.entries(properties)) {
      if (!prop["x-t4-secret"]) continue;
      const stored = yield* secretStore
        .get(pluginSecretName(pluginId, key))
        .pipe(Effect.catch(() => Effect.succeedNone));
      if (Option.isSome(stored) && stored.value.byteLength > 0) {
        secrets[key] = textDecoder.decode(stored.value);
      }
    }
    return secrets;
  });

  const persistRegistry = () => {
    const mergedEntries = new Map<T4PluginId, PersistedPluginEntry>();
    for (const [id, entry] of unloadedEntries) {
      mergedEntries.set(id, entry);
    }
    for (const [id, rt] of runtimes) {
      mergedEntries.set(id, rt.entry);
    }
    const persisted: PersistedRegistryFile = {
      version: 1,
      plugins: [...mergedEntries.values()],
      dismissedBuiltins: [...dismissedBuiltins].toSorted((a, b) => a.localeCompare(b)),
    };
    writeJsonAtomic(layout.registryPath, persisted);
  };

  const persistRegistryEffect = () =>
    Effect.try({
      try: () => persistRegistry(),
      catch: (error) =>
        new T4PluginError({
          code: "execution",
          message: `Failed to persist plugin registry: ${error instanceof Error ? error.message : String(error)}`,
        }),
    });

  const writePluginConfigEffect = (
    pluginId: T4PluginId,
    config: Readonly<Record<string, T4PluginConfigValue>>,
  ) =>
    Effect.try({
      try: () => writePluginConfig(layout, pluginId, config),
      catch: (error) =>
        new T4PluginError({
          code: "execution",
          message: `Failed to write plugin config: ${error instanceof Error ? error.message : String(error)}`,
        }),
    });

  const computePluginStatus = (rt: LoadedPluginRuntime, nowMs = nowEpochMs()): T4PluginStatus => {
    if (!rt.entry.enabled || isPluginsDisabledByEnv()) return "disabled";
    if (rt.circuitBrokenUntilMs !== null && nowMs < rt.circuitBrokenUntilMs) {
      return "error";
    }
    if (rt.lastHealth?.status === "error") return "error";
    if (rt.lastHealth?.status === "degraded" || rt.lastError !== null) return "degraded";
    return "enabled";
  };

  const decodePersistedPermissions = (rawJson: string): T4PluginManifest["permissions"] => {
    try {
      return decodePermissionsJson(rawJson);
    } catch {
      return {};
    }
  };

  const buildSnapshot = (): T4PluginRegistrySnapshot => {
    const nowMs = nowEpochMs();
    const loadedSummaries: T4InstalledPluginSummary[] = [...runtimes.values()].map((rt) => {
      const circuitBrokenUntil =
        rt.circuitBrokenUntilMs !== null && nowMs < rt.circuitBrokenUntilMs
          ? epochMsToIso(rt.circuitBrokenUntilMs)
          : null;
      return {
        id: rt.entry.id,
        name: rt.manifest.name,
        version: rt.manifest.version,
        description: rt.manifest.description,
        source: rt.entry.source,
        sourcePath: rt.entry.sourcePath,
        execution: rt.manifest.execution,
        enabled: rt.entry.enabled,
        status: computePluginStatus(rt, nowMs),
        permissions: rt.manifest.permissions,
        contributes: rt.manifest.contributes,
        configSchema: rt.manifest.configSchema ?? null,
        config: { ...rt.config },
        configuredSecretKeys: [...rt.configuredSecretKeys],
        icons: { ...rt.icons },
        packageHash: rt.entry.packageHash,
        installedAt: rt.entry.installedAt,
        updatedAt: rt.entry.updatedAt,
        cacheEntries: NonNegativeInt.make(rt.cache.count()),
        circuitBrokenUntil,
        lastError: rt.lastError,
        lastHealth: rt.lastHealth,
      };
    });

    const unloadedSummaries: T4InstalledPluginSummary[] = [...unloadedEntries.values()].map(
      (entry) => {
        const builtin = builtinsById.get(entry.id);
        return {
          id: entry.id,
          name: builtin?.manifest.name ?? entry.id,
          version: entry.version,
          description: builtin?.manifest.description ?? "",
          source: entry.source,
          sourcePath: entry.sourcePath,
          execution: builtin?.manifest.execution ?? "exec",
          enabled: entry.enabled,
          status: entry.enabled && !isPluginsDisabledByEnv() ? "error" : "disabled",
          permissions: decodePersistedPermissions(entry.approvedPermissionsJson),
          contributes: {},
          configSchema: null,
          config: {},
          configuredSecretKeys: [],
          icons: {},
          packageHash: entry.packageHash,
          installedAt: entry.installedAt,
          updatedAt: entry.updatedAt,
          cacheEntries: NonNegativeInt.make(0),
          circuitBrokenUntil: null,
          lastError: unloadedErrors.get(entry.id) ?? "Failed to load plugin package.",
          lastHealth: null,
        };
      },
    );

    const plugins: T4InstalledPluginSummary[] = [...loadedSummaries, ...unloadedSummaries].toSorted(
      (a, b) => a.name.localeCompare(b.name),
    );

    const catalog: T4BuiltinPluginCatalogItem[] = builtins.map((bundle) => {
      const installed = runtimes.get(bundle.id);
      const unloaded = unloadedEntries.get(bundle.id);
      return {
        id: bundle.id,
        name: bundle.manifest.name,
        version: bundle.manifest.version,
        description: bundle.manifest.description,
        execution: bundle.manifest.execution,
        permissions: bundle.manifest.permissions,
        installed: installed !== undefined || unloaded !== undefined,
        enabled: installed?.entry.enabled ?? unloaded?.enabled ?? false,
      };
    });

    return {
      generation: NonNegativeInt.make(generation),
      pluginsDisabledByEnv: isPluginsDisabledByEnv(),
      plugins,
      catalog,
    };
  };

  const publishSnapshot = Effect.fn("T4PluginService.publishSnapshot")(function* (
    bumpGeneration = true,
  ) {
    if (bumpGeneration) {
      generation += 1;
    }
    const snapshot = buildSnapshot();
    yield* PubSub.publish(pubsub, snapshot);
    return snapshot;
  });

  const acquireExecSlot = async (rt: LoadedPluginRuntime): Promise<void> => {
    while (rt.activeExecs >= 1) {
      await new Promise<void>((resolve) => rt.execWaiters.push(resolve));
    }
    rt.activeExecs += 1;
    const isGlobalBusy = () => globalActiveExecs >= GLOBAL_MAX_CONCURRENT_EXEC;
    while (isGlobalBusy()) {
      await new Promise<void>((resolve) => globalExecWaiters.push(resolve));
    }
    globalActiveExecs += 1;
  };

  const releaseExecSlot = (rt: LoadedPluginRuntime): void => {
    globalActiveExecs = Math.max(0, globalActiveExecs - 1);
    globalExecWaiters.shift()?.();
    rt.activeExecs = Math.max(0, rt.activeExecs - 1);
    rt.execWaiters.shift()?.();
  };

  const buildRuntimeFromEntry = Effect.fn("T4PluginService.buildRuntimeFromEntry")(function* (
    entry: PersistedPluginEntry,
  ) {
    const validated = yield* Effect.try({
      try: () => validateAndLoadPluginPackage(entry.packageDir),
      catch: (error) =>
        isT4PluginError(error)
          ? error
          : new T4PluginError({
              code: "validation",
              message: error instanceof Error ? error.message : String(error),
            }),
    });
    const config = readPluginConfig(layout, entry.id, validated.manifest);
    const configuredSecretKeys = yield* loadConfiguredSecretKeys(entry.id, validated.manifest);
    const cache = new T4PluginCacheStore(resolvePluginCachePath(layout, entry.id));
    const runtime: LoadedPluginRuntime = {
      entry,
      manifest: validated.manifest,
      icons: validated.icons,
      config,
      configuredSecretKeys,
      cache,
      consecutiveFailures: 0,
      circuitBrokenUntilMs: null,
      lastError: null,
      lastHealth: null,
      activeExecs: 0,
      execWaiters: [],
      cancelSource: createPluginCancellationSource(),
    };
    return runtime;
  });

  const swapPluginRuntime = (nextRuntime: LoadedPluginRuntime) => {
    const previous = runtimes.get(nextRuntime.entry.id);
    unloadedEntries.delete(nextRuntime.entry.id);
    unloadedErrors.delete(nextRuntime.entry.id);
    runtimes.set(nextRuntime.entry.id, nextRuntime);
    if (previous) {
      previous.cancelSource.abort();
      previous.cache.close();
    }
  };

  // Boot: load existing registry and materialize default-enabled builtins (never crash server on FS issues).
  yield* Effect.gen(function* () {
    const dirResult = yield* Effect.try({
      try: () => NodeFS.mkdirSync(layout.rootDir, { recursive: true }),
      catch: (error) => (error instanceof Error ? error.message : String(error)),
    }).pipe(Effect.result);
    if (dirResult._tag === "Failure") {
      return;
    }

    const { registry, corrupted } = readRegistryFileSafe(
      layout.registryPath,
      layout.logsDir,
      builtins.map((bundle) => bundle.id),
    );
    for (const id of registry.dismissedBuiltins) {
      dismissedBuiltins.add(id);
    }

    // Persist immediately after recovering from corruption so tombstones stick across restarts
    // and later boots do not create duplicate .bak files.
    let registryDirty = corrupted;
    for (const entry of registry.plugins) {
      if (entry.source === "builtin" && !isPluginsDisabledByEnv()) {
        const bundle = builtinsById.get(entry.id);
        if (bundle) {
          const materializedAttempt = yield* Effect.try({
            try: () => materializeBuiltinFiles(layout, bundle),
            catch: (error) => (error instanceof Error ? error.message : String(error)),
          }).pipe(Effect.result);
          if (materializedAttempt._tag === "Success") {
            const materialized = materializedAttempt.success;
            const updatedEntry: PersistedPluginEntry =
              materialized.packageHash !== entry.packageHash ||
              materialized.packageDir !== entry.packageDir
                ? {
                    ...entry,
                    version: bundle.manifest.version,
                    packageHash: materialized.packageHash,
                    packageDir: materialized.packageDir,
                    updatedAt: nowIso(),
                  }
                : entry;
            if (updatedEntry !== entry) registryDirty = true;
            const built = yield* buildRuntimeFromEntry(updatedEntry).pipe(Effect.result);
            if (built._tag === "Success") {
              swapPluginRuntime(built.success);
              continue;
            }
          }
        }
      }

      const loadAttempt = yield* buildRuntimeFromEntry(entry).pipe(Effect.result);
      if (loadAttempt._tag === "Success") {
        swapPluginRuntime(loadAttempt.success);
      } else {
        unloadedEntries.set(entry.id, entry);
        unloadedErrors.set(entry.id, loadAttempt.failure.message);
        appendPluginLog(resolvePluginLogPath(layout, entry.id), [
          `[boot-error] Failed to load plugin ${entry.id}: ${loadAttempt.failure.message}`,
        ]);
      }
    }

    // Never auto-seed builtins if the registry file was corrupted or if plugins are disabled by env.
    if (!corrupted && !isPluginsDisabledByEnv()) {
      for (const bundle of builtins) {
        if (
          runtimes.has(bundle.id) ||
          unloadedEntries.has(bundle.id) ||
          dismissedBuiltins.has(bundle.id)
        ) {
          continue;
        }
        if (!bundle.defaultEnabled) continue;
        const materializedAttempt = yield* Effect.try({
          try: () => materializeBuiltinFiles(layout, bundle),
          catch: (error) => (error instanceof Error ? error.message : String(error)),
        }).pipe(Effect.result);
        if (materializedAttempt._tag === "Failure") {
          appendPluginLog(resolvePluginLogPath(layout, bundle.id), [
            `[boot-error] Failed to seed builtin plugin ${bundle.id}: ${materializedAttempt.failure}`,
          ]);
          continue;
        }
        const materialized = materializedAttempt.success;
        const timestamp = nowIso();
        const entry: PersistedPluginEntry = {
          id: bundle.id,
          source: "builtin",
          sourcePath: null,
          version: bundle.manifest.version,
          packageHash: materialized.packageHash,
          packageDir: materialized.packageDir,
          enabled: true,
          approvedPermissionsJson: encodePermissionsJson(bundle.manifest.permissions),
          installedAt: timestamp,
          updatedAt: timestamp,
        };
        const loaded = yield* buildRuntimeFromEntry(entry).pipe(Effect.result);
        if (loaded._tag === "Success") {
          swapPluginRuntime(loaded.success);
          registryDirty = true;
        } else {
          appendPluginLog(resolvePluginLogPath(layout, bundle.id), [
            `[boot-error] Failed to load seeded builtin plugin ${bundle.id}: ${loaded.failure.message}`,
          ]);
        }
      }
    }

    if (registryDirty) {
      yield* Effect.try({
        try: () => persistRegistry(),
        catch: (error) => (error instanceof Error ? error.message : String(error)),
      }).pipe(Effect.ignore);
    }
  });

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const queue of batchQueues.values()) {
        if (queue.timer) clearTimeout(queue.timer);
      }
      batchQueues.clear();
      for (const rt of runtimes.values()) {
        rt.cancelSource.abort();
        rt.cache.close();
      }
    }),
  );

  const runPluginRpc = Effect.fn("T4PluginService.runPluginRpc")(function* (
    rt: LoadedPluginRuntime,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ) {
    if (isPluginsDisabledByEnv()) {
      return yield* new T4PluginError({
        code: "disabled",
        message: "Plugins are globally disabled by T4_PLUGINS_DISABLED=1.",
      });
    }
    if (rt.manifest.execution !== "exec" || !rt.manifest.main) {
      return yield* new T4PluginError({
        code: "validation",
        message: `Plugin '${rt.entry.id}' does not support executable RPC '${method}'.`,
      });
    }
    const mainRel = rt.manifest.main;
    const { entryPath, dataFilesDir } = yield* Effect.try({
      try: () => {
        const resolvedEntry = resolveSafeSubpath(rt.entry.packageDir, mainRel);
        const filesDir = resolvePluginFilesDir(layout, rt.entry.id);
        NodeFS.mkdirSync(filesDir, { recursive: true });
        return { entryPath: resolvedEntry, dataFilesDir: filesDir };
      },
      catch: (error) =>
        isT4PluginError(error)
          ? error
          : new T4PluginError({
              code: "execution",
              message: error instanceof Error ? error.message : String(error),
            }),
    });

    const secrets = yield* loadSecretValuesForExec(rt.entry.id, rt.manifest);
    const logPath = resolvePluginLogPath(layout, rt.entry.id);
    const cancelToken = rt.cancelSource.token;

    return yield* Effect.tryPromise({
      try: async () => {
        await acquireExecSlot(rt);
        try {
          if (runtimes.get(rt.entry.id) !== rt || !rt.entry.enabled || isPluginsDisabledByEnv()) {
            throw new T4PluginError({
              code: "disabled",
              message: "Plugin is disabled.",
            });
          }
          if (rt.circuitBrokenUntilMs !== null && nowEpochMs() < rt.circuitBrokenUntilMs) {
            throw new T4PluginError({
              code: "execution",
              message: rt.lastError ?? "Plugin temporarily paused after repeated failures.",
            });
          }
          return await runPluginExecJsonRpc({
            entryPath,
            cwd: rt.entry.packageDir,
            logPath,
            timeoutMs,
            cancelToken,
            request: {
              jsonrpc: "2.0",
              id: NodeCrypto.randomUUID(),
              method,
              params: {
                ...params,
                config: { ...rt.config },
                secrets,
                dataDir: dataFilesDir,
              },
            },
          });
        } finally {
          releaseExecSlot(rt);
        }
      },
      catch: (error) =>
        isT4PluginError(error)
          ? error
          : new T4PluginError({
              code: "execution",
              message: error instanceof Error ? error.message : String(error),
            }),
    });
  });

  const makeFallbackResolvedLink = (
    match: T4MatchedPluginLink,
    status: T4PluginResolvedLinkStatus,
    errorMessage: string | null,
  ): T4PluginResolvedLink => ({
    url: match.url,
    pluginId: match.pluginId,
    resolverId: match.resolverId,
    kind: match.kind,
    status,
    title: null,
    iconKey: match.iconKey,
    subtitle: null,
    badges: [],
    modifiedAt: null,
    cached: false,
    errorMessage,
  });

  const makeResolvedLinkFromPayload = (
    match: T4MatchedPluginLink,
    payload: T4CachedLinkPayload,
    cached: boolean,
  ): T4PluginResolvedLink => ({
    url: match.url,
    pluginId: match.pluginId,
    resolverId: match.resolverId,
    kind: payload.kind || match.kind,
    status: payload.status,
    title: payload.title,
    iconKey: payload.iconKey ?? match.iconKey,
    subtitle: payload.subtitle,
    badges: payload.badges,
    modifiedAt: payload.modifiedAt,
    cached,
    errorMessage: payload.errorMessage,
  });

  const executePluginLinkBatch = async (
    pluginId: T4PluginId,
    requests: ReadonlyArray<BatchPendingRequest>,
  ): Promise<void> => {
    let resolvedAll = false;
    const resolveAllFallback = (status: T4PluginResolvedLinkStatus, message: string) => {
      if (resolvedAll) return;
      resolvedAll = true;
      for (const req of requests) {
        req.resolve(makeFallbackResolvedLink(req.match, status, message));
      }
    };

    try {
      const rt = runtimes.get(pluginId);
      const startGeneration = generation;
      const nowMs = nowEpochMs();
      if (!rt || !rt.entry.enabled || isPluginsDisabledByEnv()) {
        resolveAllFallback("error", "Plugin is disabled.");
        return;
      }
      if (rt.circuitBrokenUntilMs !== null && nowMs < rt.circuitBrokenUntilMs) {
        resolveAllFallback(
          "error",
          rt.lastError ?? "Plugin temporarily paused after repeated failures.",
        );
        return;
      }

      const uniqueItems = new Map<string, T4MatchedPluginLink>();
      for (const req of requests) {
        if (!uniqueItems.has(req.match.key)) {
          uniqueItems.set(req.match.key, req.match);
        }
      }

      const rpcOutcome = await runPromise(
        runPluginRpc(
          rt,
          "links.resolve",
          {
            items: [...uniqueItems.values()].map((item) => ({
              key: item.key,
              kind: item.kind,
              token: item.token,
              host: item.host,
              url: item.url,
            })),
          },
          T4_PLUGIN_DEFAULT_TIMEOUT_MS,
        ).pipe(Effect.result),
      );

      if (runtimes.get(pluginId) !== rt || !rt.entry.enabled) {
        resolveAllFallback("error", "Plugin was disabled.");
        return;
      }

      if (rpcOutcome._tag === "Failure" || rpcOutcome.success.error) {
        const errorMessage =
          rpcOutcome._tag === "Failure"
            ? rpcOutcome.failure.message
            : (rpcOutcome.success.error?.message ?? "Plugin resolver returned an error.");
        if (rpcOutcome._tag !== "Failure" || rpcOutcome.failure.code !== "disabled") {
          rt.consecutiveFailures += 1;
          rt.lastError = errorMessage;
          appendPluginLog(resolvePluginLogPath(layout, rt.entry.id), [
            `[links.resolve:error] ${errorMessage}`,
          ]);
          if (rt.consecutiveFailures >= CIRCUIT_BREAKER_THRESHOLD) {
            rt.circuitBrokenUntilMs = nowEpochMs() + CIRCUIT_BREAKER_COOLDOWN_MS;
            appendPluginLog(resolvePluginLogPath(layout, rt.entry.id), [
              `[circuit-breaker] Paused ${rt.entry.id} for 5m after ${rt.consecutiveFailures} failures.`,
            ]);
          }
          void runPromise(publishSnapshot(false));
        }
        resolveAllFallback("error", errorMessage);
        return;
      }

      const hadError = rt.lastError !== null || rt.circuitBrokenUntilMs !== null;
      rt.consecutiveFailures = 0;
      rt.circuitBrokenUntilMs = null;
      rt.lastError = null;

      const rawResult = rpcOutcome.success.result as
        | { readonly items?: ReadonlyArray<Record<string, unknown>> }
        | undefined;
      const rawItems = Array.isArray(rawResult?.items) ? rawResult.items : [];
      const payloadByKey = new Map<string, T4CachedLinkPayload>();

      for (const rawItem of rawItems) {
        if (!rawItem || typeof rawItem !== "object" || typeof rawItem.key !== "string") continue;
        const status = normalizeResolvedStatus(rawItem.status);
        const rawIcon = typeof rawItem.icon === "string" ? rawItem.icon : null;
        const iconKey = rawIcon && Object.hasOwn(rt.icons, rawIcon) ? rawIcon : null;
        payloadByKey.set(rawItem.key, {
          status,
          kind: typeof rawItem.kind === "string" && rawItem.kind.trim() ? rawItem.kind.trim() : "",
          title:
            typeof rawItem.title === "string" && rawItem.title.trim() ? rawItem.title.trim() : null,
          iconKey,
          subtitle:
            typeof rawItem.subtitle === "string" && rawItem.subtitle.trim()
              ? rawItem.subtitle.trim()
              : null,
          badges: normalizeBadges(rawItem.badges),
          modifiedAt:
            typeof rawItem.modifiedAt === "string" && rawItem.modifiedAt.trim()
              ? rawItem.modifiedAt.trim()
              : null,
          errorMessage:
            typeof rawItem.errorMessage === "string" && rawItem.errorMessage.trim()
              ? rawItem.errorMessage.trim()
              : null,
        });
      }

      const cacheWrites: Array<{
        readonly cacheKey: string;
        readonly payload: T4CachedLinkPayload;
      }> = [];
      resolvedAll = true;
      for (const req of requests) {
        const payload = payloadByKey.get(req.match.key);
        if (!payload) {
          req.resolve(makeFallbackResolvedLink(req.match, "error", "Metadata unavailable."));
          continue;
        }
        cacheWrites.push({ cacheKey: req.cacheKey, payload });
        req.resolve(makeResolvedLinkFromPayload(req.match, payload, false));
      }

      if (
        cacheWrites.length > 0 &&
        generation === startGeneration &&
        runtimes.get(pluginId) === rt
      ) {
        const maxEntries =
          rt.manifest.storage?.cacheMaxEntries ?? T4_PLUGIN_DEFAULT_CACHE_MAX_ENTRIES;
        rt.cache.setMany(cacheWrites, maxEntries);
      }
      if (hadError) {
        void runPromise(publishSnapshot(false));
      }
    } catch (error) {
      resolveAllFallback("error", error instanceof Error ? error.message : String(error));
    }
  };

  const enqueueLinkResolve = (
    rt: LoadedPluginRuntime,
    match: T4MatchedPluginLink,
    cacheKey: string,
    bypassCache: boolean,
  ): Promise<T4PluginResolvedLink> => {
    if (!bypassCache) {
      const inFlight = inFlightByCacheKey.get(cacheKey);
      if (inFlight) {
        return inFlight.then((resolved) =>
          resolved.url === match.url ? resolved : { ...resolved, url: match.url },
        );
      }
    }

    const queueKey = `${rt.entry.id}:${match.resolverId}`;
    let queue = batchQueues.get(queueKey);
    if (!queue) {
      queue = { timer: null, items: [] };
      batchQueues.set(queueKey, queue);
    }

    if (queue.items.length >= MAX_PENDING_RESOLVE_QUEUE) {
      return Promise.resolve(
        makeFallbackResolvedLink(match, "error", "Plugin resolve queue is full."),
      );
    }

    const promise = new Promise<T4PluginResolvedLink>((resolve) => {
      queue.items.push({ match, cacheKey, bypassCache, resolve });
    });

    if (!bypassCache) {
      inFlightByCacheKey.set(cacheKey, promise);
      void promise.finally(() => {
        if (inFlightByCacheKey.get(cacheKey) === promise) {
          inFlightByCacheKey.delete(cacheKey);
        }
      });
    }

    const resolverDef = rt.manifest.contributes.linkResolvers?.find(
      (candidate) => candidate.id === match.resolverId,
    );
    const maxBatch = Math.min(resolverDef?.batch?.maxItems ?? 200, 200);
    const targetPluginId = rt.entry.id;

    const flush = () => {
      const currentQueue = batchQueues.get(queueKey);
      if (!currentQueue) return;
      if (currentQueue.timer) {
        clearTimeout(currentQueue.timer);
        currentQueue.timer = null;
      }
      if (currentQueue.items.length === 0) return;
      const chunk = currentQueue.items.splice(0, maxBatch);
      if (currentQueue.items.length > 0) {
        // @effect-diagnostics-next-line globalTimers:off -- 30ms server-side batch coalescing window
        currentQueue.timer = setTimeout(flush, SERVER_BATCH_COALESCE_MS);
      }
      void executePluginLinkBatch(targetPluginId, chunk);
    };

    if (queue.items.length >= maxBatch) {
      flush();
    } else if (!queue.timer) {
      // @effect-diagnostics-next-line globalTimers:off -- 30ms server-side batch coalescing window
      queue.timer = setTimeout(flush, SERVER_BATCH_COALESCE_MS);
    }

    return promise;
  };

  const resolveLinks: T4PluginService["Service"]["resolveLinks"] = Effect.fn(
    "T4PluginService.resolveLinks",
  )(function* (input: T4PluginResolveLinksInput) {
    if (isPluginsDisabledByEnv() || input.urls.length === 0) {
      return {
        generation: NonNegativeInt.make(generation),
        items: [],
      };
    }

    const enabledPluginDescriptors = [...runtimes.values()]
      .filter((rt) => rt.entry.enabled && rt.manifest.execution === "exec")
      .map((rt) => ({
        id: rt.entry.id,
        enabled: rt.entry.enabled,
        contributes: rt.manifest.contributes,
        config: rt.config,
      }));

    if (enabledPluginDescriptors.length === 0) {
      return {
        generation: NonNegativeInt.make(generation),
        items: [],
      };
    }

    const bypassCache = input.bypassCache === true;
    const seenUrls = new Set<string>();
    const promises: Array<Promise<T4PluginResolvedLink>> = [];

    for (const rawUrl of input.urls) {
      if (!rawUrl || seenUrls.has(rawUrl)) continue;
      seenUrls.add(rawUrl);
      const matched = matchPluginLinkUrl(rawUrl, enabledPluginDescriptors);
      if (!matched || !matched.resolve) continue;
      const rt = runtimes.get(matched.pluginId);
      if (!rt || !rt.entry.enabled) continue;

      const configFingerprint = computeConfigCacheFingerprint(rt.config);
      const cacheKey = `${rt.entry.id}:${matched.resolverId}:${rt.entry.packageHash.slice(0, 12)}:${rt.manifest.version}:${configFingerprint}:${matched.key}`;

      if (!bypassCache) {
        const cached = rt.cache.get(cacheKey);
        if (cached.state === "fresh") {
          promises.push(
            Promise.resolve(makeResolvedLinkFromPayload(matched, cached.payload, true)),
          );
          continue;
        }
        if (cached.state === "stale") {
          if (!swrInFlightKeys.has(cacheKey)) {
            swrInFlightKeys.add(cacheKey);
            void enqueueLinkResolve(rt, matched, cacheKey, true).finally(() => {
              swrInFlightKeys.delete(cacheKey);
            });
          }
          promises.push(
            Promise.resolve(makeResolvedLinkFromPayload(matched, cached.payload, true)),
          );
          continue;
        }
      }

      promises.push(enqueueLinkResolve(rt, matched, cacheKey, bypassCache));
    }

    const items = yield* Effect.tryPromise({
      try: () => Promise.all(promises),
      catch: (error) =>
        new T4PluginError({
          code: "execution",
          message: error instanceof Error ? error.message : String(error),
        }),
    });

    return {
      generation: NonNegativeInt.make(generation),
      items,
    };
  });

  const runHealthCheck = Effect.fn("T4PluginService.runHealthCheck")(function* (
    rt: LoadedPluginRuntime,
    verify: boolean,
  ) {
    const checkedAt = nowIso();
    if (isPluginsDisabledByEnv()) {
      return yield* new T4PluginError({
        code: "disabled",
        message: "Plugins are globally disabled by T4_PLUGINS_DISABLED=1.",
      });
    }
    if (!rt.entry.enabled) {
      return yield* new T4PluginError({
        code: "disabled",
        message: `Enable plugin '${rt.manifest.name}' before running a health check.`,
      });
    }
    if (rt.manifest.execution === "data") {
      const health: T4PluginHealthResult = {
        status: "ok",
        summary: "Declarative data plugin ready.",
        checkedAt,
      };
      rt.lastHealth = health;
      return health;
    }
    const rpcOutcome = yield* runPluginRpc(
      rt,
      "health.check",
      { verify },
      T4_PLUGIN_HEALTH_TIMEOUT_MS,
    ).pipe(Effect.result);

    if (rpcOutcome._tag === "Failure" || rpcOutcome.success.error) {
      const message =
        rpcOutcome._tag === "Failure"
          ? rpcOutcome.failure.message
          : (rpcOutcome.success.error?.message ?? "Health check failed.");
      const health: T4PluginHealthResult = {
        status: "error",
        summary: message,
        checkedAt,
      };
      rt.lastHealth = health;
      rt.lastError = message;
      return health;
    }

    const raw = rpcOutcome.success.result as
      | {
          readonly status?: string;
          readonly summary?: string;
          readonly details?: ReadonlyArray<string>;
        }
      | undefined;
    const status =
      raw?.status === "ok" || raw?.status === "degraded" || raw?.status === "error"
        ? raw.status
        : "ok";
    const details = Array.isArray(raw?.details)
      ? raw.details.filter((line): line is string => typeof line === "string")
      : undefined;
    const health: T4PluginHealthResult = {
      status,
      summary:
        typeof raw?.summary === "string" && raw.summary.trim()
          ? raw.summary.trim()
          : status === "ok"
            ? "Plugin healthy."
            : "Plugin reported an issue.",
      ...(details && details.length > 0 ? { details } : {}),
      checkedAt,
    };
    rt.lastHealth = health;
    if (status === "ok") {
      rt.consecutiveFailures = 0;
      rt.circuitBrokenUntilMs = null;
      rt.lastError = null;
    } else {
      rt.lastError = health.summary;
    }
    return health;
  });

  const requireRuntime = Effect.fn("T4PluginService.requireRuntime")(function* (
    pluginId: T4PluginId,
  ) {
    const rt = runtimes.get(pluginId);
    if (!rt) {
      return yield* new T4PluginError({
        code: "not_found",
        message: `Plugin '${pluginId}' is not installed.`,
      });
    }
    return rt;
  });

  const runCommand: T4PluginService["Service"]["runCommand"] = Effect.fn(
    "T4PluginService.runCommand",
  )(function* (input: T4PluginCommandInput) {
    switch (input.kind) {
      case "inspectLocal": {
        const validated = yield* Effect.try({
          try: () => validateAndLoadPluginPackage(input.sourcePath),
          catch: (error) =>
            isT4PluginError(error)
              ? error
              : new T4PluginError({
                  code: "validation",
                  message: error instanceof Error ? error.message : String(error),
                }),
        });
        const existing = runtimes.get(validated.manifest.id);
        return {
          kind: "inspectLocal",
          inspection: {
            manifest: validated.manifest,
            packageHash: validated.packageHash,
            sourcePath: NodePath.resolve(input.sourcePath),
            alreadyInstalled: existing !== undefined,
            installedVersion: existing?.manifest.version ?? null,
          },
        };
      }

      case "installBuiltin": {
        const bundle = builtinsById.get(input.pluginId);
        if (!bundle) {
          return yield* new T4PluginError({
            code: "not_found",
            message: `Built-in plugin '${input.pluginId}' not found.`,
          });
        }
        const materialized = yield* Effect.try({
          try: () => materializeBuiltinFiles(layout, bundle),
          catch: (error) =>
            isT4PluginError(error)
              ? error
              : new T4PluginError({
                  code: "execution",
                  message: error instanceof Error ? error.message : String(error),
                }),
        });
        const existing = runtimes.get(bundle.id);
        const timestamp = nowIso();
        const entry: PersistedPluginEntry = {
          id: bundle.id,
          source: "builtin",
          sourcePath: null,
          version: bundle.manifest.version,
          packageHash: materialized.packageHash,
          packageDir: materialized.packageDir,
          enabled: true,
          approvedPermissionsJson: encodePermissionsJson(bundle.manifest.permissions),
          installedAt: existing?.entry.installedAt ?? timestamp,
          updatedAt: timestamp,
        };
        const nextRuntime = yield* buildRuntimeFromEntry(entry);
        dismissedBuiltins.delete(bundle.id);
        swapPluginRuntime(nextRuntime);
        yield* persistRegistryEffect();
        const snapshot = yield* publishSnapshot(true);
        return { kind: "snapshot", snapshot };
      }

      case "installLocal": {
        const resolvedSource = NodePath.resolve(input.sourcePath);
        const staged = yield* Effect.try({
          try: () => stageAndVerifyLocalPlugin(layout, resolvedSource, input.expectedPackageHash),
          catch: (error) =>
            isT4PluginError(error)
              ? error
              : new T4PluginError({
                  code: "execution",
                  message: `Failed to stage plugin package: ${error instanceof Error ? error.message : String(error)}`,
                }),
        });

        const existing = runtimes.get(staged.manifest.id);
        const timestamp = nowIso();
        const entry: PersistedPluginEntry = {
          id: staged.manifest.id,
          source: "local",
          sourcePath: resolvedSource,
          version: staged.manifest.version,
          packageHash: staged.packageHash,
          packageDir: staged.packageDir,
          enabled: true,
          approvedPermissionsJson: encodePermissionsJson(staged.manifest.permissions),
          installedAt: existing?.entry.installedAt ?? timestamp,
          updatedAt: timestamp,
        };
        const nextRuntime = yield* buildRuntimeFromEntry(entry);
        dismissedBuiltins.delete(staged.manifest.id);
        swapPluginRuntime(nextRuntime);
        yield* persistRegistryEffect();
        const snapshot = yield* publishSnapshot(true);
        return { kind: "snapshot", snapshot };
      }

      case "setEnabled": {
        const unloaded = unloadedEntries.get(input.pluginId);
        if (!runtimes.has(input.pluginId) && unloaded) {
          if (unloaded.enabled === input.enabled) {
            return { kind: "snapshot", snapshot: buildSnapshot() };
          }
          const previousEntry = unloaded;
          unloadedEntries.set(input.pluginId, {
            ...unloaded,
            enabled: input.enabled,
            updatedAt: nowIso(),
          });
          const persistOutcome = yield* persistRegistryEffect().pipe(Effect.result);
          if (persistOutcome._tag === "Failure") {
            unloadedEntries.set(input.pluginId, previousEntry);
            return yield* persistOutcome.failure;
          }
          const snapshot = yield* publishSnapshot(true);
          return { kind: "snapshot", snapshot };
        }
        const rt = yield* requireRuntime(input.pluginId);
        if (rt.entry.enabled === input.enabled) {
          return { kind: "snapshot", snapshot: buildSnapshot() };
        }
        const previousEntry = rt.entry;
        rt.entry = {
          ...rt.entry,
          enabled: input.enabled,
          updatedAt: nowIso(),
        };
        const persistOutcome = yield* persistRegistryEffect().pipe(Effect.result);
        if (persistOutcome._tag === "Failure") {
          rt.entry = previousEntry;
          return yield* persistOutcome.failure;
        }
        if (!input.enabled) {
          rt.cancelSource.abort();
          rt.cancelSource = createPluginCancellationSource();
        } else {
          rt.consecutiveFailures = 0;
          rt.circuitBrokenUntilMs = null;
          rt.lastError = null;
          rt.lastHealth = null;
        }
        const snapshot = yield* publishSnapshot(true);
        return { kind: "snapshot", snapshot };
      }

      case "updateConfig": {
        const rt = yield* requireRuntime(input.pluginId);
        const nextConfig = sanitizeConfigValues(rt.manifest, input.values, rt.config);
        yield* writePluginConfigEffect(rt.entry.id, nextConfig);

        const previousEntry = rt.entry;
        const previousConfig = rt.config;
        rt.config = nextConfig;

        if (input.secretUpdates) {
          const properties = rt.manifest.configSchema?.properties ?? {};
          for (const [key, secretValue] of Object.entries(input.secretUpdates)) {
            if (!properties[key]?.["x-t4-secret"]) continue;
            const secretKey = pluginSecretName(rt.entry.id, key);
            if (secretValue === null || secretValue.length === 0) {
              yield* secretStore.remove(secretKey).pipe(Effect.ignore);
            } else {
              yield* secretStore.set(secretKey, textEncoder.encode(secretValue)).pipe(
                Effect.mapError(
                  (cause) =>
                    new T4PluginError({
                      code: "execution",
                      message: `Failed to save plugin secret '${key}': ${cause.message}`,
                    }),
                ),
              );
            }
          }
          rt.configuredSecretKeys = yield* loadConfiguredSecretKeys(rt.entry.id, rt.manifest);
        }

        rt.entry = { ...rt.entry, updatedAt: nowIso() };
        const persistOutcome = yield* persistRegistryEffect().pipe(Effect.result);
        if (persistOutcome._tag === "Failure") {
          rt.entry = previousEntry;
          rt.config = previousConfig;
          return yield* persistOutcome.failure;
        }

        rt.cache.clear();
        rt.consecutiveFailures = 0;
        rt.circuitBrokenUntilMs = null;
        rt.lastError = null;
        rt.lastHealth = null;
        const snapshot = yield* publishSnapshot(true);
        return { kind: "snapshot", snapshot };
      }

      case "checkHealth": {
        const rt = yield* requireRuntime(input.pluginId);
        const health = yield* runHealthCheck(rt, input.verify === true);
        const snapshot = yield* publishSnapshot(false);
        return { kind: "health", pluginId: rt.entry.id, health, snapshot };
      }

      case "readLogs": {
        if (!runtimes.has(input.pluginId) && !unloadedEntries.has(input.pluginId)) {
          return yield* new T4PluginError({
            code: "not_found",
            message: `Plugin '${input.pluginId}' is not installed.`,
          });
        }
        const lines = readPluginLogTail(
          resolvePluginLogPath(layout, input.pluginId),
          input.tailLines ?? 120,
        );
        return {
          kind: "logs",
          logs: { pluginId: input.pluginId, lines },
        };
      }

      case "clearCache": {
        const rt = yield* requireRuntime(input.pluginId);
        rt.cache.clear();
        const snapshot = yield* publishSnapshot(true);
        return { kind: "snapshot", snapshot };
      }

      case "resetCircuitBreaker": {
        const rt = yield* requireRuntime(input.pluginId);
        rt.consecutiveFailures = 0;
        rt.circuitBrokenUntilMs = null;
        rt.lastError = null;
        rt.lastHealth = null;
        const snapshot = yield* publishSnapshot(true);
        return { kind: "snapshot", snapshot };
      }

      case "uninstall": {
        const rt = runtimes.get(input.pluginId);
        const unloaded = unloadedEntries.get(input.pluginId);
        if (!rt && !unloaded) {
          return yield* new T4PluginError({
            code: "not_found",
            message: `Plugin '${input.pluginId}' is not installed.`,
          });
        }
        // Remove from live map first so no concurrent resolve can reopen cache.sqlite while cleaning up.
        runtimes.delete(input.pluginId);
        unloadedEntries.delete(input.pluginId);
        unloadedErrors.delete(input.pluginId);
        if (builtinsById.has(input.pluginId)) {
          dismissedBuiltins.add(input.pluginId);
        }
        if (rt) {
          rt.cancelSource.abort();
          rt.cache.deleteDatabase();

          const properties = rt.manifest.configSchema?.properties ?? {};
          for (const [key, prop] of Object.entries(properties)) {
            if (!prop["x-t4-secret"]) continue;
            yield* secretStore.remove(pluginSecretName(rt.entry.id, key)).pipe(Effect.ignore);
          }
        }

        removePluginFilesystemArtifacts(layout, input.pluginId);
        yield* persistRegistryEffect();
        const snapshot = yield* publishSnapshot(true);
        return { kind: "snapshot", snapshot };
      }
    }
  });

  const subscribe: T4PluginService["Service"]["subscribe"] = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before snapshotting so updates emitted between snapshot and stream start are not dropped.
        const subscription = yield* PubSub.subscribe(pubsub);
        const initial = buildSnapshot();
        return Stream.concat(Stream.succeed(initial), Stream.fromSubscription(subscription));
      }),
    );

  return {
    getSnapshot: () => Effect.sync(buildSnapshot),
    subscribe,
    resolveLinks,
    runCommand,
  };
});

export const makeLayerWithBuiltins = (builtins: ReadonlyArray<T4BuiltinPluginBundle>) =>
  Layer.effect(T4PluginService, makeWithBuiltins(builtins));

export const layer = makeLayerWithBuiltins(getBuiltinPluginBundles());
