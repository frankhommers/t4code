import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import type { UsageLimitsDisplayPreferences } from "@t3tools/contracts";
import {
  collectLimitAccounts,
  collectLimitPools,
  collectMergedMagpieQuotaGroups,
  displayLimitWindows,
  orderLimitPools,
  paceRemainingPercent,
  remainingPercent,
  type LimitAccount,
  type LimitPoolWindow,
  type LimitPresentations,
} from "@t3tools/shared/usageLimits";
import {
  magpieUsageLimitCardKey,
  nativeUsageAccountLegacyKeys,
  nativeUsageAccountPreferenceKey,
  orderUsageLimitCards,
  resolveUsageCardAccounts,
  resolveVisibleAccountWindows,
  sanitizeUsageAccountLabel,
  sortAccountUsageWindows,
} from "@t3tools/shared/usageLimitsDisplay";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../i18n/messages";

import { providerColors } from "../features/usage/providerColors";
import type { WidgetTheme } from "./widgetTheme";

/**
 * Copy for the widget, which runs without the app's catalogs. `{name}` tokens are filled in by the
 * widget; `moreInApp` is keyed by count.
 */
export interface SubscriptionUsageText {
  refresh: string;
  noSessionLimit: string;
  noWeeklyLimit: string;
  subscriptionRemaining: string;
  percentLeft: string;
  windowPercentLeft: string;
  left: string;
  notApplicable: string;
  openApp: string;
  noLimits: string;
  asOf: string;
  tapToConnect: string;
  shortWeekly: string;
  shortSession: string;
  weeklyLabel: string;
  sessionLabel: string;
  weeklyQuotaLabel: string;
  unitDay: string;
  unitDayHour: string;
  paceTitle: string;
  paceAhead: string;
  paceOn: string;
  paceUnder: string;
  providerAccessibility: string;
  windowAccessibility: string;
  moreInApp: Record<string, string>;
}

export interface WidgetLimitAccount {
  name: string;
  color?: string;
  /** Absent when this account does not report the window. */
  remaining?: number;
  refill?: number;
  resetsAt?: number;
  reset?: string;
  durationMs?: number;
}

export interface SubscriptionUsageSnapshot {
  theme?: WidgetTheme;
  url?: string;
  text?: SubscriptionUsageText;
  checkedAt: number;
  providers: Array<{
    driver: string;
    name: string;
    colors?: { light: string; dark: string };
    detail: string;
    windows: Array<{
      id?: string;
      kind?: string;
      label: string;
      remaining: number;
      expiresAt?: number;
      reset: string;
      shortReset?: string;
      pace?: "ahead" | "on" | "under";
      paceTimeLeft?: number;
      resetsAt?: number;
      durationMs?: number;
      accounts?: WidgetLimitAccount[];
    }>;
    expiresAt: number;
    totalWindows: number;
  }>;
}

export interface SubscriptionUsageSnapshotOptions {
  readonly providerOrder?: readonly string[];
  readonly antigravityOwnModelsOnly?: boolean;
  readonly hiddenWindowKeys?: readonly string[];
  readonly displayPreferences?: UsageLimitsDisplayPreferences | undefined;
}

// Core subscription providers prioritized in the widget when the user has not customized order.
const CORE_WIDGET_DRIVERS = ["codex", "claudeAgent", "antigravity", "cursor", "grok"] as const;

const WIDGET_PROVIDER_NAMES: Readonly<Record<string, string>> = {
  codex: "Codex",
  claudeAgent: "Claude",
  antigravity: "Antigravity",
  cursor: "Cursor",
  grok: "Grok",
  opencode: "OpenCode",
  pi: "Pi",
  muse: "Muse",
};

function widgetProviderColorKind(driver: string): keyof ReturnType<typeof providerColors> {
  switch (driver) {
    case "claudeAgent":
      return "claude";
    case "codex":
    case "grok":
    case "cursor":
    case "opencode":
    case "antigravity":
    case "pi":
    case "muse":
      return driver;
    default:
      return "codex";
  }
}

// Keep widget readings aligned with the in-app Limits view: never blank out known quotas,
// and refresh automatically at most once per minute while the app is active.
export const SNAPSHOT_MAX_AGE = 4 * 60 * 60_000;
export const WIDGET_REFRESH_INTERVAL = 60_000;
const COUNTDOWN_TICK_INTERVAL = 15 * 60_000;
const COUNTDOWN_TICK_HORIZON = 2 * 60 * 60_000;
const MAX_TIMELINE_ENTRIES = 12;

export function createWidgetRefresher<Id>(refresh: (id: Id) => Promise<unknown>) {
  const attempted = new Map<Id, number>();
  const pending = new Set<Id>();
  return async (connected: readonly Id[], now: number) => {
    await Promise.allSettled(
      connected.map(async (id) => {
        if (pending.has(id) || now - (attempted.get(id) ?? -Infinity) < WIDGET_REFRESH_INTERVAL)
          return;
        attempted.set(id, now);
        pending.add(id);
        try {
          await refresh(id);
        } finally {
          pending.delete(id);
        }
      }),
    );
  };
}

// Widget snapshots must not persist account emails.
function accountName(account: LimitAccount, resolve: MessageResolver) {
  if (account.displayName && !account.displayName.includes("@")) return account.displayName;
  const email = account.email ?? account.displayName;
  if (!email?.includes("@"))
    return resolve(msg("Account", { $context: "an unnamed provider account" }));
  const [local = "", domain = ""] = email.split("@");
  return `${local[0] ?? ""}${domain[0] ?? ""}`.toUpperCase();
}

function clockLabel(at: number, from: number) {
  const time = { hour: "numeric", minute: "2-digit" } as const;
  if (new Date(at).toDateString() === new Date(from).toDateString())
    return new Date(at).toLocaleTimeString(undefined, time);
  return new Date(at).toLocaleString(
    undefined,
    at - from < 6 * 86_400_000 ? { weekday: "short", ...time } : { month: "short", day: "numeric" },
  );
}

function widgetAccounts(window: LimitPoolWindow, resolve: MessageResolver): WidgetLimitAccount[] {
  const seen = new Map<string, number>();
  return window.columns.map((column) => {
    // Redacted initials can collide, and the widget keys segments by name.
    const base = accountName(column.account, resolve);
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    const color = normalizeProviderAccentColor(column.account.accentColor);
    // expo-widgets cannot convert an explicit undefined into a Kotlin value.
    const account = { name: count > 1 ? `${base}${count}` : base, ...(color && { color }) };
    if (column.window === null) return account;
    const checkedAt = Date.parse(column.account.limits.checkedAt);
    const resetsAt = column.window.resetsAt ? Date.parse(column.window.resetsAt) : NaN;
    // A reset at or before the observation already happened.
    const reset = resetsAt > checkedAt;
    return {
      ...account,
      remaining: remainingPercent(column.window),
      refill: reset ? column.refillPercent : 0,
      ...(reset && {
        resetsAt,
        reset: clockLabel(resetsAt, checkedAt),
      }),
      ...(column.window.windowDurationMins && {
        durationMs: column.window.windowDurationMins * 60_000,
      }),
    };
  });
}

function windowPaceTiming(window: LimitPoolWindow) {
  const timed = window.members.flatMap((member) => {
    const checkedAt = Date.parse(member.account.limits.checkedAt);
    const resetsAt = member.window.resetsAt ? Date.parse(member.window.resetsAt) : NaN;
    const durationMins = member.window.windowDurationMins;
    if (!Number.isFinite(checkedAt) || !Number.isFinite(resetsAt) || !durationMins) return [];
    if (resetsAt <= checkedAt) return [];
    const paceTimeLeft = paceRemainingPercent(member.window, checkedAt);
    if (paceTimeLeft === null) return [];
    return [{ paceTimeLeft, resetsAt, durationMs: durationMins * 60_000 }];
  });
  if (timed.length === 0) return {};
  const paceTimeLeft = Math.round(
    timed.reduce((sum, entry) => sum + entry.paceTimeLeft, 0) / timed.length,
  );
  if (timed.length === 1) {
    return {
      paceTimeLeft,
      resetsAt: timed[0]!.resetsAt,
      durationMs: timed[0]!.durationMs,
    };
  }
  return { paceTimeLeft };
}

// A reset at or before its account's observation already happened, so it cannot expire the snapshot.
const isUpcoming = (reset: LimitPoolWindow["resets"][number]) =>
  reset.at > Date.parse(reset.member.account.limits.checkedAt);

const resetTime = (at: number) =>
  new Date(at).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

function subscriptionUsageText(
  resolve: MessageResolver,
  maxHiddenWindows: number,
): SubscriptionUsageText {
  return {
    refresh: resolve(msg("Open {app} to refresh", { app: "T4" })),
    noSessionLimit: resolve(msg("No session limit reported")),
    noWeeklyLimit: resolve(msg("No weekly limit reported")),
    subscriptionRemaining: resolve(msg("Subscription remaining")),
    percentLeft: resolve(msg("{remaining}% left", { remaining: "{remaining}" })),
    windowPercentLeft: resolve(
      msg("{window} · {remaining}% left", { window: "{window}", remaining: "{remaining}" }),
    ),
    left: resolve(msg("left", { $context: "follows a bold percentage, as in 40% left" })),
    notApplicable: resolve(msg("N/A", { $context: "no usage limit for the chosen period" })),
    openApp: resolve(msg("Open {app}", { app: "T4" })),
    noLimits: resolve(msg("No subscription limits available.")),
    asOf: resolve(msg("As of {time}", { time: "{time}" })),
    tapToConnect: resolve(msg("Tap to connect in {app}", { app: "T4" })),
    shortWeekly: resolve(msg("W", { $context: "ultra-short weekly badge in compact widget row" })),
    shortSession: resolve(
      msg("5h", { $context: "ultra-short 5-hour badge in compact widget row" }),
    ),
    weeklyLabel: resolve(msg("Weekly", { $context: "short widget label for weekly quota" })),
    sessionLabel: resolve(msg("5-hour", { $context: "short widget label for 5-hour quota" })),
    weeklyQuotaLabel: resolve(
      msg("Weekly", { $context: "short widget caption for single weekly quota" }),
    ),
    unitDay: resolve(msg("d", { $context: "compact countdown day unit, e.g. 6d" })),
    unitDayHour: resolve(
      msg("h", { $context: "compact countdown hour unit after days, e.g. 6d 9h" }),
    ),
    paceTitle: resolve(msg("Pace", { $context: "compact widget footer label for usage pace" })),
    paceAhead: resolve(msg("Fast", { $context: "short usage pace: ahead of pace" })),
    paceOn: resolve(msg("Steady", { $context: "short usage pace: on pace" })),
    paceUnder: resolve(msg("Slow", { $context: "short usage pace: under pace" })),
    providerAccessibility: resolve(
      // oxlint-disable-next-line t3code/no-untranslated-copy -- placeholders the widget fills in
      msg("{provider}. {detail}.", { provider: "{provider}", detail: "{detail}" }),
    ),
    windowAccessibility: resolve(
      msg("{provider}, {window}, {remaining} percent remaining. {reset}. {detail}.", {
        provider: "{provider}",
        window: "{window}",
        remaining: "{remaining}",
        reset: "{reset}",
        // oxlint-disable-next-line t3code/no-untranslated-copy -- placeholders the widget fills in
        detail: "{detail}",
      }),
    ),
    moreInApp: Object.fromEntries(
      Array.from({ length: maxHiddenWindows }, (_, index) => [
        String(index + 1),
        resolve(
          msg("{count, plural, one {{count} more in {app}} other {{count} more in {app}}}", {
            count: index + 1,
            app: "T4",
          }),
        ),
      ]),
    ),
  };
}

function resolveWidgetDrivers(
  accounts: readonly LimitAccount[],
  configuredDrivers: ReadonlySet<string>,
  providerOrder: readonly string[] | undefined,
): readonly string[] {
  const activeDrivers = new Set<string>();
  for (const driver of CORE_WIDGET_DRIVERS) {
    if (configuredDrivers.has(driver) || accounts.some((account) => account.driver === driver)) {
      activeDrivers.add(driver);
    }
  }
  for (const account of accounts) {
    activeDrivers.add(String(account.driver));
  }
  const ordered = orderLimitPools(
    [...activeDrivers].map((driver) => ({ driver })),
    providerOrder && providerOrder.length > 0 ? providerOrder : CORE_WIDGET_DRIVERS,
  );
  const driversWithAccounts = new Set(accounts.map((account) => String(account.driver)));
  // Prioritize providers that actually have live quota pools so empty ones do not evict them from small widgets.
  return [
    ...ordered.filter((entry) => driversWithAccounts.has(entry.driver)),
    ...ordered.filter((entry) => !driversWithAccounts.has(entry.driver)),
  ].map((entry) => entry.driver);
}

function subscriptionUsageProps(
  accounts: readonly LimitAccount[],
  now: number,
  configuredDrivers: ReadonlySet<string>,
  maxWindowsPerProvider: number,
  resolve: MessageResolver,
  options: SubscriptionUsageSnapshotOptions,
): SubscriptionUsageSnapshot {
  const pools = collectLimitPools(accounts, now);
  const drivers = resolveWidgetDrivers(accounts, configuredDrivers, options.providerOrder);
  const driverSet = new Set(drivers);
  const checked = accounts
    .filter((account) => driverSet.has(String(account.driver)))
    .map((account) => Date.parse(account.limits.checkedAt));
  const antigravityOwnModelsOnly = options.antigravityOwnModelsOnly ?? true;
  return {
    checkedAt: checked.length > 0 && checked.every(Number.isFinite) ? Math.min(...checked) : 0,
    providers: drivers.map((driver) => {
      const pool = pools.find((candidate) => String(candidate.driver) === driver);
      const name = WIDGET_PROVIDER_NAMES[driver] ?? driver;
      const kind = widgetProviderColorKind(driver);
      const colors = { light: providerColors("light")[kind], dark: providerColors("dark")[kind] };
      if (!pool)
        return {
          driver,
          name,
          colors,
          detail: resolve(msg("No limits available")),
          windows: [],
          expiresAt: 0,
          totalWindows: 0,
        };
      const allVisibleWindows = displayLimitWindows(pool, { antigravityOwnModelsOnly });
      const hiddenSet = new Set(options.hiddenWindowKeys ?? []);
      const unhiddenWindows =
        hiddenSet.size > 0
          ? allVisibleWindows.filter((window) => !hiddenSet.has(`${driver}:${window.id}`))
          : allVisibleWindows;
      const visibleWindows = unhiddenWindows.length > 0 ? unhiddenWindows : allVisibleWindows;
      const checkedAt = Math.min(...pool.accounts.map((a) => Date.parse(a.limits.checkedAt)));
      // Preserve displayLimitWindows priority (e.g. primary Gemini before Argon/Carbon) for the
      // primary session/weekly picks, then order the remaining windows by most constrained first.
      const preserveModelPriority = driver === "antigravity" || driver === "cursor";
      const primaryWeekly = visibleWindows.find((window) => window.kind === "weekly");
      const primarySession = visibleWindows.find((window) => window.kind === "session");
      const sortedByRemaining = [...visibleWindows].sort(
        (a, b) => a.remainingPercent - b.remainingPercent,
      );
      const selectedWindows = preserveModelPriority
        ? [...new Set([primaryWeekly, primarySession, ...visibleWindows])]
            .filter((window) => window !== undefined)
            .slice(0, maxWindowsPerProvider)
        : [...new Set([primarySession, primaryWeekly, ...sortedByRemaining])]
            .filter((window) => window !== undefined)
            .slice(0, maxWindowsPerProvider)
            .sort((a, b) => a.remainingPercent - b.remainingPercent);
      const windows = selectedWindows.map((window) => {
        const deadline = Math.min(
          ...window.members.map(
            (member) => Date.parse(member.account.limits.checkedAt) + SNAPSHOT_MAX_AGE,
          ),
          ...window.resets.filter(isUpcoming).map((reset) => reset.at),
        );
        const expiresAt = Number.isFinite(deadline) ? deadline : 0;
        const firstReset = window.resets[0];
        const upcoming = firstReset !== undefined && isUpcoming(firstReset);
        const upcomingReset = upcoming ? firstReset : window.resets.find(isUpcoming);
        const pace = windowPaceTiming(window);
        return {
          expiresAt,
          id: window.id,
          kind: window.kind,
          label: window.label,
          remaining: Math.round(window.remainingPercent),
          reset: firstReset
            ? upcoming
              ? resolve(msg("Next reset {time}", { time: resetTime(firstReset.at) }))
              : resolve(msg("Reset {time}", { time: resetTime(firstReset.at) }))
            : resolve(msg("Reset time unavailable")),
          ...(upcomingReset && {
            shortReset: clockLabel(upcomingReset.at, checkedAt),
            resetsAt: upcomingReset.at,
          }),
          ...(window.pace && { pace: window.pace }),
          ...pace,
          accounts: widgetAccounts(window, resolve),
        };
      });
      const expiresAt = Math.max(0, ...windows.map((window) => window.expiresAt));
      return {
        driver,
        name,
        colors,
        detail:
          pool.accounts.length > 1
            ? resolve(
                msg(
                  "{count, plural, one {{count} account · pooled} other {{count} accounts · pooled}}",
                  {
                    count: pool.accounts.length,
                  },
                ),
              )
            : resolve(msg("Subscription remaining")),
        expiresAt,
        totalWindows: visibleWindows.length,
        windows,
      };
    }),
  };
}

export function buildSubscriptionUsageSnapshot(
  presentations: LimitPresentations,
  url: string,
  maxWindowsPerProvider = 6,
  resolve: MessageResolver = m,
  options: SubscriptionUsageSnapshotOptions = {},
): SubscriptionUsageSnapshot {
  const configuredDrivers = new Set(
    [...presentations.values()].flatMap((presentation) =>
      (presentation.serverConfig?.providers ?? [])
        // Servers report default-enabled drivers even when their CLI is missing.
        .filter(
          (provider) =>
            provider.enabled &&
            provider.installed &&
            provider.usageLimits?.unavailable?.reason !== "unsupported",
        )
        .map((provider) => String(provider.driver)),
    ),
  );
  const effectiveOrder = options.displayPreferences?.cardOrder ?? options.providerOrder;
  const rawAccounts = collectLimitAccounts(presentations);
  const filteredAccounts = rawAccounts.filter((account) => {
    const cardPref = options.displayPreferences?.cards?.[String(account.driver)];
    if (!cardPref) return true;
    if (cardPref.hidden === true) return false;
    return cardPref.accounts?.[account.key]?.hidden !== true;
  });
  const scopedAccounts = (() => {
    const byDriver = new Map<string, LimitAccount[]>();
    for (const account of filteredAccounts) {
      const driverKey = String(account.driver);
      const list = byDriver.get(driverKey);
      if (list) list.push(account);
      else byDriver.set(driverKey, [account]);
    }
    const result: LimitAccount[] = [];
    for (const [driverKey, driverAccounts] of byDriver) {
      const cardPref = options.displayPreferences?.cards?.[driverKey];
      const resolved = resolveUsageCardAccounts(
        driverAccounts.map((account) => ({
          key: nativeUsageAccountPreferenceKey(account),
          legacyKeys: nativeUsageAccountLegacyKeys(account),
          defaultLabel: account.displayName ?? account.email ?? account.key,
          account,
        })),
        cardPref,
      );
      for (const entry of resolved.visible) {
        const accountPref = entry.pref;
        const visibleWindows = resolveVisibleAccountWindows(
          entry.account.account.limits.windows,
          accountPref,
        );
        result.push({
          ...entry.account.account,
          displayName: entry.displayLabel,
          limits: {
            ...entry.account.account.limits,
            windows: visibleWindows,
          },
        });
      }
    }
    return result;
  })();

  const props = subscriptionUsageProps(
    scopedAccounts,
    0,
    configuredDrivers,
    maxWindowsPerProvider,
    resolve,
    {
      ...options,
      providerOrder: effectiveOrder,
    },
  );
  const magpieGroups = collectMergedMagpieQuotaGroups(presentations);
  const magpieProviders: SubscriptionUsageSnapshot["providers"] = magpieGroups
    .filter(
      (group) =>
        options.displayPreferences?.cards?.[magpieUsageLimitCardKey(group.key)]?.hidden !== true,
    )
    .map((group) => {
      const cardKey = magpieUsageLimitCardKey(group.key);
      const cardPref = options.displayPreferences?.cards?.[cardKey];
      const resolvedAccounts = resolveUsageCardAccounts(
        group.accounts.map((account) => ({
          key: account.key,
          defaultLabel: sanitizeUsageAccountLabel(account.accountLabel ?? account.label),
          account,
        })),
        cardPref,
      );
      const primary = resolvedAccounts.visible[0];
      const windows = primary
        ? resolveVisibleAccountWindows(
            sortAccountUsageWindows(primary.account.account.windows),
            cardPref?.accounts?.[primary.key],
          )
            .slice(0, maxWindowsPerProvider)
            .map((window) => {
              const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
              const hasReset = Number.isFinite(resetsAt);
              return {
                id: window.id,
                kind: window.kind,
                label: window.label,
                remaining: remainingPercent(window),
                reset: "",
                ...(hasReset ? { resetsAt, expiresAt: resetsAt } : {}),
              };
            })
        : [];
      return {
        driver: cardKey,
        name: group.label,
        colors: { light: "#52525b", dark: "#a1a1aa" },
        detail: primary?.displayLabel ?? resolve(msg("Subscription remaining")),
        expiresAt: Math.max(0, ...windows.map((window) => window.expiresAt ?? 0)),
        totalWindows: windows.length,
        windows,
      };
    });

  const combinedProviders = orderUsageLimitCards(
    [
      ...props.providers.map((provider) => ({ cardKey: provider.driver, provider })),
      ...magpieProviders.map((provider) => ({ cardKey: provider.driver, provider })),
    ],
    effectiveOrder,
  ).map((entry) => entry.provider);

  return {
    ...props,
    providers: combinedProviders,
    url,
    // The Android widget counts hidden rows across providers, a note row included.
    text: subscriptionUsageText(
      resolve,
      combinedProviders.reduce((sum, provider) => sum + Math.max(1, provider.totalWindows), 0),
    ),
  };
}

export function subscriptionUsageDeadlines(snapshot: SubscriptionUsageSnapshot) {
  return [
    ...new Set(
      snapshot.providers.flatMap((provider) =>
        provider.windows.flatMap((window) =>
          window.resetsAt !== undefined && window.resetsAt > 0 ? [window.resetsAt] : [],
        ),
      ),
    ),
  ].sort((a, b) => a - b);
}

export function subscriptionUsageTimeline(snapshot: SubscriptionUsageSnapshot, now: number) {
  const resets = subscriptionUsageDeadlines(snapshot).filter((at) => at > now);
  const dates = new Set<number>([now, ...resets]);
  // Refresh countdowns and pace markers smoothly while a reset within 24h is ticking down,
  // without ever blanking out known provider balances.
  const hasActiveShortCountdown = resets.some((at) => at - now <= 24 * 60 * 60_000);
  if (hasActiveShortCountdown) {
    const horizon = now + COUNTDOWN_TICK_HORIZON;
    for (let at = now + COUNTDOWN_TICK_INTERVAL; at <= horizon; at += COUNTDOWN_TICK_INTERVAL) {
      dates.add(at);
    }
  }
  return [...dates]
    .sort((a, b) => a - b)
    .slice(0, MAX_TIMELINE_ENTRIES)
    .map((date) => ({
      date: new Date(date),
      props: snapshot,
    }));
}
