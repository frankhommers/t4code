import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "../baseSchemas.ts";

export const T4_PLUGIN_API_VERSION = "1.0.0";
export const T4_PLUGIN_MAX_BATCH_URLS = 200;
export const T4_PLUGIN_MAX_ICON_BYTES = 32 * 1024;
export const T4_PLUGIN_MAX_TOTAL_ICONS_BYTES = 256 * 1024;
export const T4_PLUGIN_MAX_LOG_TAIL_LINES = 500;
export const T4_PLUGIN_DEFAULT_CACHE_MAX_ENTRIES = 5_000;
export const T4_PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{1,63}$/;

export const T4PluginId = TrimmedNonEmptyString.check(Schema.isPattern(T4_PLUGIN_ID_PATTERN)).pipe(
  Schema.brand("T4PluginId"),
);
export type T4PluginId = typeof T4PluginId.Type;

export const T4PluginExecutionKind = Schema.Literals(["data", "exec"]);
export type T4PluginExecutionKind = typeof T4PluginExecutionKind.Type;

export const T4PluginSourceKind = Schema.Literals(["builtin", "local"]);
export type T4PluginSourceKind = typeof T4PluginSourceKind.Type;

export const T4PluginStatus = Schema.Literals(["disabled", "enabled", "degraded", "error"]);
export type T4PluginStatus = typeof T4PluginStatus.Type;

export const T4PluginStorageCapability = Schema.Literals(["cache", "files", "secrets"]);
export type T4PluginStorageCapability = typeof T4PluginStorageCapability.Type;

export const T4PluginPermissions = Schema.Struct({
  exec: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  network: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  storage: Schema.optionalKey(Schema.Array(T4PluginStorageCapability)),
});
export type T4PluginPermissions = typeof T4PluginPermissions.Type;

export const T4PluginLinkRoute = Schema.Struct({
  path: TrimmedNonEmptyString,
  kind: TrimmedNonEmptyString,
  icon: TrimmedNonEmptyString,
  resolve: Schema.optionalKey(Schema.Boolean),
});
export type T4PluginLinkRoute = typeof T4PluginLinkRoute.Type;

export const T4PluginLinkResolverContribution = Schema.Struct({
  id: TrimmedNonEmptyString,
  hosts: Schema.Array(TrimmedNonEmptyString),
  hostsFromConfig: Schema.optionalKey(TrimmedNonEmptyString),
  routes: Schema.Array(T4PluginLinkRoute),
  batch: Schema.optionalKey(
    Schema.Struct({
      maxItems: PositiveInt,
    }),
  ),
});
export type T4PluginLinkResolverContribution = typeof T4PluginLinkResolverContribution.Type;

export const T4PluginConfigValue = Schema.Union([
  Schema.String,
  Schema.Boolean,
  Schema.Number,
  Schema.Array(Schema.String),
]);
export type T4PluginConfigValue = typeof T4PluginConfigValue.Type;

export const T4PluginConfigProperty = Schema.Struct({
  type: Schema.Literals(["string", "boolean", "integer", "array"]),
  title: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  default: Schema.optionalKey(T4PluginConfigValue),
  enum: Schema.optionalKey(Schema.Array(Schema.String)),
  items: Schema.optionalKey(
    Schema.Struct({
      type: Schema.Literal("string"),
    }),
  ),
  "x-t4-secret": Schema.optionalKey(Schema.Boolean),
});
export type T4PluginConfigProperty = typeof T4PluginConfigProperty.Type;

export const T4PluginConfigSchema = Schema.Struct({
  type: Schema.Literal("object"),
  properties: Schema.Record(Schema.String, T4PluginConfigProperty),
});
export type T4PluginConfigSchema = typeof T4PluginConfigSchema.Type;

export const T4PluginContributes = Schema.Struct({
  linkResolvers: Schema.optionalKey(Schema.Array(T4PluginLinkResolverContribution)),
});
export type T4PluginContributes = typeof T4PluginContributes.Type;

export const T4_PLUGIN_SUPPORTED_CONTRIBUTES_KEYS: ReadonlySet<string> = new Set(["linkResolvers"]);

export const T4PluginManifest = Schema.Struct({
  manifestVersion: Schema.Literal(1),
  id: T4PluginId,
  name: TrimmedNonEmptyString,
  version: TrimmedNonEmptyString,
  description: Schema.String,
  engines: Schema.optionalKey(
    Schema.Struct({
      t4PluginApi: TrimmedNonEmptyString,
    }),
  ),
  execution: T4PluginExecutionKind,
  main: Schema.optionalKey(TrimmedNonEmptyString),
  permissions: T4PluginPermissions,
  icons: Schema.Record(Schema.String, TrimmedNonEmptyString),
  contributes: T4PluginContributes,
  configSchema: Schema.optionalKey(T4PluginConfigSchema),
  storage: Schema.optionalKey(
    Schema.Struct({
      cacheMaxEntries: Schema.optionalKey(PositiveInt),
    }),
  ),
});
export type T4PluginManifest = typeof T4PluginManifest.Type;

export const T4PluginHealthStatus = Schema.Literals(["ok", "degraded", "error"]);
export type T4PluginHealthStatus = typeof T4PluginHealthStatus.Type;

export const T4PluginHealthResult = Schema.Struct({
  status: T4PluginHealthStatus,
  summary: Schema.String,
  details: Schema.optionalKey(Schema.Array(Schema.String)),
  checkedAt: IsoDateTime,
});
export type T4PluginHealthResult = typeof T4PluginHealthResult.Type;

export const T4InstalledPluginSummary = Schema.Struct({
  id: T4PluginId,
  name: Schema.String,
  version: Schema.String,
  description: Schema.String,
  source: T4PluginSourceKind,
  sourcePath: Schema.NullOr(Schema.String),
  execution: T4PluginExecutionKind,
  enabled: Schema.Boolean,
  status: T4PluginStatus,
  permissions: T4PluginPermissions,
  contributes: T4PluginContributes,
  configSchema: Schema.NullOr(T4PluginConfigSchema),
  config: Schema.Record(Schema.String, T4PluginConfigValue),
  configuredSecretKeys: Schema.Array(Schema.String),
  icons: Schema.Record(Schema.String, Schema.String),
  packageHash: Schema.String,
  installedAt: IsoDateTime,
  updatedAt: IsoDateTime,
  cacheEntries: NonNegativeInt,
  circuitBrokenUntil: Schema.NullOr(IsoDateTime),
  lastError: Schema.NullOr(Schema.String),
  lastHealth: Schema.NullOr(T4PluginHealthResult),
});
export type T4InstalledPluginSummary = typeof T4InstalledPluginSummary.Type;

export const T4BuiltinPluginCatalogItem = Schema.Struct({
  id: T4PluginId,
  name: Schema.String,
  version: Schema.String,
  description: Schema.String,
  execution: T4PluginExecutionKind,
  permissions: T4PluginPermissions,
  installed: Schema.Boolean,
  enabled: Schema.Boolean,
});
export type T4BuiltinPluginCatalogItem = typeof T4BuiltinPluginCatalogItem.Type;

export const T4PluginRegistrySnapshot = Schema.Struct({
  generation: NonNegativeInt,
  pluginsDisabledByEnv: Schema.Boolean,
  plugins: Schema.Array(T4InstalledPluginSummary),
  catalog: Schema.Array(T4BuiltinPluginCatalogItem),
});
export type T4PluginRegistrySnapshot = typeof T4PluginRegistrySnapshot.Type;

export const T4PluginLinkBadgeTone = Schema.Literals([
  "default",
  "info",
  "warning",
  "danger",
  "success",
]);
export type T4PluginLinkBadgeTone = typeof T4PluginLinkBadgeTone.Type;

export const T4PluginLinkBadge = Schema.Struct({
  label: TrimmedNonEmptyString,
  tone: Schema.optionalKey(T4PluginLinkBadgeTone),
});
export type T4PluginLinkBadge = typeof T4PluginLinkBadge.Type;

export const T4PluginResolvedLinkStatus = Schema.Literals([
  "ok",
  "forbidden",
  "not_found",
  "unsupported",
  "error",
]);
export type T4PluginResolvedLinkStatus = typeof T4PluginResolvedLinkStatus.Type;

export const T4PluginResolvedLink = Schema.Struct({
  url: Schema.String,
  pluginId: T4PluginId,
  resolverId: Schema.String,
  kind: Schema.String,
  status: T4PluginResolvedLinkStatus,
  title: Schema.NullOr(Schema.String),
  iconKey: Schema.NullOr(Schema.String),
  subtitle: Schema.NullOr(Schema.String),
  badges: Schema.Array(T4PluginLinkBadge),
  modifiedAt: Schema.NullOr(Schema.String),
  cached: Schema.Boolean,
  errorMessage: Schema.NullOr(Schema.String),
});
export type T4PluginResolvedLink = typeof T4PluginResolvedLink.Type;

export const T4PluginResolveLinksInput = Schema.Struct({
  urls: Schema.Array(Schema.String).check(Schema.isMaxLength(T4_PLUGIN_MAX_BATCH_URLS)),
  bypassCache: Schema.optionalKey(Schema.Boolean),
});
export type T4PluginResolveLinksInput = typeof T4PluginResolveLinksInput.Type;

export const T4PluginResolveLinksResult = Schema.Struct({
  generation: NonNegativeInt,
  items: Schema.Array(T4PluginResolvedLink),
});
export type T4PluginResolveLinksResult = typeof T4PluginResolveLinksResult.Type;

export const T4PluginInspectLocalResult = Schema.Struct({
  manifest: T4PluginManifest,
  packageHash: Schema.String,
  sourcePath: Schema.String,
  alreadyInstalled: Schema.Boolean,
  installedVersion: Schema.NullOr(Schema.String),
});
export type T4PluginInspectLocalResult = typeof T4PluginInspectLocalResult.Type;

export const T4PluginLogsResult = Schema.Struct({
  pluginId: T4PluginId,
  lines: Schema.Array(Schema.String),
});
export type T4PluginLogsResult = typeof T4PluginLogsResult.Type;

export const T4PluginCommandInput = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("installBuiltin"),
    pluginId: T4PluginId,
    approvePermissions: Schema.Literal(true),
  }),
  Schema.Struct({
    kind: Schema.Literal("inspectLocal"),
    sourcePath: TrimmedNonEmptyString,
  }),
  Schema.Struct({
    kind: Schema.Literal("installLocal"),
    sourcePath: TrimmedNonEmptyString,
    expectedPackageHash: TrimmedNonEmptyString,
    approvePermissions: Schema.Literal(true),
  }),
  Schema.Struct({
    kind: Schema.Literal("setEnabled"),
    pluginId: T4PluginId,
    enabled: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("updateConfig"),
    pluginId: T4PluginId,
    values: Schema.Record(Schema.String, T4PluginConfigValue),
    secretUpdates: Schema.optionalKey(Schema.Record(Schema.String, Schema.NullOr(Schema.String))),
  }),
  Schema.Struct({
    kind: Schema.Literal("checkHealth"),
    pluginId: T4PluginId,
    verify: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("readLogs"),
    pluginId: T4PluginId,
    tailLines: Schema.optionalKey(
      PositiveInt.check(Schema.isLessThanOrEqualTo(T4_PLUGIN_MAX_LOG_TAIL_LINES)),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("clearCache"),
    pluginId: T4PluginId,
  }),
  Schema.Struct({
    kind: Schema.Literal("resetCircuitBreaker"),
    pluginId: T4PluginId,
  }),
  Schema.Struct({
    kind: Schema.Literal("uninstall"),
    pluginId: T4PluginId,
  }),
]);
export type T4PluginCommandInput = typeof T4PluginCommandInput.Type;

export const T4PluginCommandResult = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("snapshot"),
    snapshot: T4PluginRegistrySnapshot,
  }),
  Schema.Struct({
    kind: Schema.Literal("inspectLocal"),
    inspection: T4PluginInspectLocalResult,
  }),
  Schema.Struct({
    kind: Schema.Literal("health"),
    pluginId: T4PluginId,
    health: T4PluginHealthResult,
    snapshot: T4PluginRegistrySnapshot,
  }),
  Schema.Struct({
    kind: Schema.Literal("logs"),
    logs: T4PluginLogsResult,
  }),
]);
export type T4PluginCommandResult = typeof T4PluginCommandResult.Type;

export const T4PluginErrorCode = Schema.Literals([
  "validation",
  "not_found",
  "conflict",
  "disabled",
  "execution",
  "unavailable",
]);
export type T4PluginErrorCode = typeof T4PluginErrorCode.Type;

export class T4PluginError extends Schema.TaggedError<T4PluginError>()("T4PluginError", {
  code: T4PluginErrorCode,
  message: Schema.String,
}) {}

export interface T4MatchedPluginLink {
  readonly pluginId: T4PluginId;
  readonly resolverId: string;
  readonly kind: string;
  readonly token: string;
  readonly key: string;
  readonly iconKey: string;
  readonly resolve: boolean;
  readonly host: string;
  readonly url: string;
}

function normalizeHostPattern(raw: string): string {
  return raw.trim().toLowerCase().replace(/\.+$/u, "");
}

export function matchPluginLinkHost(hostname: string, pattern: string): boolean {
  const normalizedHost = normalizeHostPattern(hostname);
  const normalizedPattern = normalizeHostPattern(pattern);
  if (!normalizedHost || !normalizedPattern) return false;
  if (normalizedPattern.startsWith("*.")) {
    const suffix = normalizedPattern.slice(2);
    if (!suffix || suffix.includes("*")) return false;
    return normalizedHost === suffix || normalizedHost.endsWith(`.${suffix}`);
  }
  if (normalizedPattern.includes("*")) return false;
  return normalizedHost === normalizedPattern;
}

export function matchPluginRoutePath(
  pathname: string,
  routePattern: string,
): { readonly token: string } | null {
  const routeSegments = routePattern.split("/").filter((segment) => segment.length > 0);
  const pathSegments = pathname.split("/").filter((segment) => segment.length > 0);
  if (routeSegments.length === 0 || routeSegments.length !== pathSegments.length) {
    return null;
  }
  let capturedToken: string | null = null;
  for (let index = 0; index < routeSegments.length; index += 1) {
    const routeSegment = routeSegments[index]!;
    const pathSegment = pathSegments[index]!;
    if (routeSegment.startsWith(":")) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(pathSegment).trim();
      } catch {
        return null;
      }
      if (!decoded || decoded.includes("/") || decoded.includes("..") || decoded.length > 256) {
        return null;
      }
      if (routeSegment === ":token" || capturedToken === null) {
        capturedToken = decoded;
      }
    } else if (routeSegment.toLowerCase() !== pathSegment.toLowerCase()) {
      return null;
    }
  }
  return capturedToken ? { token: capturedToken } : null;
}

export function buildEffectiveLinkResolverHosts(
  resolver: T4PluginLinkResolverContribution,
  config: Readonly<Record<string, T4PluginConfigValue>>,
): ReadonlyArray<string> {
  if (!resolver.hostsFromConfig) return resolver.hosts;
  const extra = config[resolver.hostsFromConfig];
  if (!Array.isArray(extra)) return resolver.hosts;
  const merged: string[] = [...resolver.hosts];
  for (const item of extra) {
    if (typeof item === "string" && item.trim().length > 0) {
      merged.push(item.trim());
    }
  }
  return merged;
}

export function matchPluginLinkUrl(
  rawUrl: string,
  plugins: ReadonlyArray<
    Pick<T4InstalledPluginSummary, "id" | "enabled" | "contributes" | "config">
  >,
): T4MatchedPluginLink | null {
  if (!rawUrl || rawUrl.length > 4096) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const host = normalizeHostPattern(parsed.hostname);
  if (!host) return null;

  for (const plugin of plugins) {
    if (!plugin.enabled) continue;
    const resolvers = plugin.contributes.linkResolvers;
    if (!resolvers || resolvers.length === 0) continue;
    for (const resolver of resolvers) {
      const hosts = buildEffectiveLinkResolverHosts(resolver, plugin.config);
      if (!hosts.some((pattern) => matchPluginLinkHost(host, pattern))) continue;
      for (const route of resolver.routes) {
        const matched = matchPluginRoutePath(parsed.pathname, route.path);
        if (!matched) continue;
        return {
          pluginId: plugin.id,
          resolverId: resolver.id,
          kind: route.kind,
          token: matched.token,
          key: `${route.kind}:${matched.token}`,
          iconKey: route.icon,
          resolve: route.resolve !== false,
          host,
          url: rawUrl,
        };
      }
    }
  }
  return null;
}

function normalizeUrlForBareLinkComparison(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const pathname = parsed.pathname.replace(/\/+$/u, "") || "/";
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return null;
  }
}

export function isBareExternalLinkText(
  plainText: string | null | undefined,
  href: string,
): boolean {
  if (!plainText) return false;
  const trimmed = plainText.trim();
  if (!trimmed) return false;
  if (trimmed === href.trim()) return true;
  const normalizedText = normalizeUrlForBareLinkComparison(trimmed);
  const normalizedHref = normalizeUrlForBareLinkComparison(href);
  if (normalizedText !== null && normalizedHref !== null) {
    return normalizedText === normalizedHref;
  }
  // Markdown autolink text can omit the scheme (e.g. "docs.example.com/doc/abc123").
  const withoutScheme = href.replace(/^https?:\/\//iu, "").replace(/\/+$/u, "");
  return trimmed.replace(/\/+$/u, "").toLowerCase() === withoutScheme.toLowerCase();
}
