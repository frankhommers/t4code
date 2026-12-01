import { UsageLimitsDisplayPreferences, UsageProviderKind } from "@t3tools/contracts";
import { USAGE_WINDOW_IDS, type UsageWindowId } from "@t3tools/shared/usageFormat";
import * as Schema from "effect/Schema";
import { useSyncExternalStore } from "react";

import { getLocalStorageItem, setLocalStorageItem } from "../../hooks/useLocalStorage";

const STORAGE_KEY = "t3code:usage-page-preferences:v1";
const PREFERENCES_CHANGE_EVENT = "t4code:usage-page-preferences-change";
const UsageMetricSchema = Schema.Literals(["cost", "tokens", "limits"]);
const HiddenProvidersSchema = Schema.optional(Schema.Array(UsageProviderKind));
const LimitsProviderOrderSchema = Schema.optional(Schema.Array(Schema.String));
const LimitsViewModeSchema = Schema.optional(Schema.Literals(["standard", "compact"]));
const HiddenLimitWindowsSchema = Schema.optional(Schema.Array(Schema.String));
const DismissedLimitNoticesSchema = Schema.optional(Schema.Array(Schema.String));
const UsageLimitsDisplaySchema = Schema.optional(UsageLimitsDisplayPreferences);

const UsagePagePreferencesSchema = Schema.Struct({
  metric: UsageMetricSchema,
  window: Schema.Literals(USAGE_WINDOW_IDS),
  hiddenProviders: HiddenProvidersSchema,
  limitsProviderOrder: LimitsProviderOrderSchema,
  limitsViewMode: LimitsViewModeSchema,
  hiddenLimitWindows: HiddenLimitWindowsSchema,
  dismissedLimitNotices: DismissedLimitNoticesSchema,
  usageLimitsDisplay: UsageLimitsDisplaySchema,
});
export type UsagePagePreferences = typeof UsagePagePreferencesSchema.Type;
export type UsageLimitsViewMode = "standard" | "compact";

const LegacyUsagePagePreferencesSchema = Schema.Struct({
  metric: UsageMetricSchema,
  windowDays: Schema.Literals([1, 7, 30, 90]),
  hiddenProviders: HiddenProvidersSchema,
  limitsProviderOrder: LimitsProviderOrderSchema,
  limitsViewMode: LimitsViewModeSchema,
  hiddenLimitWindows: HiddenLimitWindowsSchema,
  dismissedLimitNotices: DismissedLimitNoticesSchema,
  usageLimitsDisplay: UsageLimitsDisplaySchema,
});

const StoredUsagePagePreferencesSchema = Schema.Union([
  UsagePagePreferencesSchema,
  LegacyUsagePagePreferencesSchema,
]);

const LEGACY_WINDOW_BY_DAYS: Record<1 | 7 | 30 | 90, UsageWindowId> = {
  1: "24h",
  7: "7d",
  30: "30d",
  90: "90d",
};

const DEFAULT_PREFERENCES: UsagePagePreferences = { metric: "limits", window: "30d" };

export function readUsagePagePreferences(): UsagePagePreferences {
  try {
    const stored = getLocalStorageItem(STORAGE_KEY, StoredUsagePagePreferencesSchema);
    if (stored === null) return DEFAULT_PREFERENCES;
    if ("window" in stored) return stored;
    return {
      metric: stored.metric,
      window: LEGACY_WINDOW_BY_DAYS[stored.windowDays],
      ...(stored.hiddenProviders === undefined ? {} : { hiddenProviders: stored.hiddenProviders }),
      ...(stored.limitsProviderOrder === undefined
        ? {}
        : { limitsProviderOrder: stored.limitsProviderOrder }),
      ...(stored.limitsViewMode === undefined ? {} : { limitsViewMode: stored.limitsViewMode }),
      ...(stored.hiddenLimitWindows === undefined
        ? {}
        : { hiddenLimitWindows: stored.hiddenLimitWindows }),
      ...(stored.dismissedLimitNotices === undefined
        ? {}
        : { dismissedLimitNotices: stored.dismissedLimitNotices }),
      ...(stored.usageLimitsDisplay === undefined
        ? {}
        : { usageLimitsDisplay: stored.usageLimitsDisplay }),
    };
  } catch (error) {
    console.error("Could not read Usage page preferences.", error);
    return DEFAULT_PREFERENCES;
  }
}

let cachedPreferencesRaw: string | null | undefined;
let cachedPreferencesValue: UsagePagePreferences = DEFAULT_PREFERENCES;

function readCachedUsagePagePreferences(): UsagePagePreferences {
  let raw: string | null = null;
  try {
    raw = typeof window === "undefined" ? null : window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return DEFAULT_PREFERENCES;
  }
  if (raw === cachedPreferencesRaw) {
    return cachedPreferencesValue;
  }
  cachedPreferencesRaw = raw;
  cachedPreferencesValue = readUsagePagePreferences();
  return cachedPreferencesValue;
}

function subscribeUsagePagePreferences(listener: () => void): () => void {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return () => {};
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === STORAGE_KEY) {
      cachedPreferencesRaw = undefined;
      listener();
    }
  };
  const onLocalChange = () => {
    cachedPreferencesRaw = undefined;
    listener();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(PREFERENCES_CHANGE_EVENT, onLocalChange);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(PREFERENCES_CHANGE_EVENT, onLocalChange);
  };
}

export function useUsagePagePreferences(): UsagePagePreferences {
  return useSyncExternalStore(
    subscribeUsagePagePreferences,
    readCachedUsagePagePreferences,
    () => DEFAULT_PREFERENCES,
  );
}

export function saveUsagePagePreferences(preferences: UsagePagePreferences): void {
  try {
    setLocalStorageItem(STORAGE_KEY, preferences, UsagePagePreferencesSchema);
    cachedPreferencesRaw = undefined;
    if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
      window.dispatchEvent(new Event(PREFERENCES_CHANGE_EVENT));
    }
  } catch (error) {
    console.error("Could not save Usage page preferences.", error);
  }
}
