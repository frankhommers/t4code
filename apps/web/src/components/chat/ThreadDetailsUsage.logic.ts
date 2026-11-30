import {
  EnvironmentId,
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
  | { readonly kind: "pool"; readonly windows: readonly LimitPoolWindow[] };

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

function orderInstanceWindows(
  driver: ProviderDriverKind,
  windows: readonly ServerProviderUsageWindow[],
): readonly ServerProviderUsageWindow[] {
  if (driver !== "antigravity") return windows;
  return [...windows].toSorted(
    (left, right) =>
      Number(!left.id.startsWith("gemini-")) - Number(!right.id.startsWith("gemini-")) ||
      left.id
        .replace(/-(5h|weekly|quota)$/, "")
        .localeCompare(right.id.replace(/-(5h|weekly|quota)$/, "")) ||
      WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind],
  );
}

function filterInstanceLimits(
  driver: ProviderDriverKind,
  limits: ServerProviderUsageLimits,
  model: string | null,
  hiddenSet: ReadonlySet<string>,
): ServerProviderUsageLimits | null {
  if (limitsNotice(limits) !== null) return limits;
  const modelFiltered =
    driver === "antigravity"
      ? limits.windows.filter((window) => antigravityWindowLimitsModel(window, model))
      : limits.windows;
  const visible = orderInstanceWindows(
    driver,
    modelFiltered.filter(
      (window) => !hiddenSet.has(limitWindowVisibilityKey(String(driver), window.id)),
    ),
  );
  if (visible.length === 0) return null;
  return visible === limits.windows ? limits : { ...limits, windows: visible };
}

function filterPoolWindows(
  windows: readonly LimitPoolWindow[],
  hiddenSet: ReadonlySet<string>,
): readonly LimitPoolWindow[] {
  if (hiddenSet.size === 0) return windows;
  return windows.filter((window) => {
    const driver = window.members[0]?.account.driver;
    if (driver === undefined) return true;
    return !hiddenSet.has(limitWindowVisibilityKey(String(driver), window.id));
  });
}

function sameProviderAccount(local: ServerProvider, remote: ServerProvider): boolean {
  const localEmail = local.auth.email?.trim().toLowerCase();
  const remoteEmail = remote.auth.email?.trim().toLowerCase();
  if (localEmail && remoteEmail) {
    if (localEmail !== remoteEmail) return false;
    const localWorkspace = local.auth.workspaceId?.trim();
    const remoteWorkspace = remote.auth.workspaceId?.trim();
    return !localWorkspace || !remoteWorkspace || localWorkspace === remoteWorkspace;
  }
  const localWorkspace = local.auth.workspaceId?.trim();
  const remoteWorkspace = remote.auth.workspaceId?.trim();
  return Boolean(localWorkspace && remoteWorkspace && localWorkspace === remoteWorkspace);
}

function resolveCrossEnvironmentFallback(
  localProvider: ServerProvider,
  model: string | null,
  options: ResolveThreadDetailsLimitsOptions,
  hiddenSet: ReadonlySet<string>,
  now: number,
): ThreadDetailsLimits | null {
  const peers = (options.otherEnvironments ?? []).filter(
    (env) => env.environmentId !== options.currentEnvironmentId,
  );
  if (peers.length === 0) return null;

  const candidates: Array<{
    readonly env: CrossEnvironmentUsageSource;
    readonly provider: ServerProvider;
    readonly limits: ServerProviderUsageLimits;
    readonly exactMatch: boolean;
  }> = [];

  for (const env of peers) {
    for (const remoteProvider of env.providers) {
      if (remoteProvider.driver !== localProvider.driver) continue;
      const report = collectProviderUsageLimits(
        remoteProvider.instanceId,
        env.providers,
        env.sources,
        now,
        model,
      );
      const limits =
        report?.accounts.find((entry) => entry.instanceId === remoteProvider.instanceId)?.limits ??
        remoteProvider.usageLimits;
      if (!limits || limitsNotice(limits) !== null) continue;
      candidates.push({
        env,
        provider: remoteProvider,
        limits,
        exactMatch: sameProviderAccount(localProvider, remoteProvider),
      });
    }
  }

  if (candidates.length === 0) return null;

  const exactMatches = candidates.filter((candidate) => candidate.exactMatch);
  const localHasIdentity = Boolean(
    localProvider.auth.email?.trim() || localProvider.auth.workspaceId?.trim(),
  );
  // If local knows its account identity and peers have a different account, only match exact peers.
  const selected = exactMatches.length > 0 ? exactMatches : localHasIdentity ? [] : candidates;
  if (selected.length === 0) return null;

  const best = [...selected].toSorted(
    (left, right) => Date.parse(right.limits.checkedAt) - Date.parse(left.limits.checkedAt),
  )[0];
  if (!best) return null;

  const filtered = filterInstanceLimits(localProvider.driver, best.limits, model, hiddenSet);
  if (filtered === null) return null;
  return {
    kind: "instance",
    limits: filtered,
    sourceLabel: best.env.label,
  };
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

  if (own && limitsNotice(own) === null) {
    const filtered = filterInstanceLimits(provider.driver, own, model, hiddenSet);
    return filtered ? { kind: "instance", limits: filtered } : null;
  }

  const hubs = instanceHubs(provider, sources);
  if (hubs.length > 0) {
    const pooled = hubPool(provider.driver, model, providers, hubs, now, hiddenSet);
    if (pooled !== null) return pooled;
  }

  const crossEnv = resolveCrossEnvironmentFallback(provider, model, options, hiddenSet, now);
  if (crossEnv !== null) return crossEnv;

  if (!own) return null;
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
): ThreadDetailsLimits | null {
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
  if (readable.length === 0) return null;
  // A signed-in login joins the pool only as a fresher reading of an account the hub routes to.
  const signedIn = providers.filter((provider) =>
    readable.some(
      (account) =>
        account.driver === provider.driver &&
        account.workspaceId === provider.auth.workspaceId &&
        account.email !== undefined &&
        account.email.toLowerCase() === provider.auth.email?.toLowerCase(),
    ),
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
  const windows = filterPoolWindows(
    pools.flatMap((pool) => displayLimitWindows(pool)),
    hiddenSet,
  );
  return windows.length > 0 ? { kind: "pool", windows } : null;
}

export function poolSources(window: LimitPoolWindow) {
  const hubs = window.members.flatMap(({ account }) =>
    account.environments.length === 0 && account.sourceLabel ? [account.sourceLabel] : [],
  );
  const signedIn = window.members.some(({ account }) => account.environments.length > 0);
  return { hubs: [...new Set(hubs)], signedIn };
}
