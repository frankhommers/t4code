import {
  ProviderDriverKind,
  ProviderInstanceId,
  UsageLimitSourceError,
  type DetectMagpieGatewayResult,
  type HttpQuotaAccount,
  type ProviderInstanceMutation,
  type ServerProvider,
  type ServerProviderResetCredits,
  type ServerProviderUsageWindow,
  type ServerSettings,
  type ServerSettingsPatch,
  type UsageLimitHistoryPoint,
  type UsageLimitHistorySeries,
  type UsageLimitSourceAccount,
  type UsageLimitSourceBalance,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";

import { codexPlanLabel } from "../provider/CodexProvider.ts";

export const MAGPIE_AUTO_URL = "auto";
const DEFAULT_MAGPIE_URL = "http://127.0.0.1:3425";
const MAX_QUOTA_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_HISTORY_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_HISTORY_POINTS_PER_WINDOW = 80;
const SESSION_MINS = 5 * 60;
const WEEK_MINS = 7 * 24 * 60;
const MONTH_MINS = 30 * 24 * 60;

export interface MagpieEndpoint {
  readonly url: string;
  readonly managementKey: string;
}

export interface MagpieQuotaSnapshot {
  readonly origin?: string;
  readonly endpoint?: string;
  readonly accounts: ReadonlyArray<UsageLimitSourceAccount>;
  readonly quotaAccounts: ReadonlyArray<HttpQuotaAccount>;
  readonly balances: ReadonlyArray<UsageLimitSourceBalance>;
}

const GatewayFile = Schema.Struct({
  url: Schema.optional(Schema.String),
  addr: Schema.optional(Schema.String),
});

const HelloResponse = Schema.Struct({
  name: Schema.optional(Schema.String),
  version: Schema.optional(Schema.String),
});

const MagpieWindowHolds = Schema.Struct({
  since: Schema.optional(Schema.String),
});

const MagpieQuotaWindow = Schema.Struct({
  name: Schema.String,
  used: Schema.optional(Schema.Number),
  remaining: Schema.optional(Schema.Number),
  resetsAt: Schema.optional(Schema.String),
  unlimited: Schema.optional(Schema.Boolean),
  text: Schema.optional(Schema.Boolean),
  aside: Schema.optional(Schema.Boolean),
  display: Schema.optional(Schema.String),
  balance: Schema.optional(Schema.Unknown),
  holds: Schema.optional(Schema.NullOr(MagpieWindowHolds)),
});

const MagpieResetCreditEntry = Schema.Struct({
  id: Schema.optional(Schema.String),
  until: Schema.optional(Schema.String),
});

const MagpieResetCredits = Schema.Struct({
  count: Schema.Number,
  until: Schema.optional(Schema.String),
  each: Schema.optional(Schema.Array(MagpieResetCreditEntry)),
});

const MagpieBalancePart = Schema.Struct({
  label: Schema.String,
  text: Schema.String,
});

const MagpieQuotaEntry = Schema.Struct({
  provider: Schema.String,
  name: Schema.optional(Schema.String),
  kind: Schema.optional(Schema.String),
  plan: Schema.optional(Schema.String),
  user: Schema.optional(Schema.String),
  alias: Schema.optional(Schema.String),
  windows: Schema.optional(Schema.NullOr(Schema.Array(MagpieQuotaWindow))),
  balance: Schema.optional(Schema.String),
  balanceSplit: Schema.optional(Schema.NullOr(Schema.Array(MagpieBalancePart))),
  error: Schema.optional(Schema.String),
  asOf: Schema.optional(Schema.String),
  readAt: Schema.optional(Schema.String),
  resets: Schema.optional(Schema.NullOr(MagpieResetCredits)),
});

const MagpieQuotaResponse = Schema.Struct({
  data: Schema.Array(MagpieQuotaEntry),
});

const MagpieHistoryPoint = Schema.Struct({
  at: Schema.String,
  left: Schema.Number,
  start: Schema.optional(Schema.String),
  resetsAt: Schema.optional(Schema.String),
});

const MagpieHistoryLine = Schema.Struct({
  name: Schema.String,
  points: Schema.optional(Schema.NullOr(Schema.Array(MagpieHistoryPoint))),
});

const MagpieHistoryEntry = Schema.Struct({
  provider: Schema.String,
  user: Schema.optional(Schema.String),
  lines: Schema.optional(Schema.NullOr(Schema.Array(MagpieHistoryLine))),
});

const MagpieHistoryResponse = Schema.Struct({
  data: Schema.Array(MagpieHistoryEntry),
});

const MagpieErrorBody = Schema.Struct({
  error: Schema.optional(
    Schema.Union([
      Schema.String,
      Schema.Struct({
        code: Schema.optional(Schema.String),
        message: Schema.optional(Schema.String),
      }),
    ]),
  ),
  code: Schema.optional(Schema.String),
});

const decodeGatewayFile = Schema.decodeUnknownOption(Schema.fromJsonString(GatewayFile));
const decodeHello = Schema.decodeUnknownOption(Schema.fromJsonString(HelloResponse));
const decodeQuotaResponse = Schema.decodeUnknownEffect(Schema.fromJsonString(MagpieQuotaResponse));
const decodeHistoryResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(MagpieHistoryResponse),
);
const decodeErrorBody = Schema.decodeUnknownOption(Schema.fromJsonString(MagpieErrorBody));

const isUsageLimitSourceError = Schema.is(UsageLimitSourceError);

function normalizeIsoTimestamp(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const parsed = DateTime.make(value);
  return Option.isSome(parsed) ? DateTime.formatIso(parsed.value) : undefined;
}

function slugToken(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function normalizeBaseUrl(
  raw: string,
): { readonly origin: string; readonly endpoint: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  const parsed = URL.parse(withScheme);
  if (!parsed || !/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) {
    return null;
  }
  const pathname = parsed.pathname.replace(/(\/v1)?\/*$/i, "");
  return {
    origin: parsed.origin,
    endpoint: `${parsed.origin}${pathname}`,
  };
}

function nodeErrorCode(cause: unknown): string | undefined {
  for (let error = cause, depth = 0; error instanceof Error && depth < 3; depth += 1) {
    const code = (error as { readonly code?: unknown }).code;
    if (typeof code === "string" && /^[A-Z0-9_]{1,64}$/.test(code)) return code;
    error = error.cause;
  }
  return undefined;
}

function readLimitedBody(response: HttpClientResponse.HttpClientResponse, maxBytes: number) {
  let bytes = 0;
  return response.stream.pipe(
    Stream.mapEffect((chunk) => {
      bytes += chunk.byteLength;
      return bytes > maxBytes
        ? Effect.fail(
            new HttpClientError.DecodeError({
              request: response.request,
              response,
              description: `Magpie response exceeds ${maxBytes} bytes.`,
            }),
          )
        : Effect.succeed(chunk);
    }),
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (acc, chunk) => acc + chunk,
    ),
  );
}

function describeMagpieFailure(error: unknown, errorCode?: string): string {
  if (errorCode === "gateway_key_held") {
    return "The Magpie gateway key is restricted. Allow quota access with `magpie gateway-key quotas <id> on`.";
  }
  if (Cause.isTimeoutError(error)) return "Magpie gateway did not answer in time.";
  if (HttpClientError.isHttpClientError(error)) {
    const reason = error.reason;
    if (reason._tag === "StatusCodeError") {
      if (reason.response.status === 401 || reason.response.status === 403) {
        return `Magpie refused the request (HTTP ${reason.response.status}). For remote access, enable Share on local network in Magpie and configure a read-only gateway key.`;
      }
      return `Magpie answered with HTTP ${reason.response.status}.`;
    }
    const code = reason._tag === "TransportError" ? nodeErrorCode(reason.cause) : undefined;
    if (code === "ECONNREFUSED" || code === "ENOTFOUND") {
      return "Magpie gateway is not reachable.";
    }
    if (code !== undefined) return `Magpie request failed (${code}).`;
  }
  return "Could not read quotas from Magpie.";
}

export function mapMagpieProviderToDriver(provider: string): ProviderDriverKind | undefined {
  switch (provider.trim().toLowerCase()) {
    case "claude":
      return ProviderDriverKind.make("claudeAgent");
    case "codex":
      return ProviderDriverKind.make("codex");
    case "grok":
      return ProviderDriverKind.make("grok");
    case "cursor":
      return ProviderDriverKind.make("cursor");
    case "opencode":
      return ProviderDriverKind.make("opencode");
    case "pi":
      return ProviderDriverKind.make("pi");
    case "muse":
      return ProviderDriverKind.make("muse");
    case "antigravity":
    case "agy-cli":
      return ProviderDriverKind.make("antigravity");
    default:
      return undefined;
  }
}

function inferWindowKindAndDuration(
  name: string,
  sinceIso: string | undefined,
  resetsAtIso: string | undefined,
): {
  readonly kind: ServerProviderUsageWindow["kind"];
  readonly windowDurationMins?: number;
} {
  const lower = name.trim().toLowerCase();
  if (/\b5\s*h(?:ours?|r)?\b/.test(lower) || lower === "session") {
    return { kind: "session", windowDurationMins: SESSION_MINS };
  }
  if (/\b7\s*d(?:ays?)?\b/.test(lower) || /\bweekly\b/.test(lower)) {
    return { kind: "weekly", windowDurationMins: WEEK_MINS };
  }
  if (/\b30\s*d(?:ays?)?\b/.test(lower) || /\bmonthly\b/.test(lower)) {
    return { kind: "monthly", windowDurationMins: MONTH_MINS };
  }
  const sinceMs = sinceIso ? Date.parse(sinceIso) : Number.NaN;
  const resetsMs = resetsAtIso ? Date.parse(resetsAtIso) : Number.NaN;
  if (Number.isFinite(sinceMs) && Number.isFinite(resetsMs) && resetsMs > sinceMs) {
    const mins = Math.round((resetsMs - sinceMs) / 60_000);
    if (mins >= 27 * 24 * 60) return { kind: "monthly", windowDurationMins: mins };
    if (mins >= 6 * 24 * 60) return { kind: "weekly", windowDurationMins: mins };
    if (mins >= 60) return { kind: "session", windowDurationMins: mins };
    if (mins > 0) return { kind: "other", windowDurationMins: mins };
  }
  return { kind: "other" };
}

export function mapMagpieWindowIdentity(
  driver: ProviderDriverKind | undefined,
  rawName: string,
  sinceIso?: string,
  resetsAtIso?: string,
): {
  readonly id: string;
  readonly kind: ServerProviderUsageWindow["kind"];
  readonly label: string;
  readonly windowDurationMins?: number;
} {
  const name = rawName.trim();
  const inferred = inferWindowKindAndDuration(name, sinceIso, resetsAtIso);

  if (driver === "claudeAgent") {
    const scopedMatch = name.match(/^7\s*days?\s*[·•-]\s*(.+)$/i);
    if (scopedMatch?.[1]) {
      const modelName = scopedMatch[1].trim();
      return {
        id: `seven_day_${slugToken(modelName) || "scoped"}`,
        kind: "weekly",
        label: `Weekly · ${modelName}`,
        windowDurationMins: WEEK_MINS,
      };
    }
    if (inferred.kind === "session") {
      return {
        id: "five_hour",
        kind: "session",
        label: "Session",
        windowDurationMins: inferred.windowDurationMins ?? SESSION_MINS,
      };
    }
    if (inferred.kind === "weekly") {
      return {
        id: "seven_day",
        kind: "weekly",
        label: "Weekly",
        windowDurationMins: inferred.windowDurationMins ?? WEEK_MINS,
      };
    }
  }

  if (driver === "codex") {
    if (inferred.kind === "session") {
      return {
        id: "primary",
        kind: "session",
        label: "Session",
        windowDurationMins: inferred.windowDurationMins ?? SESSION_MINS,
      };
    }
    if (inferred.kind === "weekly") {
      return {
        id: "secondary",
        kind: "weekly",
        label: "Weekly",
        windowDurationMins: inferred.windowDurationMins ?? WEEK_MINS,
      };
    }
    if (inferred.kind === "monthly") {
      return {
        id: "primary",
        kind: "monthly",
        label: "Monthly",
        windowDurationMins: inferred.windowDurationMins ?? MONTH_MINS,
      };
    }
  }

  if (driver === "grok" && (inferred.kind === "weekly" || inferred.kind === "monthly")) {
    return {
      id: "subscription",
      kind: inferred.kind,
      label: inferred.kind === "weekly" ? "Weekly" : "Monthly",
      ...(inferred.windowDurationMins !== undefined
        ? { windowDurationMins: inferred.windowDurationMins }
        : {}),
    };
  }

  if (driver === "cursor") {
    const lower = name.toLowerCase();
    if (lower === "total" || lower === "overall") {
      return {
        id: "totalPercentUsed",
        kind: "monthly",
        label: "Overall",
        ...(inferred.windowDurationMins !== undefined
          ? { windowDurationMins: inferred.windowDurationMins }
          : {}),
      };
    }
    if (lower === "cursor models" || lower === "auto") {
      return {
        id: "autoPercentUsed",
        kind: "monthly",
        label: "Cursor Models",
        ...(inferred.windowDurationMins !== undefined
          ? { windowDurationMins: inferred.windowDurationMins }
          : {}),
      };
    }
    if (lower === "other models" || lower === "api") {
      return {
        id: "apiPercentUsed",
        kind: "monthly",
        label: "Other Models",
        ...(inferred.windowDurationMins !== undefined
          ? { windowDurationMins: inferred.windowDurationMins }
          : {}),
      };
    }
  }

  return {
    id: slugToken(name) || "window",
    kind: inferred.kind,
    label: name || "Usage",
    ...(inferred.windowDurationMins !== undefined
      ? { windowDurationMins: inferred.windowDurationMins }
      : {}),
  };
}

function mapMagpiePlan(driver: ProviderDriverKind, plan: string | undefined): string | undefined {
  const trimmed = plan?.trim();
  if (!trimmed) return undefined;
  if (driver === "codex") return codexPlanLabel(trimmed);
  if (driver === "claudeAgent") {
    const lower = trimmed.toLowerCase();
    if (lower === "max") return "Max";
    if (lower === "pro") return "Pro";
    if (lower === "ultra") return "Ultra";
  }
  return trimmed;
}

function mapMagpieResetCredits(
  resets: typeof MagpieResetCredits.Type | null | undefined,
): ServerProviderResetCredits | undefined {
  if (!resets || !Number.isFinite(resets.count) || resets.count <= 0) return undefined;
  const nextExpiresAt =
    normalizeIsoTimestamp(resets.until) ?? normalizeIsoTimestamp(resets.each?.[0]?.until);
  // Magpie reset credits are display-only; omitting nextCreditId prevents older clients from
  // wiring a broken hub redeem button or overriding native reset credit redemption.
  return {
    availableCount: Math.max(0, Math.floor(resets.count)),
    ...(nextExpiresAt ? { nextExpiresAt } : {}),
  };
}

function mapMagpieWindows(
  driver: ProviderDriverKind | undefined,
  rawWindows: ReadonlyArray<typeof MagpieQuotaWindow.Type> | null | undefined,
): ReadonlyArray<ServerProviderUsageWindow> {
  if (!rawWindows || rawWindows.length === 0) return [];
  const usedIds = new Set<string>();
  const windows: ServerProviderUsageWindow[] = [];

  for (const raw of rawWindows) {
    // Per magpie-api spec, text/balance/unlimited entries do not represent percentage readings.
    if (raw.text === true || raw.unlimited === true || raw.balance != null) continue;
    const rawUsed =
      typeof raw.used === "number" && Number.isFinite(raw.used)
        ? raw.used
        : typeof raw.remaining === "number" && Number.isFinite(raw.remaining)
          ? 100 - raw.remaining
          : undefined;
    if (rawUsed === undefined) continue;
    const resetsAt = normalizeIsoTimestamp(raw.resetsAt);
    const identity = mapMagpieWindowIdentity(driver, raw.name, raw.holds?.since, resetsAt);
    let id = identity.id;
    for (let suffix = 2; usedIds.has(id); suffix += 1) {
      id = `${identity.id}_${suffix}`;
    }
    usedIds.add(id);
    windows.push({
      id,
      kind: identity.kind,
      label: identity.label,
      usedPercent: clampPercent(rawUsed),
      ...(resetsAt ? { resetsAt } : {}),
      ...(identity.windowDurationMins !== undefined
        ? { windowDurationMins: identity.windowDurationMins }
        : {}),
    });
  }
  return windows;
}

function isAntigravityIntentionalSkip(provider: string, error: string | undefined): boolean {
  const lowerProvider = provider.trim().toLowerCase();
  if (lowerProvider !== "antigravity" && lowerProvider !== "agy-cli") return false;
  const lowerError = error?.trim().toLowerCase() ?? "";
  return lowerError.includes("usage not read") || lowerError.includes("account at risk");
}

function entryIdentity(entry: typeof MagpieQuotaEntry.Type, index: number): string {
  const base = slugToken(entry.provider) || "provider";
  const qualifier = entry.user?.trim() || entry.alias?.trim() || entry.name?.trim();
  return qualifier ? `${base}:${qualifier}` : `${base}:${index}`;
}

export function mapMagpieQuotaEntries(
  entries: ReadonlyArray<typeof MagpieQuotaEntry.Type>,
  nowIso: string,
): Pick<MagpieQuotaSnapshot, "accounts" | "quotaAccounts" | "balances"> {
  const accounts: UsageLimitSourceAccount[] = [];
  const quotaAccounts: HttpQuotaAccount[] = [];
  const balances: UsageLimitSourceBalance[] = [];

  for (const [index, entry] of entries.entries()) {
    const providerKey = entry.provider.trim().toLowerCase();
    if (!providerKey) continue;

    const checkedAt =
      normalizeIsoTimestamp(entry.readAt) ?? normalizeIsoTimestamp(entry.asOf) ?? nowIso;
    const id = entryIdentity(entry, index);

    if (entry.balance?.trim()) {
      const split = (entry.balanceSplit ?? [])
        .filter((part) => part.label.trim().length > 0 && part.text.trim().length > 0)
        .map((part) => ({ label: part.label.trim(), text: part.text.trim() }));
      balances.push({
        id,
        provider: providerKey,
        label: entry.alias?.trim() || entry.name?.trim() || entry.provider.trim(),
        balance: entry.balance.trim(),
        ...(split.length > 0 ? { split } : {}),
        checkedAt,
      });
      if (entry.kind === "balance") continue;
    }

    const driver = mapMagpieProviderToDriver(providerKey);
    const windows = mapMagpieWindows(driver, entry.windows);

    if (driver !== undefined) {
      if (windows.length === 0 && isAntigravityIntentionalSkip(providerKey, entry.error)) {
        continue;
      }
      const email = entry.user?.trim() || undefined;
      const plan = mapMagpiePlan(driver, entry.plan);
      const resetCredits = mapMagpieResetCredits(entry.resets);

      if (windows.length > 0) {
        accounts.push({
          id,
          driver,
          ...(email ? { email } : {}),
          ...(plan ? { plan } : {}),
          usageLimits: {
            ...makeUsageLimits({ checkedAt, windows }),
            ...(resetCredits ? { resetCredits } : {}),
          },
        });
      } else if (entry.error?.trim()) {
        accounts.push({
          id,
          driver,
          ...(email ? { email } : {}),
          ...(plan ? { plan } : {}),
          usageLimits: makeUnavailableUsageLimits({
            checkedAt,
            reason: "probeFailed",
            message: entry.error.trim(),
          }),
        });
      }
      continue;
    }

    if (windows.length > 0) {
      const displayName = entry.name?.trim() || entry.provider.trim();
      const qualifier = entry.user?.trim() || entry.alias?.trim();
      const label =
        qualifier && qualifier.toLowerCase() !== displayName.toLowerCase()
          ? `${displayName} · ${qualifier}`
          : displayName;
      quotaAccounts.push({
        id,
        label,
        windows: windows.map(
          ({ id: windowId, kind, label: windowLabel, usedPercent, resetsAt }) => ({
            id: windowId,
            kind,
            label: windowLabel,
            usedPercent,
            ...(resetsAt ? { resetsAt } : {}),
          }),
        ),
      });
    }
  }

  return { accounts, quotaAccounts, balances };
}

export function downsampleHistoryPoints(
  points: ReadonlyArray<UsageLimitHistoryPoint>,
  maxPoints = MAX_HISTORY_POINTS_PER_WINDOW,
): ReadonlyArray<UsageLimitHistoryPoint> {
  if (points.length <= 2) return points;
  const sorted = [...points].sort((a, b) => a.at - b.at);

  // Collapse flat plateaus while preserving the start and end of every unchanged stretch.
  const compressed: UsageLimitHistoryPoint[] = [];
  for (let i = 0; i < sorted.length; i += 1) {
    const point = sorted[i]!;
    const prev = compressed.at(-1);
    const next = sorted[i + 1];
    if (
      prev !== undefined &&
      next !== undefined &&
      prev.remaining === point.remaining &&
      next.remaining === point.remaining
    ) {
      continue;
    }
    compressed.push(point);
  }

  if (compressed.length <= maxPoints) return compressed;

  // Bucketed min/max thinning keeps first, last, and every sharp drop intact under the cap.
  const innerLimit = Math.max(2, maxPoints - 2);
  const inner = compressed.slice(1, -1);
  const bucketSize = inner.length / innerLimit;
  const sampled: UsageLimitHistoryPoint[] = [compressed[0]!];
  for (let bucket = 0; bucket < innerLimit; bucket += 1) {
    const start = Math.floor(bucket * bucketSize);
    const end = Math.min(inner.length, Math.max(start + 1, Math.floor((bucket + 1) * bucketSize)));
    const slice = inner.slice(start, end);
    if (slice.length === 0) continue;
    // Pick the lowest remaining point in the bucket so steep drops stay visible.
    let representative = slice[slice.length - 1]!;
    for (const candidate of slice) {
      if (candidate.remaining < representative.remaining) {
        representative = candidate;
      }
    }
    sampled.push(representative);
  }
  sampled.push(compressed.at(-1)!);
  return sampled;
}

export function mapMagpieHistoryEntries(
  entries: ReadonlyArray<typeof MagpieHistoryEntry.Type>,
  nowMs: number,
): ReadonlyArray<UsageLimitHistorySeries> {
  const byKey = new Map<
    string,
    {
      readonly latestAt: number;
      readonly series: UsageLimitHistorySeries;
    }
  >();

  for (const entry of entries) {
    const providerKey = entry.provider.trim().toLowerCase();
    if (!providerKey) continue;
    const driver = mapMagpieProviderToDriver(providerKey);
    if (!driver) continue;

    for (const line of entry.lines ?? []) {
      const rawPoints = line.points ?? [];
      if (rawPoints.length === 0) continue;

      const parsed = rawPoints.flatMap((point) => {
        const at = Date.parse(point.at);
        if (!Number.isFinite(at) || !Number.isFinite(point.left)) return [];
        const resetsMs = point.resetsAt ? Date.parse(point.resetsAt) : Number.NaN;
        const startMs = point.start ? Date.parse(point.start) : Number.NaN;
        return [
          {
            at,
            remaining: clampPercent(Math.round(point.left * 10) / 10),
            resetsAt: point.resetsAt,
            resetsMs,
            start: point.start,
            startMs,
          },
        ];
      });
      if (parsed.length === 0) continue;

      parsed.sort((a, b) => a.at - b.at);
      const latest = parsed.at(-1)!;

      // Keep only points belonging to the active cycle so old reset cycles never distort the curve.
      if (Number.isFinite(latest.resetsMs) && latest.resetsMs <= nowMs - 60_000) {
        continue;
      }
      const cyclePoints = Number.isFinite(latest.resetsMs)
        ? parsed.filter(
            (point) =>
              (Number.isFinite(point.resetsMs) &&
                Math.abs(point.resetsMs - latest.resetsMs) <= 120_000) ||
              (Number.isFinite(latest.startMs) &&
                point.at >= latest.startMs &&
                point.at <= latest.resetsMs),
          )
        : parsed;

      const identity = mapMagpieWindowIdentity(
        driver,
        line.name,
        latest.start,
        normalizeIsoTimestamp(latest.resetsAt),
      );
      const downsampled = downsampleHistoryPoints(
        cyclePoints.map((point) => ({ at: point.at, remaining: point.remaining })),
      );
      if (downsampled.length === 0) continue;

      const key = `${driver}:${identity.id}`;
      const existing = byKey.get(key);
      if (!existing || latest.at > existing.latestAt) {
        byKey.set(key, {
          latestAt: latest.at,
          series: {
            driver,
            windowId: identity.id,
            windowKind: identity.kind,
            points: [...downsampled],
          },
        });
      }
    }
  }

  return [...byKey.values()].map((entry) => entry.series);
}

export const makeMagpieApi = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient;
  const fsOption = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathOption = yield* Effect.serviceOption(Path.Path);

  const gatewayFileCandidates = (): ReadonlyArray<string> => {
    if (Option.isNone(pathOption)) return [];
    const path = pathOption.value;
    const candidates: string[] = [];
    const magpieDir = process.env.MAGPIE_CONFIG_DIR?.trim();
    if (magpieDir) candidates.push(path.join(magpieDir, "gateway.json"));
    const xdg = process.env.XDG_CONFIG_HOME?.trim();
    if (xdg) candidates.push(path.join(xdg, "magpie", "gateway.json"));
    const home = process.env.HOME?.trim() || process.env.USERPROFILE?.trim();
    if (home) candidates.push(path.join(home, ".config", "magpie", "gateway.json"));
    return [...new Set(candidates)];
  };

  const readGatewayFileUrl = Effect.fn("MagpieApi.readGatewayFileUrl")(function* () {
    if (Option.isNone(fsOption)) return null;
    const fs = fsOption.value;
    for (const filePath of gatewayFileCandidates()) {
      const content = yield* fs.readFileString(filePath).pipe(Effect.option);
      if (Option.isNone(content)) continue;
      const decoded = decodeGatewayFile(content.value);
      if (Option.isNone(decoded)) continue;
      const rawUrl = decoded.value.url?.trim() || decoded.value.addr?.trim();
      if (!rawUrl) continue;
      const normalized = normalizeBaseUrl(rawUrl);
      if (normalized) return normalized;
    }
    return null;
  });

  const probeHello = Effect.fn("MagpieApi.probeHello")(function* (
    baseUrl: string,
    timeout: "1 second" | "2 seconds",
  ) {
    const response = yield* client
      .execute(
        HttpClientRequest.get(`${baseUrl}/api/hello`).pipe(
          HttpClientRequest.setHeader("Accept", "application/json"),
        ),
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((res) => readLimitedBody(res, 64 * 1024)),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.timeout(timeout),
        Effect.option,
      );
    if (Option.isNone(response)) return null;
    const decoded = decodeHello(response.value);
    if (Option.isNone(decoded) || decoded.value.name?.toLowerCase() !== "magpie") return null;
    return {
      version: decoded.value.version?.trim() || undefined,
    };
  });

  const detectLocalGateway = Effect.fn("MagpieApi.detectLocalGateway")(
    function* (): Effect.fn.Return<DetectMagpieGatewayResult> {
      const fromFile = yield* readGatewayFileUrl();
      if (fromFile) {
        const hello = yield* probeHello(fromFile.endpoint, "2 seconds");
        if (hello) {
          return {
            found: true,
            url: fromFile.endpoint,
            ...(hello.version ? { version: hello.version } : {}),
            source: "gatewayFile",
          };
        }
      }
      const fallback = normalizeBaseUrl(DEFAULT_MAGPIE_URL);
      if (fallback && fallback.endpoint !== fromFile?.endpoint) {
        const hello = yield* probeHello(fallback.endpoint, "1 second");
        if (hello) {
          return {
            found: true,
            url: fallback.endpoint,
            ...(hello.version ? { version: hello.version } : {}),
            source: "defaultPort",
          };
        }
      }
      return { found: false };
    },
  );

  const resolveEndpoints = Effect.fn("MagpieApi.resolveEndpoints")(function* (rawUrl: string) {
    if (rawUrl.trim().toLowerCase() === MAGPIE_AUTO_URL) {
      const candidates: Array<{ readonly origin: string; readonly endpoint: string }> = [];
      const fromFile = yield* readGatewayFileUrl();
      if (fromFile) candidates.push(fromFile);
      const fallback = normalizeBaseUrl(DEFAULT_MAGPIE_URL);
      if (fallback && fallback.endpoint !== fromFile?.endpoint) {
        candidates.push(fallback);
      }
      if (candidates.length > 0) return candidates;
      return yield* new UsageLimitSourceError({
        detail: "Could not locate a running local Magpie gateway.",
      });
    }
    const normalized = normalizeBaseUrl(rawUrl);
    if (!normalized) {
      return yield* new UsageLimitSourceError({ detail: "The Magpie gateway URL is not valid." });
    }
    return [normalized];
  });

  const executeJson = Effect.fn("MagpieApi.executeJson")(function* (
    rawUrl: string,
    managementKey: string,
    pathWithQuery: string,
    maxBytes: number,
    timeout: "10 seconds" | "15 seconds",
  ) {
    const candidates = yield* resolveEndpoints(rawUrl);
    const attemptTransport = (endpoint: string) => {
      const baseRequest = HttpClientRequest.get(`${endpoint}${pathWithQuery}`).pipe(
        HttpClientRequest.setHeader("Accept", "application/json"),
      );
      const request = managementKey
        ? baseRequest.pipe(HttpClientRequest.setHeader("Authorization", `Bearer ${managementKey}`))
        : baseRequest;
      return client.execute(request).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.timeout(timeout),
        Effect.map((response) => ({ request, response })),
      );
    };

    let selected = candidates[0]!;
    let firstAttempt = yield* Effect.result(attemptTransport(selected.endpoint));
    if (firstAttempt._tag === "Failure" && candidates.length > 1) {
      const fallbackCandidate = candidates[1]!;
      const fallbackAttempt = yield* Effect.result(attemptTransport(fallbackCandidate.endpoint));
      if (fallbackAttempt._tag === "Success") {
        selected = fallbackCandidate;
        firstAttempt = fallbackAttempt;
      }
    }
    if (firstAttempt._tag === "Failure") {
      return yield* new UsageLimitSourceError({
        detail: describeMagpieFailure(firstAttempt.failure),
      });
    }

    const { request, response } = firstAttempt.success;
    if (response.status < 200 || response.status >= 300) {
      const bodyText = yield* readLimitedBody(response, 32 * 1024).pipe(
        Effect.timeout("5 seconds"),
        Effect.orElseSucceed(() => ""),
      );
      const parsedError = decodeErrorBody(bodyText);
      const errorCode = Option.isSome(parsedError)
        ? (parsedError.value.code ??
          (typeof parsedError.value.error === "object" ? parsedError.value.error.code : undefined))
        : undefined;
      return yield* new UsageLimitSourceError({
        detail: describeMagpieFailure(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.StatusCodeError({ request, response }),
          }),
          errorCode,
        ),
      });
    }

    const text = yield* readLimitedBody(response, maxBytes).pipe(
      Effect.timeout(timeout),
      Effect.mapError(
        (error) => new UsageLimitSourceError({ detail: describeMagpieFailure(error) }),
      ),
    );
    return { resolved: selected, text };
  });

  const readQuotas = Effect.fn("MagpieApi.readQuotas")(function* (
    input: MagpieEndpoint & {
      readonly fresh?: boolean;
    },
  ): Effect.fn.Return<MagpieQuotaSnapshot, UsageLimitSourceError> {
    // Periodic polls use ?kept=1 to avoid triggering upstream vendor calls on a loop.
    const pathWithQuery = input.fresh === true ? "/v1/magpie/quotas" : "/v1/magpie/quotas?kept=1";
    const { resolved, text } = yield* executeJson(
      input.url,
      input.managementKey,
      pathWithQuery,
      MAX_QUOTA_RESPONSE_BYTES,
      input.fresh === true ? "15 seconds" : "10 seconds",
    );
    const decoded = yield* decodeQuotaResponse(text).pipe(
      Effect.mapError((error) =>
        isUsageLimitSourceError(error)
          ? error
          : new UsageLimitSourceError({ detail: "Magpie returned an unexpected quota response." }),
      ),
    );
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const mapped = mapMagpieQuotaEntries(decoded.data, nowIso);
    return {
      origin: resolved.origin,
      endpoint: resolved.endpoint,
      ...mapped,
    };
  });

  const readHistory = Effect.fn("MagpieApi.readHistory")(function* (
    input: MagpieEndpoint & {
      readonly days?: number;
    },
  ): Effect.fn.Return<ReadonlyArray<UsageLimitHistorySeries>, UsageLimitSourceError> {
    const days = Math.max(1, Math.min(45, Math.floor(input.days ?? 8)));
    const { text } = yield* executeJson(
      input.url,
      input.managementKey,
      `/v1/magpie/quotas/history?days=${days}`,
      MAX_HISTORY_RESPONSE_BYTES,
      "10 seconds",
    );
    const decoded = yield* decodeHistoryResponse(text).pipe(
      Effect.mapError((error) =>
        isUsageLimitSourceError(error)
          ? error
          : new UsageLimitSourceError({
              detail: "Magpie returned an unexpected quota history response.",
            }),
      ),
    );
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    return mapMagpieHistoryEntries(decoded.data, nowMs);
  });

  return { detectLocalGateway, readQuotas, readHistory };
});

export function projectUsageLimitSourcesForClient(
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  client: {
    readonly httpUsageLimitSources?: boolean;
    readonly magpieUsageLimitSources?: boolean;
  },
): ReadonlyArray<UsageLimitSourceSnapshot> {
  if (client.magpieUsageLimitSources === true) return sources;
  return sources.map((source) => {
    if (source.kind !== "magpie") return source;
    const { balances: _balances, quotaAccounts, ...base } = source;
    // Older http-aware clients check quotaAccounts.length for empty-source notices, so project as
    // http only when extra quota accounts exist; otherwise cliproxy avoids spurious notices.
    if (client.httpUsageLimitSources === true && quotaAccounts && quotaAccounts.length > 0) {
      return {
        ...base,
        kind: "http" as const,
        quotaAccounts,
      };
    }
    return {
      ...base,
      kind: "cliproxy" as const,
    };
  });
}

export function suppressMagpieManagedNativeLimits(
  providers: ReadonlyArray<ServerProvider>,
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
): ReadonlyArray<ServerProvider> {
  if (!sources.some((source) => source.kind === "magpie")) return providers;
  return providers.map((provider) => {
    if (provider.usageLimitSource !== "magpie" || provider.usageLimits === undefined) {
      return provider;
    }
    const { usageLimits: _usageLimits, ...rest } = provider;
    return rest;
  });
}

/**
 * Older clients strip unknown ProviderInstanceConfig keys such as usageLimitSource.
 * Preserve stored pins on upsert/patch so editing a provider on an older client never wipes them.
 */
export function preserveLegacyUsageLimitSourceUpdates(input: {
  readonly currentInstances: ServerSettings["providerInstances"];
  readonly patch: ServerSettingsPatch;
  readonly mutation: ProviderInstanceMutation | undefined;
}): {
  readonly patch: ServerSettingsPatch;
  readonly mutation: ProviderInstanceMutation | undefined;
} {
  let nextPatch = input.patch;
  let nextMutation = input.mutation;
  if (
    nextMutation?.operation === "upsert" &&
    nextMutation.instance.usageLimitSource === undefined
  ) {
    const storedSource = input.currentInstances[nextMutation.instanceId]?.usageLimitSource;
    if (storedSource !== undefined) {
      nextMutation = {
        ...nextMutation,
        instance: { ...nextMutation.instance, usageLimitSource: storedSource },
      };
    }
  }
  if (nextPatch.providerInstances !== undefined) {
    const preservedEntries = Object.fromEntries(
      Object.entries(nextPatch.providerInstances).map(([id, entry]) => {
        if (entry === null || entry.usageLimitSource !== undefined) {
          return [id, entry];
        }
        const storedSource = Object.hasOwn(input.currentInstances, id)
          ? input.currentInstances[ProviderInstanceId.make(id)]?.usageLimitSource
          : undefined;
        return [
          id,
          storedSource !== undefined ? { ...entry, usageLimitSource: storedSource } : entry,
        ];
      }),
    );
    nextPatch = { ...nextPatch, providerInstances: preservedEntries };
  }
  return { patch: nextPatch, mutation: nextMutation };
}
