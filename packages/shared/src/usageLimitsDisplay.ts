import type {
  ServerProviderUsageWindow,
  UsageLimitSourceBalance,
  UsageLimitsAccountDisplayPreference,
  UsageLimitsCardDisplayPreference,
  UsageLimitsDisplayPreferences,
  UsageLimitsDisplayPreferencesPatch,
} from "@t3tools/contracts";

import { isAntigravityThirdPartyWindow, type LimitPresentations } from "./usageLimits.ts";

const UNPRINTABLE_OR_BROKEN_GLYPHS = /[\u0000-\u001F\u007F\u4DC0-\u4DFF\uE000-\uF8FF\uFFFD]/g;

/** Strips private-use, control, and Yijing hexagram glyphs (which render as tofu boxes on iOS). */
export function sanitizeUsageAccountLabel(raw: string): string {
  const cleaned = raw.replace(UNPRINTABLE_OR_BROKEN_GLYPHS, "").replace(/\s+/g, " ").trim();
  return cleaned || raw.trim();
}

export function nativeUsageLimitCardKey(driver: string): string {
  return driver;
}

export function magpieUsageLimitCardKey(groupKey: string): string {
  return `magpie:${groupKey}`;
}

export function balanceUsageLimitCardKey(balanceKey: string): string {
  return `balance:${balanceKey}`;
}

export function orderUsageLimitCards<T extends { readonly cardKey: string }>(
  cards: readonly T[],
  preferredOrder: readonly string[] | undefined,
): readonly T[] {
  if (!preferredOrder || preferredOrder.length === 0) return cards;
  const rank = new Map(preferredOrder.map((key, index) => [key, index]));
  // Hermes lacks Array.prototype.toSorted; copy via map before sorting.
  return cards
    .map((card, index) => ({
      card,
      rank: rank.get(card.cardKey) ?? preferredOrder.length + index,
    }))
    .sort((left, right) => left.rank - right.rank)
    .map((entry) => entry.card);
}

export function moveUsageLimitCard<T extends { readonly cardKey: string }>(
  cards: readonly T[],
  preferredOrder: readonly string[] | undefined,
  index: number,
  delta: -1 | 1,
): readonly string[] | null {
  const targetIndex = index + delta;
  if (index < 0 || index >= cards.length || targetIndex < 0 || targetIndex >= cards.length) {
    return null;
  }
  const nextKeys = cards.map((card) => card.cardKey);
  const current = nextKeys[index]!;
  nextKeys[index] = nextKeys[targetIndex]!;
  nextKeys[targetIndex] = current;
  const seen = new Set(nextKeys);
  for (const key of preferredOrder ?? []) {
    if (!seen.has(key)) nextKeys.push(key);
  }
  return nextKeys;
}

export interface ResolvedUsageCardAccount<T> {
  readonly account: T;
  readonly key: string;
  readonly sanitizedDefaultLabel: string;
  readonly alias: string;
  readonly displayLabel: string;
  readonly visible: boolean;
  readonly hiddenByCap: boolean;
}

export function resolveUsageCardAccounts<
  T extends { readonly key: string; readonly defaultLabel: string },
>(
  accounts: readonly T[],
  cardPref: UsageLimitsCardDisplayPreference | undefined,
): {
  readonly ordered: readonly ResolvedUsageCardAccount<T>[];
  readonly visible: readonly ResolvedUsageCardAccount<T>[];
} {
  const orderList = cardPref?.accountOrder;
  const orderedRaw =
    orderList && orderList.length > 0
      ? accounts
          .map((account, index) => ({
            account,
            rank: orderList.indexOf(account.key),
            index,
          }))
          .sort(
            (left, right) =>
              (left.rank >= 0 ? left.rank : orderList.length + left.index) -
              (right.rank >= 0 ? right.rank : orderList.length + right.index),
          )
          .map((entry) => entry.account)
      : accounts;

  const maxVisible =
    typeof cardPref?.maxVisibleAccounts === "number" && cardPref.maxVisibleAccounts > 0
      ? cardPref.maxVisibleAccounts
      : null;

  let visibleCount = 0;
  const ordered: ResolvedUsageCardAccount<T>[] = orderedRaw.map((account) => {
    const pref = cardPref?.accounts?.[account.key];
    const sanitizedDefaultLabel = sanitizeUsageAccountLabel(account.defaultLabel);
    const alias = pref?.alias?.trim() ?? "";
    const displayLabel = alias || sanitizedDefaultLabel;
    const enabled = pref?.hidden !== true;
    const hiddenByCap = enabled && maxVisible !== null && visibleCount >= maxVisible;
    if (enabled && !hiddenByCap) {
      visibleCount += 1;
    }
    return {
      account,
      key: account.key,
      sanitizedDefaultLabel,
      alias,
      displayLabel,
      visible: enabled,
      hiddenByCap,
    };
  });

  return {
    ordered,
    visible: ordered.filter((entry) => entry.visible && !entry.hiddenByCap),
  };
}

export function moveUsageCardAccount<T extends { readonly key: string }>(
  accounts: readonly T[],
  cardPref: UsageLimitsCardDisplayPreference | undefined,
  index: number,
  delta: -1 | 1,
): readonly string[] | null {
  const targetIndex = index + delta;
  if (index < 0 || index >= accounts.length || targetIndex < 0 || targetIndex >= accounts.length) {
    return null;
  }
  const nextKeys = accounts.map((account) => account.key);
  const current = nextKeys[index]!;
  nextKeys[index] = nextKeys[targetIndex]!;
  nextKeys[targetIndex] = current;
  const seen = new Set(nextKeys);
  for (const key of cardPref?.accountOrder ?? []) {
    if (!seen.has(key)) nextKeys.push(key);
  }
  return nextKeys;
}

const WINDOW_KIND_RANK: Record<ServerProviderUsageWindow["kind"], number> = {
  session: 0,
  weekly: 1,
  monthly: 2,
  other: 3,
};

const CURSOR_WINDOW_RANK: Record<string, number> = {
  autoPercentUsed: 0,
  apiPercentUsed: 1,
  totalPercentUsed: 2,
  onDemandPercentUsed: 3,
};

function inferredWindowKindRank(
  window: Pick<ServerProviderUsageWindow, "id" | "kind" | "label" | "windowDurationMins">,
): number {
  if (window.kind !== "other") return WINDOW_KIND_RANK[window.kind];
  const text = `${window.id} ${window.label}`.toLowerCase();
  if (/\b5\s*h|\bsession\b|5hour|five.?hour/.test(text)) return 0;
  if (/\bweek|\b7\s*d|seven.?day/.test(text)) return 1;
  if (/\bmonth|\b30\s*d/.test(text)) return 2;
  if (typeof window.windowDurationMins === "number" && window.windowDurationMins > 0) {
    if (window.windowDurationMins <= 12 * 60) return 0;
    if (window.windowDurationMins <= 10 * 24 * 60) return 1;
    if (window.windowDurationMins <= 35 * 24 * 60) return 2;
  }
  return 3;
}

/**
 * Sorts windows within one account strictly shortest-period first (`5h / session` -> `weekly` -> `monthly` -> `other`),
 * while preserving provider-specific priorities (Antigravity Gemini first, Cursor plan buckets) and hiding duplicate Cursor totals.
 */
export function sortAccountUsageWindows<
  T extends Pick<ServerProviderUsageWindow, "id" | "kind" | "label" | "usedPercent"> & {
    readonly windowDurationMins?: number | undefined;
    readonly resetsAt?: string | undefined;
  },
>(
  windows: readonly T[],
  driver?: string,
  options?: { readonly antigravityOwnModelsOnly?: boolean },
): readonly T[] {
  let list = [...windows];
  if (driver === "antigravity" && options?.antigravityOwnModelsOnly) {
    const own = list.filter((window) => !isAntigravityThirdPartyWindow(window));
    if (own.length > 0) list = own;
  }
  if (driver === "cursor") {
    const hasAuto = list.some((window) => window.id === "autoPercentUsed");
    const hasApi = list.some((window) => window.id === "apiPercentUsed");
    const total = list.find((window) => window.id === "totalPercentUsed");
    const auto = list.find((window) => window.id === "autoPercentUsed");
    const duplicateTotal =
      list.length === 2 &&
      total !== undefined &&
      auto !== undefined &&
      total.usedPercent === auto.usedPercent &&
      total.resetsAt === auto.resetsAt;
    if ((hasAuto && hasApi) || duplicateTotal) {
      list = list.filter((window) => window.id !== "totalPercentUsed");
    }
  }
  return list
    .map((window, index) => ({ window, index }))
    .sort((left, right) => {
      if (driver === "antigravity") {
        const geminiOrder =
          Number(!left.window.id.startsWith("gemini-")) -
          Number(!right.window.id.startsWith("gemini-"));
        if (geminiOrder !== 0) return geminiOrder;
        const baseLeft = left.window.id.replace(/-(5h|weekly|quota)$/, "");
        const baseRight = right.window.id.replace(/-(5h|weekly|quota)$/, "");
        const baseOrder = baseLeft.localeCompare(baseRight);
        if (baseOrder !== 0) return baseOrder;
      }
      if (driver === "cursor") {
        const rankLeft = CURSOR_WINDOW_RANK[left.window.id] ?? 99;
        const rankRight = CURSOR_WINDOW_RANK[right.window.id] ?? 99;
        if (rankLeft !== rankRight) return rankLeft - rankRight;
      }
      const kindOrder = inferredWindowKindRank(left.window) - inferredWindowKindRank(right.window);
      if (kindOrder !== 0) return kindOrder;
      const durLeft = left.window.windowDurationMins ?? Number.POSITIVE_INFINITY;
      const durRight = right.window.windowDurationMins ?? Number.POSITIVE_INFINITY;
      if (durLeft !== durRight) return durLeft - durRight;
      return left.index - right.index;
    })
    .map((entry) => entry.window);
}

export function resolveVisibleAccountWindows<
  T extends Pick<ServerProviderUsageWindow, "id" | "kind" | "label" | "usedPercent">,
>(
  windows: readonly T[],
  accountPref: UsageLimitsAccountDisplayPreference | undefined,
  legacyHiddenWindowKeys?: ReadonlySet<string>,
  driver?: string,
): readonly T[] {
  const hiddenMetrics = new Set(accountPref?.hiddenMetrics ?? []);
  return windows.filter((window) => {
    if (hiddenMetrics.has(window.id) || hiddenMetrics.has(window.kind)) return false;
    if (
      driver &&
      legacyHiddenWindowKeys &&
      (legacyHiddenWindowKeys.has(`${driver}:${window.id}`) ||
        (driver === "codex" && legacyHiddenWindowKeys.has(`${driver}:${window.kind}`)))
    ) {
      return false;
    }
    return true;
  });
}

export interface BalanceSplitSegment {
  readonly label: string;
  readonly text: string;
  readonly value: number;
  readonly ratio: number;
  readonly isGranted: boolean;
}

const GRANTED_BALANCE_LABEL_PATTERN = /\b(?:grant(?:ed)?|bonus|free|promo|gift|trial)\b|赠|送|礼/i;

/**
 * Extracts positive numeric amounts from a balance split to drive a proportional bar.
 * Places paid/topped-up balances on the left and granted/bonus balances on the right,
 * since granted credit is consumed first (draining right-to-left like quota bars).
 */
export function parseBalanceSplitSegments(
  split: UsageLimitSourceBalance["split"],
): readonly BalanceSplitSegment[] {
  if (!split || split.length < 2) return [];
  const parsed = split.map((part, index) => {
    const match = part.text.replace(/,/g, "").match(/-?\d+(?:\.\d+)?/);
    const value = match ? Number(match[0]) : Number.NaN;
    return {
      label: part.label,
      text: part.text,
      value,
      isGranted: GRANTED_BALANCE_LABEL_PATTERN.test(part.label),
      index,
    };
  });
  if (parsed.some((part) => !Number.isFinite(part.value) || part.value < 0)) return [];
  const total = parsed.reduce((sum, part) => sum + part.value, 0);
  if (total <= 0) return [];
  return parsed
    .sort(
      (left, right) => Number(left.isGranted) - Number(right.isGranted) || left.index - right.index,
    )
    .map(({ label, text, value, isGranted }) => ({
      label,
      text,
      value,
      ratio: value / total,
      isGranted,
    }));
}

export function hasUsageLimitsDisplayPreferences(
  prefs: UsageLimitsDisplayPreferences | undefined,
): boolean {
  if (!prefs) return false;
  if (prefs.cardOrder && prefs.cardOrder.length > 0) return true;
  if (prefs.cards && Object.keys(prefs.cards).length > 0) return true;
  return false;
}

/** Reads synced `usageLimitsDisplay` from connected environments, preferring the first non-empty config. */
export function resolveSyncedUsageLimitsDisplay(
  presentations: LimitPresentations,
  localFallback?: UsageLimitsDisplayPreferences,
): UsageLimitsDisplayPreferences {
  for (const presentation of presentations.values()) {
    const synced = presentation.serverConfig?.settings?.usageLimitsDisplay;
    if (hasUsageLimitsDisplayPreferences(synced)) {
      return synced!;
    }
  }
  return localFallback ?? {};
}

export function mergeUsageLimitsDisplayPreferences(
  current: UsageLimitsDisplayPreferences | undefined,
  patch: UsageLimitsDisplayPreferencesPatch,
): UsageLimitsDisplayPreferences {
  const base = current ?? {};
  let nextCards = base.cards ? { ...base.cards } : undefined;
  if (patch.cards !== undefined) {
    nextCards = { ...nextCards };
    for (const [cardKey, cardPatch] of Object.entries(patch.cards)) {
      if (cardPatch === null) {
        delete nextCards[cardKey];
      } else {
        nextCards[cardKey] = cardPatch;
      }
    }
  }
  return {
    ...(patch.cardOrder !== undefined
      ? { cardOrder: patch.cardOrder }
      : base.cardOrder !== undefined
        ? { cardOrder: base.cardOrder }
        : {}),
    ...(nextCards !== undefined && Object.keys(nextCards).length > 0 ? { cards: nextCards } : {}),
  };
}

export function cleanCardDisplayPreference(
  pref: UsageLimitsCardDisplayPreference,
): UsageLimitsCardDisplayPreference | null {
  const cleanedAccounts: Record<string, UsageLimitsAccountDisplayPreference> = {};
  for (const [accountKey, accountPref] of Object.entries(pref.accounts ?? {})) {
    const alias = accountPref.alias?.trim();
    const hiddenMetrics = accountPref.hiddenMetrics?.filter((metric) => metric.trim().length > 0);
    const nextAccount: {
      hidden?: boolean;
      alias?: string;
      hiddenMetrics?: readonly string[];
    } = {};
    if (accountPref.hidden === true) nextAccount.hidden = true;
    if (alias) nextAccount.alias = alias;
    if (hiddenMetrics && hiddenMetrics.length > 0) nextAccount.hiddenMetrics = hiddenMetrics;
    if (Object.keys(nextAccount).length > 0) {
      cleanedAccounts[accountKey] = nextAccount;
    }
  }
  const nextCard: {
    hidden?: boolean;
    maxVisibleAccounts?: number | null;
    accountOrder?: readonly string[];
    accounts?: Record<string, UsageLimitsAccountDisplayPreference>;
  } = {};
  if (pref.hidden === true) nextCard.hidden = true;
  if (typeof pref.maxVisibleAccounts === "number" && pref.maxVisibleAccounts >= 1) {
    nextCard.maxVisibleAccounts = pref.maxVisibleAccounts;
  }
  if (pref.accountOrder && pref.accountOrder.length > 0) {
    nextCard.accountOrder = pref.accountOrder;
  }
  if (Object.keys(cleanedAccounts).length > 0) {
    nextCard.accounts = cleanedAccounts;
  }
  return Object.keys(nextCard).length > 0 ? nextCard : null;
}
