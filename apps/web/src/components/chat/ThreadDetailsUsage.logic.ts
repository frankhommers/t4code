import {
  EnvironmentId,
  isProviderAvailable,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
  type UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import {
  antigravityWindowLimitsModel,
  collectLimitAccounts,
  collectLimitPools,
  collectProviderUsageLimits,
  displayLimitWindows,
  findMagpieAccountForProvider,
  hubRoutes,
  instanceHubs,
  type LimitPoolWindow,
} from "@t3tools/shared/usageLimits";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";

import { limitWindowVisibilityKey } from "../usage/usageLimitHistory";

export interface CrossEnvironmentUsageSource {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
}

export type ThreadDetailsLimits =
  | {
      readonly kind: "instance";
      readonly limits: ServerProviderUsageLimits;
      readonly sourceLabel?: string | null;
    }
  | {
      readonly kind: "pool";
      readonly windows: readonly LimitPoolWindow[];
      readonly sourceLabel?: string | null;
    };

export interface ResolveThreadDetailsLimitsOptions {
  readonly currentEnvironmentId?: EnvironmentId | null;
  readonly otherEnvironments?: readonly CrossEnvironmentUsageSource[];
  readonly hiddenWindowKeys?: readonly string[];
}

// collectLimitAccounts keys its input by environment; the card reads one, so any id serves.
const CARD_ENVIRONMENT = EnvironmentId.make("thread-details");

const WINDOW_KIND_ORDER: Record<ServerProviderUsageWindow["kind"], number> = {
  session: 0,
  weekly: 1,
  monthly: 2,
  other: 3,
};

const CURSOR_WINDOW_ORDER = ["autoPercentUsed", "apiPercentUsed", "totalPercentUsed"] as const;

function cursorWindowRank(id: string): number {
  const rank = CURSOR_WINDOW_ORDER.indexOf(id as (typeof CURSOR_WINDOW_ORDER)[number]);
  return rank < 0 ? CURSOR_WINDOW_ORDER.length : rank;
}

function hasDuplicateCursorTotalWindow(windows: readonly ServerProviderUsageWindow[]): boolean {
  if (windows.length !== 2) return false;
  const total = windows.find((window) => window.id === "totalPercentUsed");
  const auto = windows.find((window) => window.id === "autoPercentUsed");
  return (
    total !== undefined &&
    auto !== undefined &&
    total.kind === auto.kind &&
    total.usedPercent === auto.usedPercent &&
    total.resetsAt === auto.resetsAt
  );
}

function orderInstanceWindows(
  driver: ProviderDriverKind,
  windows: readonly ServerProviderUsageWindow[],
): readonly ServerProviderUsageWindow[] {
  if (driver === "antigravity") {
    return [...windows].toSorted(
      (left, right) =>
        Number(!left.id.startsWith("gemini-")) - Number(!right.id.startsWith("gemini-")) ||
        left.id
          .replace(/-(5h|weekly|quota)$/, "")
          .localeCompare(right.id.replace(/-(5h|weekly|quota)$/, "")) ||
        WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind],
    );
  }
  if (driver === "cursor") {
    const hasAuto = windows.some((window) => window.id === "autoPercentUsed");
    const hasApi = windows.some((window) => window.id === "apiPercentUsed");
    const hideTotal = (hasAuto && hasApi) || hasDuplicateCursorTotalWindow(windows);
    return windows
      .filter((window) => !hideTotal || window.id !== "totalPercentUsed")
      .toSorted((left, right) => cursorWindowRank(left.id) - cursorWindowRank(right.id));
  }
  return windows;
}

function filterHiddenInstanceWindows(
  driver: ProviderDriverKind,
  windows: readonly ServerProviderUsageWindow[],
  hiddenSet: ReadonlySet<string>,
): readonly ServerProviderUsageWindow[] {
  if (hiddenSet.size === 0) return windows;
  const driverKey = String(driver);
  const seenCodexKinds = new Set<ServerProviderUsageWindow["kind"]>();
  return windows.filter((window) => {
    if (hiddenSet.has(limitWindowVisibilityKey(driverKey, window.id))) return false;
    if (driver === "codex") {
      // Match /usage poolWindows: first window of a kind keys on `kind`, duplicates on `kind:id`.
      const poolWindowId = seenCodexKinds.has(window.kind)
        ? `${window.kind}:${window.id}`
        : window.kind;
      seenCodexKinds.add(window.kind);
      if (hiddenSet.has(limitWindowVisibilityKey(driverKey, poolWindowId))) return false;
    }
    return true;
  });
}

type InstanceFilterResult =
  | { readonly kind: "ok"; readonly limits: ServerProviderUsageLimits }
  | { readonly kind: "no-matching-model-windows" }
  | { readonly kind: "all-hidden" };

function filterInstanceLimits(
  driver: ProviderDriverKind,
  limits: ServerProviderUsageLimits,
  model: string | null,
  hiddenSet: ReadonlySet<string>,
): InstanceFilterResult {
  if (limitsNotice(limits) !== null) return { kind: "ok", limits };
  const modelFiltered =
    driver === "antigravity"
      ? limits.windows.filter((window) => antigravityWindowLimitsModel(window, model))
      : limits.windows;
  if (modelFiltered.length === 0) return { kind: "no-matching-model-windows" };
  const ordered = orderInstanceWindows(driver, modelFiltered);
  const visible = filterHiddenInstanceWindows(driver, ordered, hiddenSet);
  if (visible.length === 0) return { kind: "all-hidden" };
  const nextLimits =
    visible.length === limits.windows.length &&
    visible.every((window, index) => window === limits.windows[index])
      ? limits
      : { ...limits, windows: visible };
  return { kind: "ok", limits: nextLimits };
}

type PoolFilterResult =
  | { readonly kind: "ok"; readonly windows: readonly LimitPoolWindow[] }
  | { readonly kind: "no-matching-model-windows" }
  | { readonly kind: "all-hidden" };

function filterPoolWindows(
  windows: readonly LimitPoolWindow[],
  model: string | null,
  hiddenSet: ReadonlySet<string>,
): PoolFilterResult {
  const modelFiltered = windows.filter((window) => {
    const driver = window.members[0]?.account.driver;
    if (driver === "antigravity" && !antigravityWindowLimitsModel(window, model)) {
      return false;
    }
    return true;
  });
  if (modelFiltered.length === 0) return { kind: "no-matching-model-windows" };
  const visible = modelFiltered.filter((window) => {
    const driver = window.members[0]?.account.driver;
    if (driver === undefined) return true;
    return !hiddenSet.has(limitWindowVisibilityKey(String(driver), window.id));
  });
  return visible.length > 0 ? { kind: "ok", windows: visible } : { kind: "all-hidden" };
}

function normalizedEmail(provider: ServerProvider): string | null {
  const email = provider.auth.email?.trim().toLowerCase();
  return email && email.length > 0 ? email : null;
}

function normalizedWorkspaceId(provider: ServerProvider): string | null {
  const workspaceId = provider.auth.workspaceId?.trim();
  return workspaceId && workspaceId.length > 0 ? workspaceId : null;
}

function normalizedEndpoint(provider: ServerProvider): string | null {
  const raw = provider.auth.endpoint?.trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    const pathname = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin.toLowerCase()}${pathname}`;
  } catch {
    return raw.toLowerCase().replace(/\/+$/, "");
  }
}

function isLoopbackEndpoint(endpoint: string): boolean {
  try {
    const rawHost = new URL(endpoint).hostname.toLowerCase();
    const host = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
    return (
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host === "::1" ||
      host === "0:0:0:0:0:0:0:1" ||
      host === "0.0.0.0" ||
      host === "::" ||
      /^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(host) ||
      host.startsWith("::ffff:7f") ||
      host.startsWith("::ffff:127.")
    );
  } catch {
    return false;
  }
}

function isPeerProviderEligible(provider: ServerProvider): boolean {
  return provider.enabled && provider.installed && isProviderAvailable(provider);
}

function sameProviderAccount(local: ServerProvider, remote: ServerProvider): boolean {
  const localEndpoint = normalizedEndpoint(local);
  const remoteEndpoint = normalizedEndpoint(remote);
  if (localEndpoint !== null || remoteEndpoint !== null) {
    if (localEndpoint !== remoteEndpoint) return false;
    // Loopback endpoints identify a machine-local proxy/hub rather than a shared remote hub.
    if (localEndpoint !== null && isLoopbackEndpoint(localEndpoint)) {
      return false;
    }
  }

  const localEmail = normalizedEmail(local);
  const remoteEmail = normalizedEmail(remote);
  const localWorkspace = normalizedWorkspaceId(local);
  const remoteWorkspace = normalizedWorkspaceId(remote);

  if (localWorkspace !== null && remoteWorkspace !== localWorkspace) {
    return false;
  }
  if (localEmail !== null) {
    return remoteEmail === localEmail;
  }
  if (localWorkspace !== null) {
    return remoteWorkspace === localWorkspace;
  }
  return localEndpoint !== null && localEndpoint === remoteEndpoint;
}

interface CrossEnvironmentCandidate {
  readonly resolved: ThreadDetailsLimits;
  readonly checkedAtMs: number;
  readonly exactMatch: boolean;
}

type FallbackResolution =
  | { readonly kind: "resolved"; readonly limits: ThreadDetailsLimits }
  | { readonly kind: "all-hidden" }
  | { readonly kind: "none" };

function latestPoolCheckedAtMs(windows: readonly LimitPoolWindow[]): number {
  let latest = 0;
  for (const window of windows) {
    for (const member of window.members) {
      const ts = Date.parse(member.account.limits.checkedAt);
      if (Number.isFinite(ts) && ts > latest) latest = ts;
    }
  }
  return latest;
}

function resolveCrossEnvironmentFallback(
  localProvider: ServerProvider,
  model: string | null,
  options: ResolveThreadDetailsLimitsOptions,
  hiddenSet: ReadonlySet<string>,
  now: number,
): FallbackResolution {
  const peers = (options.otherEnvironments ?? []).filter(
    (env) => env.environmentId !== options.currentEnvironmentId,
  );
  if (peers.length === 0) return { kind: "none" };

  const localEmail = normalizedEmail(localProvider);
  const localWorkspace = normalizedWorkspaceId(localProvider);
  const localEndpoint = normalizedEndpoint(localProvider);
  const localHasIdentity = Boolean(localEmail || localWorkspace || localEndpoint);

  // Check workspace ambiguity across ALL eligible peers sharing local's email before dropping
  // failed probes so a failing teamB peer does not silently expose teamA's limits.
  if (localEmail !== null && localWorkspace === null) {
    const distinctWorkspaces = new Set<string>();
    for (const env of peers) {
      for (const remoteProvider of env.providers) {
        if (remoteProvider.driver !== localProvider.driver) continue;
        if (!isPeerProviderEligible(remoteProvider)) continue;
        if (normalizedEndpoint(remoteProvider) !== localEndpoint) continue;
        if (normalizedEmail(remoteProvider) !== localEmail) continue;
        const remoteWorkspace = normalizedWorkspaceId(remoteProvider);
        if (remoteWorkspace !== null) {
          distinctWorkspaces.add(remoteWorkspace);
        }
      }
    }
    if (distinctWorkspaces.size > 1) {
      return { kind: "none" };
    }
  }

  const candidates: CrossEnvironmentCandidate[] = [];
  let sawMatchingAllHidden = false;

  for (const env of peers) {
    const eligiblePeerProviders = env.providers.filter(isPeerProviderEligible);
    for (const remoteProvider of eligiblePeerProviders) {
      if (remoteProvider.driver !== localProvider.driver) continue;
      const exactMatch = sameProviderAccount(localProvider, remoteProvider);
      if (localHasIdentity && !exactMatch) continue;

      const report = collectProviderUsageLimits(
        remoteProvider.instanceId,
        eligiblePeerProviders,
        env.sources,
        now,
        model,
      );
      const limits =
        report?.accounts.find((entry) => entry.instanceId === remoteProvider.instanceId)?.limits ??
        remoteProvider.usageLimits;

      let matchedInstance = false;
      if (limits && limitsNotice(limits) === null) {
        const filtered = filterInstanceLimits(localProvider.driver, limits, model, hiddenSet);
        if (filtered.kind === "ok") {
          const checkedAtMs = Date.parse(filtered.limits.checkedAt);
          candidates.push({
            resolved: {
              kind: "instance",
              limits: filtered.limits,
              sourceLabel: env.label,
            },
            checkedAtMs: Number.isFinite(checkedAtMs) ? checkedAtMs : 0,
            exactMatch,
          });
          matchedInstance = true;
        } else if (filtered.kind === "all-hidden") {
          sawMatchingAllHidden = true;
          matchedInstance = true;
        }
      }

      if (!matchedInstance) {
        const peerHubs = instanceHubs(remoteProvider, env.sources);
        if (peerHubs.length > 0) {
          const pooled = hubPool(
            remoteProvider.driver,
            model,
            eligiblePeerProviders,
            peerHubs,
            now,
            hiddenSet,
            env.label,
          );
          if (pooled.kind === "resolved" && pooled.limits.kind === "pool") {
            candidates.push({
              resolved: pooled.limits,
              checkedAtMs: latestPoolCheckedAtMs(pooled.limits.windows),
              exactMatch,
            });
          } else if (pooled.kind === "all-hidden") {
            sawMatchingAllHidden = true;
          }
        }
      }
    }
  }

  if (candidates.length === 0) {
    return sawMatchingAllHidden ? { kind: "all-hidden" } : { kind: "none" };
  }

  const exactMatches = candidates.filter((candidate) => candidate.exactMatch);
  const selected = exactMatches.length > 0 ? exactMatches : candidates;
  const best = [...selected].toSorted((left, right) => right.checkedAtMs - left.checkedAtMs)[0];
  return best ? { kind: "resolved", limits: best.resolved } : { kind: "none" };
}

export function resolveThreadDetailsLimits(
  providerInstanceId: ProviderInstanceId | null,
  model: string | null,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
  options: ResolveThreadDetailsLimitsOptions = {},
): ThreadDetailsLimits | null {
  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  if (!provider) return null;
  const hiddenSet = new Set(options.hiddenWindowKeys ?? []);
  const report = collectProviderUsageLimits(provider.instanceId, providers, sources, now, model);
  // Only this instance's data: the report keeps one instance per login, and any other entry may be
  // a different login or workspace, so fall back to the instance's own snapshot.
  const own =
    report?.accounts.find((entry) => entry.instanceId === provider.instanceId)?.limits ??
    provider.usageLimits;

  let ownHadNoModelWindows = false;
  if (own && limitsNotice(own) === null) {
    const filtered = filterInstanceLimits(provider.driver, own, model, hiddenSet);
    if (filtered.kind === "ok") {
      return { kind: "instance", limits: filtered.limits };
    }
    if (filtered.kind === "all-hidden") {
      return null;
    }
    // Own snapshot only contained unrelated model windows (e.g. 3p-5h on a Gemini thread);
    // fall through so a hub or peer with matching windows can still answer.
    ownHadNoModelWindows = true;
  }

  const hubs = instanceHubs(provider, sources);
  if (hubs.length > 0) {
    const pooled = hubPool(provider.driver, model, providers, hubs, now, hiddenSet);
    if (pooled.kind === "resolved") return pooled.limits;
    if (pooled.kind === "all-hidden") return null;
  }

  if (provider.usageLimitSource !== "native") {
    const magpieSources = sources.filter((source) => source.kind === "magpie");
    if (magpieSources.length > 0) {
      const matched = findMagpieAccountForProvider(provider, providers, magpieSources);
      if (matched) {
        const filtered = filterInstanceLimits(
          provider.driver,
          matched.usageLimits,
          model,
          hiddenSet,
        );
        if (filtered.kind === "ok") {
          return { kind: "instance", limits: filtered.limits };
        }
        if (filtered.kind === "all-hidden") {
          return null;
        }
      }
      const pooled = hubPool(provider.driver, model, providers, magpieSources, now, hiddenSet);
      if (pooled.kind === "resolved") return pooled.limits;
      if (pooled.kind === "all-hidden") return null;
    }
  }

  const crossEnv = resolveCrossEnvironmentFallback(provider, model, options, hiddenSet, now);
  if (crossEnv.kind === "resolved") return crossEnv.limits;
  if (crossEnv.kind === "all-hidden") return null;

  if (!own || ownHadNoModelWindows) return null;
  return { kind: "instance", limits: own };
}

export function resolveThreadHttpQuotas(
  providerInstanceId: ProviderInstanceId | null,
  sources: UsageLimitSourceSnapshots,
) {
  if (providerInstanceId === null) return [];
  return sources.flatMap((source) =>
    source.kind === "http"
      ? (source.quotaAccounts ?? []).flatMap((account) =>
          account.providerInstanceId === providerInstanceId
            ? account.windows.map((window) => ({
                key: JSON.stringify([source.id, account.id, window.id]),
                accountLabel: account.label,
                window,
              }))
            : [],
        )
      : [],
  );
}

export function nextPoolReset(window: LimitPoolWindow, now: number) {
  const pooled = window.members.length > 1;
  return (
    window.resets.find((reset) => reset.at > now && (!pooled || reset.restoresPercent > 0)) ?? null
  );
}

function hubPool(
  driver: ServerProvider["driver"],
  model: string | null,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
  hiddenSet: ReadonlySet<string>,
  sourceLabel?: string | null,
): FallbackResolution {
  const routes = hubRoutes(sources, driver, model);
  const routed = sources.map((source) => ({
    ...source,
    accounts: source.accounts.filter(routes).map((account) =>
      account.driver === "antigravity"
        ? {
            ...account,
            usageLimits: {
              ...account.usageLimits,
              windows: account.usageLimits.windows.filter((window) =>
                antigravityWindowLimitsModel(window, model),
              ),
            },
          }
        : account,
    ),
  }));
  const readable = routed
    .flatMap((source) => source.accounts)
    .filter((account) => limitsNotice(account.usageLimits) === null);
  if (readable.length === 0) return { kind: "none" };
  // A signed-in login joins the pool only as a fresher reading of an account the hub routes to.
  const signedIn = providers
    .filter((provider) =>
      readable.some(
        (account) =>
          account.driver === provider.driver &&
          account.workspaceId === provider.auth.workspaceId &&
          account.email !== undefined &&
          account.email.toLowerCase() === provider.auth.email?.toLowerCase(),
      ),
    )
    .map((provider) =>
      provider.driver === "antigravity" && provider.usageLimits !== undefined
        ? {
            ...provider,
            usageLimits: {
              ...provider.usageLimits,
              windows: provider.usageLimits.windows.filter((window) =>
                antigravityWindowLimitsModel(window, model),
              ),
            },
          }
        : provider,
    );
  const presentations = new Map([
    [
      CARD_ENVIRONMENT,
      {
        entry: { target: { label: "" } },
        serverConfig: { providers: signedIn, usageLimitSources: routed },
      },
    ],
  ]);
  const pools = collectLimitPools(collectLimitAccounts(presentations), now);
  const filtered = filterPoolWindows(
    pools.flatMap((pool) => displayLimitWindows(pool)),
    model,
    hiddenSet,
  );
  if (filtered.kind === "all-hidden") return { kind: "all-hidden" };
  if (filtered.kind === "no-matching-model-windows") return { kind: "none" };
  return {
    kind: "resolved",
    limits: {
      kind: "pool",
      windows: filtered.windows,
      ...(sourceLabel ? { sourceLabel } : {}),
    },
  };
}

export function poolSources(window: LimitPoolWindow) {
  const hubs = window.members.flatMap(({ account }) =>
    account.environments.length === 0 && account.sourceLabel ? [account.sourceLabel] : [],
  );
  const signedIn = window.members.some(({ account }) => account.environments.length > 0);
  return { hubs: [...new Set(hubs)], signedIn };
}
