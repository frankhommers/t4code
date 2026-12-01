import {
  type EnvironmentId,
  type HttpQuotaAccount,
  type ModelSelection,
  type OrchestrationV2FallbackOrigin,
  type ServerSettings,
  type ProjectId,
  resolveProjectProviderInstanceEnabled,
  type UsageLimitsReport,
  type ProviderInstanceId,
  type ProviderConsumeResetCreditInput,
  type ServerProviderSlashCommand,
  isProviderAvailable,
  PROVIDER_DISPLAY_NAMES,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
  type UsageLimitSourceAccount,
  type UsageLimitSourceBalance,
  type UsageLimitSourceSnapshot,
  type UsageLimitSourceSnapshots,
} from "@t3tools/contracts";

import * as DateTime from "effect/DateTime";

import { isLocalLoopbackHost, isWildcardHost } from "./hostClassification.ts";

const MINUTE = 60_000;

function modelUsageWindows(provider: ServerProvider | undefined, model: string) {
  const windows = provider?.usageLimits?.windows ?? [];
  return windows.filter((window) => {
    if (window.modelIds && !window.modelIds.includes(model)) return false;
    if (window.providerIds && !window.providerIds.includes(model.split("/")[0] ?? "")) return false;
    switch (provider?.driver) {
      case "cursor":
        return (
          window.id === "apiPercentUsed" ||
          (/^(auto|default|grok|composer)/.test(model) && window.id === "autoPercentUsed")
        );
      case "antigravity": {
        const family = model.match(/^(gemini|claude|gpt)-/)?.[1];
        const pool = window.id.match(/^(gemini|claude|gpt|3p)-/)?.[1];
        return (
          pool === undefined ||
          family === undefined ||
          pool === family ||
          (pool === "3p" && (family === "claude" || family === "gpt"))
        );
      }
      case "codex":
        // Seat-based plans spend credits only past their plan windows.
        return (
          window.id !== "individual" ||
          !windows.some((entry) => entry.id === "primary" || entry.id === "secondary")
        );
      case "opencode":
        return !window.id.startsWith("go_") || model.startsWith("opencode-go/");
      default:
        return true;
    }
  });
}

/** Default cooldown when a provider without a live usage API hits a limit with no `resetAt`. */
export const DEFAULT_UNKNOWN_RESET_COOLDOWN_MS = 15 * MINUTE;

export interface UsageLimitCooldownEntry {
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  readonly failedAtMs: number;
  readonly resetsAtMs: number;
  readonly resetAt: string | null;
}

function activeUsageLimitCooldown(
  cooldowns: readonly UsageLimitCooldownEntry[] | undefined,
  selection: Pick<ModelSelection, "instanceId" | "model">,
  now: number,
): UsageLimitCooldownEntry | null {
  if (!cooldowns || cooldowns.length === 0) return null;
  let active: UsageLimitCooldownEntry | null = null;
  for (const entry of cooldowns) {
    if (
      entry.instanceId === selection.instanceId &&
      entry.model === selection.model &&
      entry.resetsAtMs > now &&
      (active === null || entry.resetsAtMs > active.resetsAtMs)
    ) {
      active = entry;
    }
  }
  return active;
}

export function isModelSelectionExhausted(input: {
  readonly selection: Pick<ModelSelection, "instanceId" | "model">;
  readonly providers: readonly ServerProvider[];
  readonly now: number;
  readonly cooldowns?: readonly UsageLimitCooldownEntry[] | undefined;
}): { readonly provider: ServerProvider; readonly resetAt: string | null } | null {
  const provider = input.providers.find((entry) => entry.instanceId === input.selection.instanceId);
  if (!provider) return null;
  const window = exhaustedUsageWindow(provider, input.now, input.selection.model);
  if (window) {
    return { provider, resetAt: window.resetsAt ?? null };
  }
  const cooldown = activeUsageLimitCooldown(input.cooldowns, input.selection, input.now);
  if (cooldown) {
    return { provider, resetAt: cooldown.resetAt };
  }
  return null;
}

export function isModelSelectionUsable(input: {
  readonly selection: Pick<ModelSelection, "instanceId" | "model">;
  readonly providers: readonly ServerProvider[];
  readonly now: number;
  readonly settings?: ServerSettings | undefined;
  readonly projectId?: ProjectId | null | undefined;
  readonly cooldowns?: readonly UsageLimitCooldownEntry[] | undefined;
}): boolean {
  const provider = input.providers.find((entry) => entry.instanceId === input.selection.instanceId);
  if (
    !provider?.enabled ||
    !provider.installed ||
    provider.auth.status === "unauthenticated" ||
    !isProviderAvailable(provider)
  ) {
    return false;
  }
  if (
    input.settings &&
    !resolveProjectProviderInstanceEnabled(
      input.settings,
      input.projectId ?? null,
      provider.instanceId,
    )
  ) {
    return false;
  }
  return isModelSelectionExhausted(input) === null;
}

export function isFallbackOriginRestorable(input: {
  readonly fallbackOrigin: OrchestrationV2FallbackOrigin;
  readonly providers: readonly ServerProvider[];
  readonly now: number;
  readonly settings?: ServerSettings | undefined;
  readonly projectId?: ProjectId | null | undefined;
  readonly cooldowns?: readonly UsageLimitCooldownEntry[] | undefined;
}): boolean {
  const { fallbackOrigin, providers, now, settings, projectId, cooldowns } = input;
  if (fallbackOrigin.resetAt !== null) {
    const resetMs = Date.parse(fallbackOrigin.resetAt);
    if (Number.isFinite(resetMs) && now < resetMs) return false;
  }
  if (
    !isModelSelectionUsable({
      selection: fallbackOrigin.originSelection,
      providers,
      now,
      settings,
      projectId,
      cooldowns,
    })
  ) {
    return false;
  }
  if (fallbackOrigin.resetAt === null) {
    const originProvider = providers.find(
      (entry) => entry.instanceId === fallbackOrigin.originSelection.instanceId,
    );
    const switchedAtMs = Date.parse(fallbackOrigin.switchedAt);
    const hasLiveWindows =
      (originProvider?.usageLimits?.windows.length ?? 0) > 0 &&
      originProvider?.usageLimits?.unavailable === undefined;
    if (hasLiveWindows) {
      const checkedAtMs = Date.parse(originProvider?.usageLimits?.checkedAt ?? "");
      if (!Number.isFinite(checkedAtMs) || checkedAtMs <= switchedAtMs) return false;
    } else if (
      !Number.isFinite(switchedAtMs) ||
      now < switchedAtMs + DEFAULT_UNKNOWN_RESET_COOLDOWN_MS
    ) {
      return false;
    }
  }
  return true;
}

export function exhaustedUsageWindow(
  provider: ServerProvider | undefined,
  now: number,
  model?: string,
) {
  const windows =
    model === undefined
      ? (provider?.usageLimits?.windows ?? [])
      : modelUsageWindows(provider, model);
  const exhausted = windows.filter(
    (window) =>
      (window.usedPercent ?? 0) >= 100 &&
      (!window.resetsAt ||
        !Number.isFinite(Date.parse(window.resetsAt)) ||
        Date.parse(window.resetsAt) > now),
  );
  if (
    provider?.driver === "cursor" &&
    model !== undefined &&
    /^(auto|default|grok|composer)/.test(model)
  ) {
    return (
      exhausted.find((window) => window.id === "autoPercentUsed") &&
      exhausted.find((window) => window.id === "apiPercentUsed")
    );
  }
  return exhausted[0];
}

interface AccountChoiceInput {
  readonly providers: readonly ServerProvider[];
  readonly now: number;
  readonly settings?: ServerSettings;
  readonly projectId?: ProjectId | null;
  readonly cooldowns?: readonly UsageLimitCooldownEntry[] | undefined;
}

function isUsableSelection(candidate: ModelSelection, input: AccountChoiceInput) {
  return isModelSelectionUsable({
    selection: candidate,
    providers: input.providers,
    now: input.now,
    settings: input.settings,
    projectId: input.projectId,
    cooldowns: input.cooldowns,
  });
}

/**
 * With `fallbackToAvailableAccounts` on and the selection's account out of usage (`exhausted`
 * when a turn just said so), the same model on another account with usage left, else another
 * provider's default model.
 */
export function availableAccountSelection(
  input: AccountChoiceInput & { readonly selection: ModelSelection; readonly exhausted?: boolean },
): ModelSelection | null {
  if (!input.settings?.fallbackToAvailableAccounts) return null;
  const provider = input.providers.find((entry) => entry.instanceId === input.selection.instanceId);
  if (!provider) return null;
  if (!input.exhausted && !exhaustedUsageWindow(provider, input.now, input.selection.model)) {
    return null;
  }
  return (
    automaticFallbackSelections(input.selection, provider, input.providers, input.now).find(
      (candidate) => isUsableSelection(candidate, input),
    ) ?? null
  );
}

export function resolveNewThreadModelSelection(
  input: AccountChoiceInput & {
    readonly defaultSelection: ModelSelection | null;
    readonly explicitSelection?: ModelSelection | null;
    readonly fallbackSelection: ModelSelection | null;
  },
) {
  const selection = input.explicitSelection ?? input.defaultSelection;
  const unchanged = { selection, fallback: null };
  if (input.explicitSelection || !selection) return unchanged;
  const exhausted = isModelSelectionExhausted({
    selection,
    providers: input.providers,
    now: input.now,
    cooldowns: input.cooldowns,
  });
  if (!exhausted) return unchanged;
  const replacement =
    (input.fallbackSelection && isUsableSelection(input.fallbackSelection, input)
      ? input.fallbackSelection
      : null) ?? availableAccountSelection({ ...input, selection, exhausted: true });
  if (!replacement) return unchanged;
  return {
    selection: replacement,
    fallback: { provider: exhausted.provider, resetsAt: exhausted.resetAt },
  };
}

/** Other accounts of the exhausted provider first, then other providers, most headroom first. */
function automaticFallbackSelections(
  selection: ModelSelection,
  exhausted: ServerProvider,
  providers: readonly ServerProvider[],
  now: number,
): ModelSelection[] {
  // Only accounts that report limits: an unknown balance could be pay-per-use or already spent.
  const headroom = (entry: ServerProvider, model: string) => {
    const windows = entry.usageLimits?.unavailable ? [] : modelUsageWindows(entry, model);
    if (windows.length === 0) return null;
    const left = windows.map((window) =>
      window.resetsAt && Date.parse(window.resetsAt) <= now ? 100 : remainingPercent(window),
    );
    return entry.driver === "cursor" && /^(auto|default|grok|composer)/.test(model)
      ? Math.max(...left)
      : Math.min(...left);
  };
  const resolveAccountKey = accountKeyResolver(providers.map(nativeReport));
  const exhaustedLogin = resolveAccountKey(nativeReport(exhausted));
  return providers
    .flatMap((entry) => {
      if (
        entry.instanceId === exhausted.instanceId ||
        // Two instances signed in to the same login share one quota.
        (exhaustedLogin !== null && resolveAccountKey(nativeReport(entry)) === exhaustedLogin)
      ) {
        return [];
      }
      const sameDriver = entry.driver === exhausted.driver;
      const model =
        (sameDriver ? entry.models.find((item) => item.slug === selection.model) : undefined) ??
        entry.models.find((item) => item.isDefault) ??
        entry.models[0];
      if (!model) return [];
      const left = headroom(entry, model.slug);
      if (left === null) return [];
      const keepsModel = sameDriver && model.slug === selection.model;
      const candidate: ModelSelection = keepsModel
        ? { ...selection, instanceId: entry.instanceId }
        : { instanceId: entry.instanceId, model: model.slug };
      return [{ candidate, sameDriver, keepsModel, left }];
    })
    .sort(
      (a, b) =>
        Number(b.sameDriver) - Number(a.sameDriver) ||
        Number(b.keepsModel) - Number(a.keepsModel) ||
        b.left - a.left,
    )
    .map(({ candidate }) => candidate);
}

export const CHATGPT_USAGE_URL = "https://chatgpt.com/#settings/Usage";
export const CHATGPT_USAGE_LIMIT_CODE = "subscription_sharing_usage_limit_exceeded";
/** A ChatGPT Business admin caps plan use in other apps; only the admin can raise it. */
export const CHATGPT_WORKSPACE_USAGE_LIMIT_CODE =
  "subscription_sharing_workplace_individual_usage_limit_exceeded";
/** OpenAI's partner guidelines fix this wording; the user sends it to their admin themselves. */
export const CHATGPT_WORKSPACE_ADMIN_REQUEST =
  "I've reached the limit for using my ChatGPT plan in T4 Code. Could you increase our workspace's usage limits so I can continue?\n\nGo to admin.openai.com → Workspace → Usage limits. Thank you!";

export function usesChatGptSharing(provider: ServerProvider | null | undefined): boolean {
  return provider?.auth.status === "authenticated" && provider.auth.subscriptionSharing === true;
}

export const CURSOR_USAGE_WINDOWS = [
  {
    id: "totalPercentUsed",
    label: "Overall",
    description: "All usage on your plan this billing cycle.",
  },
  {
    id: "autoPercentUsed",
    label: "Cursor Models",
    description: "Grok, Composer, and Auto use this allowance.",
  },
  {
    id: "apiPercentUsed",
    label: "Other Models",
    description: "Usage allowance for third-party models such as Claude, GPT, and Gemini.",
  },
] as const;

export function cursorUsageWindowDetails(id: string, pool: LimitPool) {
  const details = CURSOR_USAGE_WINDOWS.find((window) => window.id === id);
  return details &&
    ((pool.windows.length === 1 && id === "totalPercentUsed") || hasDuplicateCursorTotal(pool))
    ? { ...details, label: null, description: undefined }
    : details;
}

function cursorUsageWindowRank(id: string): number {
  const rank = CURSOR_USAGE_WINDOWS.findIndex((window) => window.id === id);
  return rank < 0 ? CURSOR_USAGE_WINDOWS.length : rank;
}

export function providersWithLimits(
  providers: readonly ServerProvider[],
): readonly ServerProvider[] {
  return providers.filter(
    (provider) =>
      provider.enabled &&
      provider.installed &&
      isProviderAvailable(provider) &&
      provider.usageLimits !== undefined,
  );
}

export type LimitPresentation = {
  readonly label?: string | undefined;
  readonly entry: { readonly target: { readonly label: string } };
  readonly serverConfig: {
    readonly providers: readonly ServerProvider[];
    readonly usageLimitSources?: UsageLimitSourceSnapshots | undefined;
    readonly settings?:
      | {
          readonly environmentLabel?: string | null | undefined;
          readonly usageLimitsDisplay?: ServerSettings["usageLimitsDisplay"] | undefined;
        }
      | undefined;
  } | null;
};

export type LimitPresentations = ReadonlyMap<EnvironmentId, LimitPresentation>;

export function resolveLimitPresentationLabel(presentation: LimitPresentation): string {
  const custom = presentation.serverConfig?.settings?.environmentLabel?.trim();
  if (custom) return custom;
  const resolved = presentation.label?.trim();
  if (resolved) return resolved;
  return presentation.entry.target.label;
}

export function collectExternalUsageLinks(
  presentations: LimitPresentations,
  accountLabel = (provider: string, environment: string) => `${provider} on ${environment}`,
) {
  const links = new Map<
    string,
    {
      readonly label: string;
      readonly url: string;
      readonly message: string | undefined;
      readonly accounts: readonly string[];
    }
  >();
  for (const presentation of presentations.values()) {
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      const external = provider.usageLimits?.externalUsage;
      if (external && provider.auth.status === "authenticated") {
        const account = accountLabel(
          provider.displayName ?? provider.instanceId,
          resolveLimitPresentationLabel(presentation),
        );
        links.set(external.url, {
          ...external,
          message: provider.usageLimits?.unavailable?.message,
          accounts: [...new Set([...(links.get(external.url)?.accounts ?? []), account])],
        });
      }
    }
  }
  return [...links.values()];
}

function accountKey(
  driver: ServerProvider["driver"],
  email: string | undefined,
  limits?: ServerProviderUsageLimits,
): string | null {
  const normalizedEmail = email?.trim().toLowerCase();
  if (normalizedEmail) return `${driver}:${normalizedEmail}`;
  return limits?.credentialFingerprint
    ? `${driver}:credential:${limits.credentialFingerprint}`
    : null;
}

interface AccountReport {
  readonly driver: ServerProvider["driver"];
  readonly email?: string | undefined;
  readonly workspaceId?: string | undefined;
  readonly usageLimits?: ServerProviderUsageLimits | undefined;
}

const nativeReport = (provider: ServerProvider): AccountReport => ({
  driver: provider.driver,
  email: provider.auth.email,
  workspaceId: provider.auth.workspaceId,
  usageLimits: provider.usageLimits,
});

// Include every enabled login, even unreadable workspaces.
function accountKeyResolver(reports: Iterable<AccountReport>) {
  const workspaces = new Map<string, Set<string>>();
  for (const report of reports) {
    const key = accountKey(report.driver, report.email, report.usageLimits);
    if (key && report.workspaceId) {
      workspaces.set(key, (workspaces.get(key) ?? new Set()).add(report.workspaceId));
    }
  }
  return (report: AccountReport): string | null => {
    const key = accountKey(report.driver, report.email, report.usageLimits);
    if (!key) return null;
    if (report.workspaceId) return `${key}:${report.workspaceId}`;
    const known = workspaces.get(key);
    if (!known) return key;
    return known.size === 1 ? `${key}:${[...known][0]}` : null;
  };
}

const hubAccountName = (account: { readonly id: string }) => account.id.replace(/\.json$/i, "");

function limitAccountKeyResolver(presentations: LimitPresentations) {
  return accountKeyResolver(
    [...presentations.values()].flatMap((presentation) => [
      ...(presentation.serverConfig?.providers ?? [])
        .filter((provider) => provider.enabled)
        .map(nativeReport),
      ...(presentation.serverConfig?.usageLimitSources ?? []).flatMap((source) => source.accounts),
    ]),
  );
}

const nativeRowKey = (
  resolveKey: ReturnType<typeof accountKeyResolver>,
  environmentId: EnvironmentId,
  provider: ServerProvider,
) => resolveKey(nativeReport(provider)) ?? `${environmentId}:${provider.instanceId}`;

const hubRowKey = (
  resolveKey: ReturnType<typeof accountKeyResolver>,
  environmentId: EnvironmentId,
  source: UsageLimitSourceSnapshot,
  account: UsageLimitSourceAccount,
) =>
  resolveKey(account) ??
  `${hubIdentity(environmentId, source)}:${account.id}${account.workspaceId ? `:${account.workspaceId}` : ""}`;

// Source ids are environment-local, so only a remote endpoint names the same hub across environments.
function hubIdentity(environmentId: EnvironmentId, source: UsageLimitSourceSnapshot): string {
  // The server supplies canonical endpoints; native URL polyfills can misparse IPv6 hosts.
  const endpoint = source.endpoint;
  const host = endpoint?.match(/^https?:\/\/(\[[\da-f:.]+\]|[^:/?#@]+)(?::\d+)?(?:\/|$)/)?.[1];
  const local =
    !host ||
    isLocalLoopbackHost(host) ||
    isWildcardHost(host) ||
    // Each machine resolves these to itself too; shared host classification leaves them out.
    /\.localhost\.*$|^\[::ffff:(?:127\.|7f[\da-f]{2}:)/i.test(host);
  return endpoint && !local ? endpoint : `${environmentId}:${source.id}`;
}

export interface LimitAccount {
  readonly key: string;
  /** Environment-independent stable key for persisting cross-device display preferences (aliases, order, hidden metrics). */
  readonly identityKey?: string | undefined;
  readonly driver: ServerProvider["driver"];
  readonly displayName: string | null;
  readonly email: string | undefined;
  readonly plan: string | undefined;
  readonly accentColor: string | undefined;
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
  readonly sourceLabel: string | null;
  readonly redeem: {
    readonly environmentId: EnvironmentId;
    readonly input: ProviderConsumeResetCreditInput;
  } | null;
  readonly limits: ServerProviderUsageLimits;
}

export function collectHttpQuotaSources(presentations: Parameters<typeof collectLimitAccounts>[0]) {
  return [...presentations].flatMap(([environmentId, presentation]) =>
    (presentation.serverConfig?.usageLimitSources ?? []).flatMap((source) =>
      (source.kind === "http" || source.kind === "magpie") && source.quotaAccounts?.length
        ? [
            {
              ...source,
              key: `${environmentId}:${source.id}`,
              label:
                presentations.size > 1
                  ? `${resolveLimitPresentationLabel(presentation)} · ${source.label}`
                  : source.label,
            },
          ]
        : [],
    ),
  );
}

export interface UsageLimitBalanceSource {
  readonly key: string;
  readonly sourceId: UsageLimitSourceSnapshot["id"];
  readonly label: string;
  readonly balances: ReadonlyArray<UsageLimitSourceBalance>;
}

export function collectUsageLimitBalances(
  presentations: LimitPresentations,
): readonly UsageLimitBalanceSource[] {
  return [...presentations].flatMap(([environmentId, presentation]) =>
    (presentation.serverConfig?.usageLimitSources ?? []).flatMap((source) =>
      source.balances?.length
        ? [
            {
              key: `${environmentId}:${source.id}`,
              sourceId: source.id,
              label:
                presentations.size > 1
                  ? `${resolveLimitPresentationLabel(presentation)} · ${source.label}`
                  : source.label,
              balances: source.balances,
            },
          ]
        : [],
    ),
  );
}

export interface MergedExtraQuotaAccount {
  readonly key: string;
  readonly id: string;
  readonly label: string;
  readonly accountLabel: string | null;
  readonly windows: HttpQuotaAccount["windows"];
  readonly checkedAt: string;
  readonly environments: readonly string[];
}

export interface MergedExtraQuotaGroup {
  readonly key: string;
  readonly label: string;
  readonly accounts: readonly MergedExtraQuotaAccount[];
}

function splitQuotaAccountLabel(label: string): {
  readonly serviceName: string;
  readonly accountLabel: string | null;
} {
  const separator = " · ";
  const index = label.indexOf(separator);
  if (index <= 0) {
    return { serviceName: label.trim(), accountLabel: null };
  }
  const serviceName = label.slice(0, index).trim();
  const accountLabel = label.slice(index + separator.length).trim() || null;
  return { serviceName: serviceName || label.trim(), accountLabel };
}

/** Deduplicates Magpie extra quota accounts across environments by account identity and groups them by service. */
export function collectMergedMagpieQuotaGroups(
  presentations: LimitPresentations,
): readonly MergedExtraQuotaGroup[] {
  const accountsByKey = new Map<
    string,
    {
      readonly key: string;
      serviceName: string;
      id: string;
      label: string;
      accountLabel: string | null;
      windows: HttpQuotaAccount["windows"];
      checkedAt: string;
      checkedAtMs: number;
      environments: string[];
    }
  >();

  for (const [, presentation] of presentations) {
    const envLabel = resolveLimitPresentationLabel(presentation);
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      if (source.kind !== "magpie" || !source.quotaAccounts?.length) continue;
      const checkedAtMs = Date.parse(source.checkedAt);
      for (const account of source.quotaAccounts) {
        const { serviceName, accountLabel } = splitQuotaAccountLabel(account.label);
        const key = accountLabel
          ? `${serviceName.toLowerCase()}:${accountLabel.toLowerCase()}`
          : account.id.trim().toLowerCase();
        const existing = accountsByKey.get(key);
        if (!existing) {
          accountsByKey.set(key, {
            key,
            serviceName,
            id: account.id,
            label: account.label,
            accountLabel,
            windows: account.windows,
            checkedAt: source.checkedAt,
            checkedAtMs,
            environments: [envLabel],
          });
          continue;
        }
        if (!existing.environments.includes(envLabel)) {
          existing.environments.push(envLabel);
        }
        const hasMoreWindows = existing.windows.length === 0 && account.windows.length > 0;
        const fresher =
          account.windows.length > 0 &&
          Number.isFinite(checkedAtMs) &&
          (!Number.isFinite(existing.checkedAtMs) || checkedAtMs > existing.checkedAtMs);
        if (hasMoreWindows || fresher) {
          existing.serviceName = serviceName;
          existing.id = account.id;
          existing.label = account.label;
          existing.accountLabel = accountLabel;
          existing.windows = account.windows;
          existing.checkedAt = source.checkedAt;
          existing.checkedAtMs = checkedAtMs;
        }
      }
    }
  }

  const groups = new Map<
    string,
    {
      readonly key: string;
      readonly label: string;
      readonly accounts: MergedExtraQuotaAccount[];
    }
  >();
  for (const entry of accountsByKey.values()) {
    const groupKey = entry.serviceName.toLowerCase();
    const account: MergedExtraQuotaAccount = {
      key: entry.key,
      id: entry.id,
      label: entry.label,
      accountLabel: entry.accountLabel,
      windows: entry.windows,
      checkedAt: entry.checkedAt,
      environments: entry.environments,
    };
    const group = groups.get(groupKey);
    if (group) {
      group.accounts.push(account);
    } else {
      groups.set(groupKey, {
        key: groupKey,
        label: entry.serviceName,
        accounts: [account],
      });
    }
  }
  return [...groups.values()];
}

export interface MergedUsageLimitBalance {
  readonly key: string;
  readonly entry: UsageLimitSourceBalance;
  readonly environments: readonly string[];
}

/** Deduplicates API credit balances across environments by balance identity, keeping the freshest reading. */
export function collectMergedUsageLimitBalances(
  presentations: LimitPresentations,
): readonly MergedUsageLimitBalance[] {
  const merged = new Map<
    string,
    {
      readonly key: string;
      entry: UsageLimitSourceBalance;
      checkedAtMs: number;
      environments: string[];
    }
  >();

  for (const [, presentation] of presentations) {
    const envLabel = resolveLimitPresentationLabel(presentation);
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      if (!source.balances?.length) continue;
      for (const entry of source.balances) {
        const providerKey = entry.provider.trim().toLowerCase();
        const labelKey = entry.label.trim().toLowerCase();
        const key =
          providerKey && labelKey
            ? `${providerKey}:${labelKey}`
            : entry.id.trim().toLowerCase() || `${providerKey}:${labelKey}`;
        const checkedAtMs = Date.parse(entry.checkedAt ?? source.checkedAt);
        const existing = merged.get(key);
        if (!existing) {
          merged.set(key, {
            key,
            entry,
            checkedAtMs,
            environments: [envLabel],
          });
          continue;
        }
        if (!existing.environments.includes(envLabel)) {
          existing.environments.push(envLabel);
        }
        if (
          Number.isFinite(checkedAtMs) &&
          (!Number.isFinite(existing.checkedAtMs) || checkedAtMs > existing.checkedAtMs)
        ) {
          existing.entry = entry;
          existing.checkedAtMs = checkedAtMs;
        }
      }
    }
  }

  return [...merged.values()].map(({ key, entry, environments }) => ({
    key,
    entry,
    environments,
  }));
}

function nativeOnlyDriversForEnvironment(
  providers: readonly ServerProvider[],
): Set<ServerProvider["driver"]> {
  const enabledByDriver = new Map<ServerProvider["driver"], ServerProvider[]>();
  for (const provider of providers) {
    if (!provider.enabled) continue;
    const list = enabledByDriver.get(provider.driver);
    if (list) list.push(provider);
    else enabledByDriver.set(provider.driver, [provider]);
  }
  const nativeOnly = new Set<ServerProvider["driver"]>();
  for (const [driver, list] of enabledByDriver) {
    if (list.length > 0 && list.every((provider) => provider.usageLimitSource === "native")) {
      nativeOnly.add(driver);
    }
  }
  return nativeOnly;
}

export function collectLimitAccounts(presentations: LimitPresentations): readonly LimitAccount[] {
  const accounts = new Map<string, LimitAccount>();
  const creditSources = new Map<string, LimitAccount>();
  const hubRedeems = new Map<string, LimitAccount>();
  const planSources = new Map<string, LimitAccount>();
  const magpieKeys = new Set<string>();
  const merge = (key: string, next: LimitAccount, fromMagpie = false) => {
    // Prefer hub redemption to clear its routing cooldown too; displayed balance still follows the freshest read.
    const previousHub = hubRedeems.get(key);
    if (
      next.redeem &&
      "sourceId" in next.redeem.input &&
      (!previousHub || Date.parse(next.limits.checkedAt) > Date.parse(previousHub.limits.checkedAt))
    ) {
      hubRedeems.set(key, next);
    }
    const previousCredit = creditSources.get(key);
    if (
      next.limits.resetCredits &&
      (!previousCredit ||
        Date.parse(next.limits.checkedAt) > Date.parse(previousCredit.limits.checkedAt))
    ) {
      creditSources.set(key, next);
    }
    const previousPlan = planSources.get(key);
    if (
      next.plan &&
      (!previousPlan ||
        Date.parse(next.limits.checkedAt) > Date.parse(previousPlan.limits.checkedAt))
    ) {
      planSources.set(key, next);
    }
    const previous = accounts.get(key);
    if (!previous) {
      if (fromMagpie) magpieKeys.add(key);
      accounts.set(key, next);
      return;
    }
    // When Magpie reports a readable account for a non-native-pinned driver, prefer Magpie as SSOT.
    const preferNextAsMagpie = fromMagpie && !magpieKeys.has(key);
    const keepPreviousAsMagpie = !fromMagpie && magpieKeys.has(key);
    const fresher =
      preferNextAsMagpie ||
      (!keepPreviousAsMagpie &&
        Date.parse(next.limits.checkedAt) > Date.parse(previous.limits.checkedAt));
    if (fromMagpie) magpieKeys.add(key);
    const environments = [
      ...previous.environments,
      ...next.environments.filter(
        (candidate) =>
          !previous.environments.some((seen) => seen.environmentId === candidate.environmentId),
      ),
    ];
    const winner = fresher ? next : previous;
    const creditSource = creditSources.get(key);
    // A hub e-mail names the account better than the driver's default instance name.
    const hubEmail = [previous, next].some(
      (account) => account.environments.length === 0 && account.email,
    );
    const displayName = previous.displayName ?? next.displayName;
    const identityKey =
      previous.identityKey &&
      !previous.identityKey.startsWith("instance:") &&
      !previous.identityKey.startsWith("hub:")
        ? previous.identityKey
        : (next.identityKey ?? previous.identityKey);
    accounts.set(key, {
      ...previous,
      ...(identityKey ? { identityKey } : {}),
      displayName:
        hubEmail &&
        displayName?.toLowerCase() === PROVIDER_DISPLAY_NAMES[previous.driver]?.toLowerCase()
          ? null
          : displayName,
      plan: planSources.get(key)?.plan ?? previous.plan ?? next.plan,
      accentColor: previous.accentColor ?? next.accentColor,
      environments,
      sourceLabel: environments.length > 0 ? null : (previous.sourceLabel ?? next.sourceLabel),
      redeem:
        hubRedeems.get(key)?.redeem ??
        (creditSource ? creditSource.redeem : (winner.redeem ?? previous.redeem ?? next.redeem)),
      limits: {
        ...winner.limits,
        ...(creditSource?.limits.resetCredits
          ? { resetCredits: creditSource.limits.resetCredits }
          : { resetCredits: undefined }),
      },
    });
  };
  const resolveKey = limitAccountKeyResolver(presentations);
  const nativeOnlyDriversByEnv = new Map<EnvironmentId, Set<ServerProvider["driver"]>>();
  for (const [environmentId, presentation] of presentations) {
    const label = resolveLimitPresentationLabel(presentation);
    const envProviders = presentation.serverConfig?.providers ?? [];
    nativeOnlyDriversByEnv.set(environmentId, nativeOnlyDriversForEnvironment(envProviders));
    const hasMagpieSource = (presentation.serverConfig?.usageLimitSources ?? []).some(
      (source) => source.kind === "magpie",
    );
    for (const provider of providersWithLimits(envProviders)) {
      if (hasMagpieSource && provider.usageLimitSource === "magpie") continue;
      if (!provider.usageLimits || limitsNotice(provider.usageLimits) !== null) continue;
      const resolvedIdentity = resolveKey(nativeReport(provider));
      merge(nativeRowKey(resolveKey, environmentId, provider), {
        key: `${environmentId}:${provider.instanceId}`,
        identityKey: resolvedIdentity ?? `instance:${provider.driver}:${provider.instanceId}`,
        driver: provider.driver,
        displayName: provider.displayName?.trim() || null,
        email: provider.auth.email,
        plan: provider.auth.label,
        accentColor: provider.accentColor,
        environments: [{ environmentId, label }],
        sourceLabel: null,
        redeem: { environmentId, input: { instanceId: provider.instanceId } },
        limits: provider.usageLimits,
      });
    }
  }
  const labelEnvironment = presentations.size > 1;
  for (const [environmentId, presentation] of presentations) {
    const nativeOnly = nativeOnlyDriversByEnv.get(environmentId);
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      const sourceLabel = labelEnvironment
        ? `${resolveLimitPresentationLabel(presentation)} · ${source.label}`
        : source.label;
      for (const account of source.accounts) {
        if (source.kind === "magpie" && nativeOnly?.has(account.driver)) continue;
        if (limitsNotice(account.usageLimits) !== null) continue;
        const resolved = resolveKey(account);
        // A resolved account already has an identity; its public key must stay distinct from others'.
        const hub = resolved ? `${environmentId}:${source.id}` : hubIdentity(environmentId, source);
        const key = `${hub}:${account.id}${account.workspaceId ? `:${account.workspaceId}` : ""}`;
        merge(
          hubRowKey(resolveKey, environmentId, source, account),
          {
            key,
            identityKey:
              resolved ??
              `hub:${account.driver}:${account.id}${account.workspaceId ? `:${account.workspaceId}` : ""}`,
            driver: account.driver,
            displayName: account.email ? null : hubAccountName(account),
            email: account.email,
            plan: account.plan,
            accentColor: undefined,
            environments: [],
            sourceLabel,
            redeem:
              source.kind === "cliproxy" && account.usageLimits.resetCredits?.nextCreditId
                ? {
                    environmentId,
                    input: {
                      sourceId: source.id,
                      accountId: account.id,
                      creditId: account.usageLimits.resetCredits.nextCreditId,
                    },
                  }
                : null,
            limits: account.usageLimits,
          },
          source.kind === "magpie",
        );
      }
    }
  }
  return [...accounts.values()];
}

export interface UnshownFailedHubAccount {
  readonly rowKey: string;
  readonly name: string;
}

/** Hub accounts whose read failed and that no other report shows as a row, with identity keys and names. */
export function unshownFailedHubAccountEntries(
  presentations: LimitPresentations,
): ReadonlyMap<UsageLimitSourceAccount, UnshownFailedHubAccount> {
  const resolveKey = limitAccountKeyResolver(presentations);
  const shownRows = new Set<string>();
  const nativeOnlyDriversByEnv = new Map<EnvironmentId, Set<ServerProvider["driver"]>>();
  for (const [environmentId, presentation] of presentations) {
    const envProviders = presentation.serverConfig?.providers ?? [];
    const nativeOnly = nativeOnlyDriversForEnvironment(envProviders);
    nativeOnlyDriversByEnv.set(environmentId, nativeOnly);
    for (const provider of providersWithLimits(envProviders)) {
      if (provider.usageLimits && limitsNotice(provider.usageLimits) === null) {
        shownRows.add(nativeRowKey(resolveKey, environmentId, provider));
      }
    }
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      for (const account of source.accounts) {
        if (source.kind === "magpie" && nativeOnly.has(account.driver)) continue;
        if (limitsNotice(account.usageLimits) === null) {
          shownRows.add(hubRowKey(resolveKey, environmentId, source, account));
        }
      }
    }
  }
  const failed = new Map<UsageLimitSourceAccount, UnshownFailedHubAccount>();
  for (const [environmentId, presentation] of presentations) {
    const nativeOnly = nativeOnlyDriversByEnv.get(environmentId);
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      for (const account of source.accounts) {
        if (source.kind === "magpie" && nativeOnly?.has(account.driver)) continue;
        if (account.usageLimits.unavailable?.reason !== "probeFailed") continue;
        const rowKey = hubRowKey(resolveKey, environmentId, source, account);
        if (shownRows.has(rowKey)) continue;
        failed.set(account, {
          rowKey,
          name: account.email ?? hubAccountName(account),
        });
      }
    }
  }
  return failed;
}

export interface LimitPoolMember {
  readonly account: LimitAccount;
  readonly window: ServerProviderUsageWindow;
  readonly refillPercent: number;
}

export interface LimitPoolWindow {
  readonly id: string;
  readonly kind: ServerProviderUsageWindow["kind"];
  readonly label: string;
  readonly members: readonly LimitPoolMember[];
  readonly columns: ReadonlyArray<
    LimitPoolMember | { readonly account: LimitAccount; readonly window: null }
  >;
  readonly remainingPercent: number;
  readonly usedPercent: number;
  readonly pace: LimitPace | null;
  readonly resets: ReadonlyArray<{
    readonly member: LimitPoolMember;
    readonly at: number;
    readonly restoresPercent: number;
  }>;
}

export interface LimitPool {
  readonly driver: ServerProvider["driver"];
  readonly accounts: readonly LimitAccount[];
  readonly windows: readonly LimitPoolWindow[];
}

function hasDuplicateCursorTotal(pool: LimitPool): boolean {
  if (pool.windows.length !== 2) return false;
  const total = pool.windows.find((window) => window.id === "totalPercentUsed");
  const auto = pool.windows.find((window) => window.id === "autoPercentUsed");
  return (
    total !== undefined &&
    auto !== undefined &&
    total.members.length === auto.members.length &&
    total.members.every(({ account, window }) =>
      account.limits.windows.some(
        (candidate) =>
          candidate.id === auto.id &&
          candidate.kind === auto.kind &&
          candidate.usedPercent === window.usedPercent &&
          candidate.resetsAt === window.resetsAt,
      ),
    )
  );
}

export function isAntigravityThirdPartyWindow(
  window: Pick<ServerProviderUsageWindow, "id">,
): boolean {
  return /^(3p|claude|gpt)-/i.test(window.id);
}

export function displayLimitWindows(
  pool: LimitPool,
  options?: { readonly antigravityOwnModelsOnly?: boolean },
) {
  if (pool.driver === "antigravity") {
    const ownWindows = options?.antigravityOwnModelsOnly
      ? pool.windows.filter((window) => !isAntigravityThirdPartyWindow(window))
      : pool.windows;
    const visible = ownWindows.length > 0 ? ownWindows : pool.windows;
    return [...visible].sort(
      (left, right) =>
        Number(!left.id.startsWith("gemini-")) - Number(!right.id.startsWith("gemini-")) ||
        left.id
          .replace(/-(5h|weekly|quota)$/, "")
          .localeCompare(right.id.replace(/-(5h|weekly|quota)$/, "")) ||
        WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind],
    );
  }
  if (pool.driver !== "cursor") return pool.windows;
  const hasAuto = pool.windows.some((window) => window.id === "autoPercentUsed");
  const hasApi = pool.windows.some((window) => window.id === "apiPercentUsed");
  const hideTotal = (hasAuto && hasApi) || hasDuplicateCursorTotal(pool);
  return pool.windows
    .filter((window) => !hideTotal || window.id !== "totalPercentUsed")
    .sort((left, right) => cursorUsageWindowRank(left.id) - cursorUsageWindowRank(right.id));
}

const WINDOW_KIND_ORDER: Record<ServerProviderUsageWindow["kind"], number> = {
  session: 0,
  weekly: 1,
  monthly: 2,
  other: 3,
};

export function collectLimitPools(
  accounts: readonly LimitAccount[],
  now: number,
): readonly LimitPool[] {
  const byDriver = new Map<ServerProvider["driver"], LimitAccount[]>();
  for (const account of accounts) {
    const list = byDriver.get(account.driver);
    if (list) list.push(account);
    else byDriver.set(account.driver, [account]);
  }
  return [...byDriver].map(([driver, members]) => {
    const orderWindow = members
      .flatMap((account) => account.limits.windows)
      .sort((left, right) => WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind])[0];
    const orderReset = (account: LimitAccount) => {
      const window = account.limits.windows.find(
        (window) => orderWindow && poolKey(driver, window) === poolKey(driver, orderWindow),
      );
      return (
        (window ? resetMillis(poolMember(account, window, now).window) : null) ??
        Number.POSITIVE_INFINITY
      );
    };
    const sorted = [...members].sort(
      (left, right) =>
        orderReset(left) - orderReset(right) ||
        accountSortName(left).localeCompare(accountSortName(right)) ||
        left.key.localeCompare(right.key),
    );
    return { driver, accounts: sorted, windows: poolWindows(sorted, now) };
  });
}

function accountSortName(account: LimitAccount): string {
  return (account.displayName ?? account.email ?? account.key).toLowerCase();
}

const CODEX_PLAN_CAPACITY: Record<string, number> = {
  "ChatGPT Plus Subscription": 1,
  "ChatGPT Pro 100 Subscription": 5,
  "ChatGPT Pro 200 Subscription": 20,
};
// Claude's published plan multipliers describe the session allowance only.
const CLAUDE_SESSION_CAPACITY: Record<string, number> = { Pro: 1, Max: 5, Ultra: 20 };

function planCapacity(account: LimitAccount, kind: ServerProviderUsageWindow["kind"]) {
  if (!account.plan) return undefined;
  if (account.driver === "codex" && (kind === "session" || kind === "weekly")) {
    return CODEX_PLAN_CAPACITY[account.plan];
  }
  if (account.driver === "claudeAgent" && kind === "session") {
    return CLAUDE_SESSION_CAPACITY[account.plan];
  }
  return undefined;
}

// Codex ids name slots, so pool by kind; other drivers' ids identify distinct allowances.
function poolKey(driver: ServerProvider["driver"], window: ServerProviderUsageWindow): string {
  return driver === "codex" ? window.kind : `${window.kind}:${window.id}`;
}

function poolMember(account: LimitAccount, reported: ServerProviderUsageWindow, now: number) {
  const spentWeekly =
    reported.kind === "session"
      ? account.limits.windows.find(
          (window) =>
            window.usedPercent >= 100 &&
            (account.driver === "claudeAgent"
              ? window.id === "seven_day"
              : account.driver === "codex"
                ? window.kind === "weekly"
                : account.driver === "antigravity" &&
                  window.kind === "weekly" &&
                  window.id.replace(/-weekly$/, "") === reported.id.replace(/-5h$/, "")),
        )
      : undefined;
  if (!spentWeekly) return { account, window: reported, refillPercent: reported.usedPercent };

  const weeklyReset = resetMillis(spentWeekly);
  const sessionReset = resetMillis(reported);
  const cutoff = Math.max(now, Date.parse(account.limits.checkedAt));
  let resetsAt: string | undefined;
  let refillPercent = 0;
  // A stale or missing clock cannot tell us when blocked quota becomes usable.
  if (
    weeklyReset !== null &&
    sessionReset !== null &&
    weeklyReset > cutoff &&
    sessionReset > cutoff
  ) {
    if (sessionReset <= weeklyReset) {
      resetsAt = spentWeekly.resetsAt;
      refillPercent = 100;
    } else if (reported.usedPercent >= 100) {
      resetsAt = reported.resetsAt;
      refillPercent = 100;
    } else {
      resetsAt = spentWeekly.resetsAt;
      refillPercent = 100 - Math.max(0, Math.min(100, reported.usedPercent));
    }
  }
  return {
    account,
    // Suppression is not session spending, so it has no session pace clock.
    window: { ...reported, usedPercent: 100, resetsAt, windowDurationMins: undefined },
    refillPercent,
  };
}

/** Neumaier compensated summation. */
function compensatedSum(values: readonly number[]): number {
  let sum = 0;
  let correction = 0;
  for (const value of values) {
    const next = sum + value;
    correction += Math.abs(sum) >= Math.abs(value) ? sum - next + value : value - next + sum;
    sum = next;
  }
  return sum + correction;
}

function poolWindows(accounts: readonly LimitAccount[], now: number): readonly LimitPoolWindow[] {
  const byKey = new Map<string, LimitPoolMember[]>();
  for (const account of accounts) {
    for (const reported of account.limits.windows) {
      const member = poolMember(account, reported, now);
      const { window } = member;
      const pooled = poolKey(account.driver, window);
      const key = byKey.get(pooled)?.some((member) => member.account === account)
        ? `${window.kind}:${window.id}`
        : pooled;
      const list = byKey.get(key);
      if (list) list.push(member);
      else byKey.set(key, [member]);
    }
  }
  const pools = [...byKey].map(([key, members]): LimitPoolWindow => {
    const memberByAccount = new Map(members.map((member) => [member.account.key, member]));
    const first = members[0]!.window;
    const id = members[0]!.account.driver === "codex" ? key : first.id;
    // One unknown plan makes the pool incomparable by plan, so every member then counts once.
    const capacities = members.map((m) => planCapacity(m.account, first.kind));
    const weights = capacities.every((capacity) => capacity !== undefined)
      ? capacities
      : members.map(() => 1);
    const weightOf = new Map(members.map((m, index) => [m, weights[index]!]));
    const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
    // Sum in value order so reset order cannot change the rounded result.
    const usedPercent =
      compensatedSum(
        members.map((m) => m.window.usedPercent * weightOf.get(m)!).sort((a, b) => a - b),
      ) / totalWeight;
    // Judge pace only for windows with reset clocks; others add spend without elapsed time.
    const timed = members.flatMap((m) => {
      const share = elapsedShare(m.window, now);
      return share === null
        ? []
        : [{ used: m.window.usedPercent, elapsed: share, weight: weightOf.get(m)! }];
    });
    const timedWeight = timed.reduce((sum, t) => sum + t.weight, 0);
    const timedUsed = timed.reduce((sum, t) => sum + t.used * t.weight, 0) / timedWeight;
    const meanElapsed =
      timed.length > 0
        ? timed.reduce((sum, t) => sum + t.elapsed * t.weight, 0) / timedWeight
        : null;
    const resets = members
      .flatMap((member) => {
        const at = resetMillis(member.window);
        return at === null
          ? []
          : [
              {
                member,
                at,
                restoresPercent: Math.round(
                  (member.refillPercent * weightOf.get(member)!) / totalWeight,
                ),
              },
            ];
      })
      .sort((left, right) => left.at - right.at);
    return {
      id,
      kind: first.kind,
      label: first.label,
      members,
      columns: accounts.map(
        (account) => memberByAccount.get(account.key) ?? { account, window: null },
      ),
      usedPercent: Math.round(usedPercent),
      remainingPercent: Math.round(100 - usedPercent),
      pace: meanElapsed === null ? null : paceOfShares(timedUsed, meanElapsed),
      resets,
    };
  });
  return pools.sort((left, right) => WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind]);
}

function limitsNotice(limits: ServerProviderUsageLimits): string | null {
  if (limits.unavailable?.reason === "unsupported") {
    return limits.unavailable.message ?? "This account has no subscription limits.";
  }
  if (limits.unavailable?.reason === "probeFailed") {
    return limits.unavailable.message ?? "Could not read limits.";
  }
  return limits.windows.length === 0 ? "No limits reported." : null;
}

export function remainingPercent(window: ServerProviderUsageWindow): number {
  return Math.round(100 - Math.max(0, Math.min(100, window.usedPercent)));
}

function resetMillis(window: ServerProviderUsageWindow): number | null {
  if (window.resetsAt === undefined) return null;
  const at = Date.parse(window.resetsAt);
  return Number.isFinite(at) ? at : null;
}

export function elapsedShare(window: ServerProviderUsageWindow, now: number): number | null {
  const resetsAt = resetMillis(window);
  if (resetsAt === null || window.windowDurationMins === undefined) return null;
  const length = window.windowDurationMins * MINUTE;
  if (length <= 0) return null;
  return Math.max(0, Math.min(1, (length - (resetsAt - now)) / length));
}

// Bars show quota remaining, so even pace tracks time remaining.
export function paceRemainingPercent(
  window: ServerProviderUsageWindow,
  now: number,
): number | null {
  const elapsed = elapsedShare(window, now);
  return elapsed === null ? null : Math.round((1 - elapsed) * 100);
}

export type LimitPace = "ahead" | "on" | "under";

export function paceOf(window: ServerProviderUsageWindow, now: number): LimitPace | null {
  const elapsed = elapsedShare(window, now);
  return elapsed === null ? null : paceOfShares(window.usedPercent, elapsed);
}

function paceOfShares(usedPercent: number, elapsed: number): LimitPace {
  const gap = usedPercent - elapsed * 100;
  if (gap > 5) return "ahead";
  if (gap < -5) return "under";
  return "on";
}

/** One redeemable reset as clients offer it; `input` already names the chosen credit. */
export interface ResetCreditChoice {
  readonly key: string;
  readonly summary: string;
  readonly actionLabel: string;
  readonly confirmDescription: string;
  readonly availableCount: number;
  readonly input: ProviderConsumeResetCreditInput;
}

export type ResetCountdown =
  | { readonly kind: "now" }
  | { readonly kind: "momentarily" }
  | { readonly kind: "in"; readonly ms: number };

export function resetCountdown(
  window: ServerProviderUsageWindow,
  now: number,
): ResetCountdown | null {
  const resetsAt = resetMillis(window);
  if (resetsAt === null) return null;
  if (resetsAt <= now) return { kind: "now" };
  if (resetsAt - now < MINUTE) return { kind: "momentarily" };
  return { kind: "in", ms: resetsAt - now };
}

export const USAGE_LIMITS_COMMAND = {
  name: "usage-limits",
  description: "Show this provider's usage limits",
} satisfies ServerProviderSlashCommand;

export function isUsageLimitsCommand(prompt: string): boolean {
  return prompt.trim().toLowerCase() === "/usage-limits";
}

export function hasProviderUsageLimits(
  driver: ServerProvider["driver"],
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
): boolean {
  return (
    providersWithLimits(providers).some((provider) => provider.driver === driver) ||
    sources.some(
      (source) =>
        source.accounts.some((account) => account.driver === driver) ||
        (source.error !== undefined && source.accounts.length === 0),
    )
  );
}

export function sameUsageLimitCommandCoverage(
  previous: UsageLimitSourceSnapshots,
  next: UsageLimitSourceSnapshots,
): boolean {
  const coverage = (sources: UsageLimitSourceSnapshots) =>
    new Set(
      sources.flatMap((source) =>
        source.error !== undefined && source.accounts.length === 0
          ? ["*"]
          : source.accounts.map((account) => String(account.driver)),
      ),
    );
  const before = coverage(previous);
  const after = coverage(next);
  return before.size === after.size && [...before].every((driver) => after.has(driver));
}

/** Advertise on workspace catalogs too, which replace the global command list. */
export function withUsageLimitsCommands(
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
): ServerProvider[] {
  const supportedDrivers = new Set([
    ...providersWithLimits(providers).map((provider) => provider.driver),
    ...sources.flatMap((source) => source.accounts.map((account) => account.driver)),
  ]);
  const unreadableSource = sources.some(
    (source) => source.error !== undefined && source.accounts.length === 0,
  );
  return providers.map((provider) => {
    if (!unreadableSource && !supportedDrivers.has(provider.driver)) return provider;
    const commands = (items: readonly ServerProviderSlashCommand[]) => [
      ...items.filter((command) => command.name !== USAGE_LIMITS_COMMAND.name),
      USAGE_LIMITS_COMMAND,
    ];
    return {
      ...provider,
      slashCommands: commands(provider.slashCommands),
      ...(provider.workspaceSnapshots
        ? {
            workspaceSnapshots: provider.workspaceSnapshots.map((snapshot) => ({
              ...snapshot,
              slashCommands: commands(snapshot.slashCommands),
            })),
          }
        : {}),
    };
  });
}

/** The hubs an instance sends its requests through: those whose address is its endpoint. */
export function instanceHubs(
  provider: ServerProvider,
  sources: UsageLimitSourceSnapshots,
): UsageLimitSourceSnapshots {
  const endpoint = provider.auth.endpoint;
  return endpoint === undefined ? [] : sources.filter((source) => source.origin === endpoint);
}

// Antigravity meters Gemini Argon, Gemini Carbon, other Gemini, and Claude/GPT models apart.
function antigravityQuotaFamily(id: string) {
  if (!id.startsWith("gemini")) return "shared";
  return id.includes("argon") ? "argon" : id.includes("carbon") ? "carbon" : "gemini";
}

/** Each Antigravity quota blocks only the models it meters. */
export function antigravityWindowLimitsModel(
  window: Pick<ServerProviderUsageWindow, "id">,
  model: string | null,
): boolean {
  // A hub can prefix model ids, such as "ag/gemini-3.1-pro".
  const base = model?.slice(model.lastIndexOf("/") + 1);
  // An alias such as "fast" may route to either quota, so both hold it back.
  if (base === undefined || !/^(gemini|claude|gpt)/.test(base)) return true;
  return antigravityQuotaFamily(window.id) === antigravityQuotaFamily(base);
}

/** The hub accounts that serve a model: those that list it, else every account of the driver. */
export function hubRoutes(
  sources: UsageLimitSourceSnapshots,
  driver: ServerProvider["driver"],
  model: string | null,
): (account: UsageLimitSourceAccount) => boolean {
  // Claude Code's 1M-context suffix is not part of the model id a hub routes.
  const full = model?.replace(/\[1m\]$/i, "");
  // The hub routes a thinking suffix such as "gpt-5.2(high)" by its base model when one lists it.
  const base = full?.replace(/\([^)]*\)$/, "");
  const lists = (id: string | undefined) =>
    sources.some((source) => source.accounts.some((account) => account.models?.includes(id ?? "")));
  const slug = lists(base) ? base : full;
  const listed = (account: UsageLimitSourceAccount) =>
    slug !== undefined && account.models?.includes(slug) === true;
  const serving = new Set(
    sources.flatMap((source) => source.accounts.filter(listed).map((account) => account.driver)),
  );
  // Model ids such as "opus" are aliases no hub lists, so no listing falls back to the driver.
  if (serving.size === 0)
    return (account) => account.driver === driver && account.models?.length !== 0;
  // An account whose model list was unreadable may serve the model too.
  return (account) =>
    account.models ? listed(account) : serving.has(account.driver) || account.driver === driver;
}

export function findMagpieAccountForProvider(
  provider: ServerProvider,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
): UsageLimitSourceAccount | null {
  const magpieSources = sources.filter((source) => source.kind === "magpie");
  if (magpieSources.length === 0) return null;
  const resolveKey = accountKeyResolver([
    ...providers.filter((entry) => entry.enabled).map(nativeReport),
    ...magpieSources.flatMap((source) => source.accounts),
  ]);
  const providerKey = resolveKey(nativeReport(provider));
  if (!providerKey) return null;
  let best: UsageLimitSourceAccount | null = null;
  for (const source of magpieSources) {
    for (const account of source.accounts) {
      if (account.driver !== provider.driver) continue;
      if (limitsNotice(account.usageLimits) !== null) continue;
      if (resolveKey(account) !== providerKey) continue;
      if (
        !best ||
        Date.parse(account.usageLimits.checkedAt) > Date.parse(best.usageLimits.checkedAt)
      ) {
        best = account;
      }
    }
  }
  return best;
}

export function collectProviderUsageLimits(
  instanceId: ProviderInstanceId,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
  model: string | null = null,
): UsageLimitsReport | null {
  const selected = providers.find((provider) => provider.instanceId === instanceId);
  if (!selected) return null;
  const effectiveSources =
    selected.usageLimitSource === "native"
      ? sources.filter((source) => source.kind !== "magpie")
      : sources;
  // Only an instance sent to a hub is known to reach the accounts that hub routes its model to.
  const hubs = instanceHubs(selected, effectiveSources);
  const routes =
    hubs.length > 0
      ? hubRoutes(hubs, selected.driver, model)
      : (account: UsageLimitSourceAccount) => account.driver === selected.driver;
  const shownHubs = hubs.length > 0 ? hubs : effectiveSources;
  const drivers = new Set(
    shownHubs.flatMap((source) => source.accounts.filter(routes).map((account) => account.driver)),
  );
  if (drivers.size === 0) drivers.add(selected.driver);
  if (![...drivers].some((driver) => hasProviderUsageLimits(driver, providers, effectiveSources))) {
    return null;
  }
  const resolveKey = accountKeyResolver([
    ...providers.filter((provider) => provider.enabled).map(nativeReport),
    ...effectiveSources.flatMap((source) => source.accounts),
  ]);
  const hasMagpieSource = effectiveSources.some((source) => source.kind === "magpie");
  const magpieAccountsByKey = new Map<string, UsageLimitSourceAccount>();
  if (hasMagpieSource && selected.usageLimitSource !== "native") {
    for (const source of shownHubs) {
      if (source.kind !== "magpie") continue;
      for (const account of source.accounts.filter(routes)) {
        if (limitsNotice(account.usageLimits) !== null) continue;
        const key = resolveKey(account);
        if (key) magpieAccountsByKey.set(key, account);
      }
    }
  }
  // Behind a hub, a local login counts only when it is one of the accounts the hub routes to.
  const routedKeys =
    hubs.length > 0
      ? new Set(hubs.flatMap((source) => source.accounts.filter(routes).map(resolveKey)))
      : null;
  type NativeSnapshot = { provider: ServerProvider; limits: ServerProviderUsageLimits };
  const nativeByAccount = new Map<
    string,
    { usage: NativeSnapshot; credits: NativeSnapshot | null }
  >();
  for (const provider of providersWithLimits(providers)) {
    if (hasMagpieSource && provider.usageLimitSource === "magpie") continue;
    if (!drivers.has(provider.driver) || !provider.usageLimits) continue;
    const accountKey = resolveKey(nativeReport(provider));
    if (routedKeys && (accountKey === null || !routedKeys.has(accountKey))) continue;
    const magpieOverride = accountKey ? magpieAccountsByKey.get(accountKey) : undefined;
    // Magpie reset credits are display-only; keep only the provider's native resetCredits so
    // thread details never wire Magpie's credit count to a clickable native redemption button.
    const effectiveLimits: ServerProviderUsageLimits = magpieOverride
      ? (() => {
          const { resetCredits: _magpieCredits, ...magpieWithoutCredits } =
            magpieOverride.usageLimits;
          return provider.usageLimits.resetCredits
            ? { ...magpieWithoutCredits, resetCredits: provider.usageLimits.resetCredits }
            : magpieWithoutCredits;
        })()
      : provider.usageLimits;
    const snapshot = {
      provider,
      limits: effectiveLimits,
    };
    const key = accountKey ?? `instance:${provider.instanceId}`;
    const previous = nativeByAccount.get(key);
    const previousUsable = previous ? limitsNotice(previous.usage.limits) === null : false;
    const usable = limitsNotice(snapshot.limits) === null;
    const providerWins =
      !previous ||
      (usable && !previousUsable) ||
      (usable === previousUsable &&
        Date.parse(snapshot.limits.checkedAt) > Date.parse(previous.usage.limits.checkedAt));
    const previousCredit = previous?.credits;
    const credits =
      snapshot.limits.resetCredits &&
      (!previousCredit ||
        Date.parse(snapshot.limits.checkedAt) > Date.parse(previousCredit.limits.checkedAt))
        ? snapshot
        : (previousCredit ?? null);
    nativeByAccount.set(key, {
      usage: providerWins ? snapshot : previous.usage,
      credits,
    });
  }
  const native = [...nativeByAccount.values()];
  const nativeAccountKeys = new Set(
    native.flatMap(({ usage: { provider, limits } }) => {
      const key = resolveKey(nativeReport(provider));
      return key && limits.windows.length && !limits.unavailable ? [key] : [];
    }),
  );
  const accounts: Array<UsageLimitsReport["accounts"][number]> = [];
  const notices: string[] = [];
  for (const {
    usage: { provider, limits },
    credits,
  } of native) {
    const key = resolveKey(nativeReport(provider));
    // Only a CLIProxy hub this instance reaches may redeem a credit for its thread.
    const hubCredits = shownHubs
      .filter((source) => source.kind === "cliproxy")
      .flatMap((source) => source.accounts.map((account) => ({ source, account })))
      .filter(
        ({ account }) =>
          key !== null &&
          resolveKey(account) === key &&
          account.usageLimits.resetCredits &&
          !limitsNotice(account.usageLimits),
      )
      .sort(
        (a, b) =>
          Date.parse(b.account.usageLimits.checkedAt) - Date.parse(a.account.usageLimits.checkedAt),
      )[0];
    const hubCreditId = hubCredits?.account.usageLimits.resetCredits?.nextCreditId;
    const showHubCredits =
      hubCredits &&
      (!credits ||
        Date.parse(hubCredits.account.usageLimits.checkedAt) >
          Date.parse(credits.limits.checkedAt));
    const shownCredits = showHubCredits
      ? hubCredits.account.usageLimits.resetCredits
      : credits?.limits.resetCredits;
    accounts.push({
      id: provider.instanceId,
      driver: provider.driver,
      label: `${provider.displayName?.trim() || String(provider.driver)} [${provider.instanceId}]`,
      ...(provider.auth.label ? { plan: provider.auth.label } : {}),
      instanceId: provider.instanceId,
      resetCreditInput:
        hubCreditId && hubCredits
          ? {
              sourceId: hubCredits.source.id,
              accountId: hubCredits.account.id,
              creditId: hubCreditId,
            }
          : { instanceId: credits?.provider.instanceId ?? provider.instanceId },
      ...(provider.displayName ? { displayName: provider.displayName } : {}),
      ...(provider.accentColor ? { accentColor: provider.accentColor } : {}),
      ...(provider.auth.email ? { email: provider.auth.email } : {}),
      limits: shownCredits ? { ...limits, resetCredits: shownCredits } : limits,
    });
  }
  for (const source of shownHubs) {
    const matching = source.accounts.filter(routes);
    for (const account of matching) {
      const key = resolveKey(account);
      if (key && nativeAccountKeys.has(key)) continue;
      accounts.push({
        id: `${source.id}:${account.id}`,
        driver: account.driver,
        label: `${source.label} · ${hubAccountName(account)}`,
        sourceLabel: source.kind === "magpie" ? source.label : "CLI Proxy",
        ...(source.kind === "cliproxy" && account.usageLimits.resetCredits?.nextCreditId
          ? {
              resetCreditInput: {
                sourceId: source.id,
                accountId: account.id,
                creditId: account.usageLimits.resetCredits.nextCreditId,
              },
            }
          : {}),
        ...(account.plan ? { plan: account.plan } : {}),
        ...(account.email ? { email: account.email } : {}),
        limits: account.usageLimits,
      });
    }
    if (source.error && (matching.length > 0 || source.accounts.length === 0)) {
      notices.push(`${source.label}: ${source.error}`);
    }
  }
  return { createdAt: DateTime.formatIso(DateTime.makeUnsafe(now)), accounts, notices };
}

export function orderLimitPools<T extends { readonly driver: string }>(
  pools: readonly T[],
  preferredOrder: readonly string[] | undefined,
): readonly T[] {
  if (!preferredOrder || preferredOrder.length === 0) return pools;
  const rank = new Map(preferredOrder.map((driver, index) => [driver, index]));
  // Hermes lacks Array.prototype.toSorted; copy via map before sorting.
  return pools
    .map((pool, index) => ({
      pool,
      rank: rank.get(String(pool.driver)) ?? preferredOrder.length + index,
    }))
    .sort((left, right) => left.rank - right.rank)
    .map((entry) => entry.pool);
}

export function moveLimitPool<T extends { readonly driver: string }>(
  pools: readonly T[],
  preferredOrder: readonly string[] | undefined,
  index: number,
  delta: -1 | 1,
): readonly string[] | null {
  const targetIndex = index + delta;
  if (index < 0 || index >= pools.length || targetIndex < 0 || targetIndex >= pools.length) {
    return null;
  }
  const nextDrivers = pools.map((pool) => String(pool.driver));
  const current = nextDrivers[index]!;
  nextDrivers[index] = nextDrivers[targetIndex]!;
  nextDrivers[targetIndex] = current;
  // Preserve any hidden/offline providers previously saved in preferredOrder.
  const seen = new Set(nextDrivers);
  for (const driver of preferredOrder ?? []) {
    if (!seen.has(driver)) nextDrivers.push(driver);
  }
  return nextDrivers;
}
