import { useAtomValue } from "@effect/atom-react";
import { AsyncResult, Atom } from "effect/reactivity";
import { useLocale, useMessages } from "gt-react-native";
import * as Linking from "expo-linking";
import { resolveSyncedUsageLimitsDisplay } from "@t3tools/shared/usageLimitsDisplay";
import { useEffect, useEffectEvent } from "react";
import { Platform } from "react-native";
import { useAppearancePreferences } from "../features/settings/appearance/AppearancePreferencesProvider";
import { environmentCatalog } from "../connection/catalog";
import { mobilePreferencesAtom } from "../state/preferences";
import { environmentPresentations } from "../state/presentation";
import { republishAgentActivityWidget } from "./publishAgentActivityWidget";
import { publishSubscriptionUsage } from "./publishSubscriptionUsage";
import { buildSubscriptionUsageSnapshot } from "./subscriptionUsageSnapshot";
import { createWidgetTheme } from "./widgetTheme";
import type { MessageResolver } from "../i18n/messages";

// Isolate quota changes from the much busier thread/config presentation stream.
// One atom per UI language, so a language switch republishes the widget's copy.
const snapshotAtoms = new Map<string, ReturnType<typeof makeSnapshotAtom>>();

function makeSnapshotAtom(resolve: MessageResolver) {
  return Atom.make((get) => {
    const preferencesResult = get(mobilePreferencesAtom);
    const preferences = AsyncResult.isSuccess(preferencesResult) ? preferencesResult.value : {};
    const presentations = get(environmentPresentations.presentationsWithProvidersAtom);
    const displayPreferences = resolveSyncedUsageLimitsDisplay(
      presentations,
      preferences.usageLimitsDisplay,
    );
    return buildSubscriptionUsageSnapshot(
      presentations,
      Linking.createURL("settings/usage", { queryParams: { tab: "limits" } }),
      Platform.OS === "android" ? Infinity : 6,
      resolve,
      {
        providerOrder: displayPreferences.cardOrder ?? preferences.usageLimitsProviderOrder,
        // Home screen widgets always show Antigravity's own Gemini quota (never 3P GPT/Claude buckets).
        antigravityOwnModelsOnly: true,
        hiddenWindowKeys: preferences.hiddenUsageLimitWindows,
        displayPreferences,
      },
    );
  }).pipe(Atom.withEquality((a, b) => JSON.stringify(a) === JSON.stringify(b)));
}

function snapshotAtom(locale: string, resolve: MessageResolver) {
  let atom = snapshotAtoms.get(locale);
  if (atom === undefined) {
    atom = makeSnapshotAtom(resolve);
    snapshotAtoms.set(locale, atom);
  }
  return atom;
}

export function SubscriptionUsageCoordinator() {
  const {
    themeMode,
    themeAppearance,
    themeVariablesByAppearance,
    isReady: appearanceReady,
  } = useAppearancePreferences();
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const resolve = useMessages();
  const locale = useLocale();
  const snapshot = useAtomValue(snapshotAtom(locale, resolve));
  const androidAppearance = Platform.OS === "android" ? themeAppearance : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes subscription usage and theme to the native home screen widget
  useEffect(() => {
    if (!catalog.isReady || !appearanceReady) return;
    void Promise.resolve()
      .then(() =>
        publishSubscriptionUsage({
          ...snapshot,
          theme: createWidgetTheme(themeMode, themeVariablesByAppearance),
        }),
      )
      .catch((error: unknown) => {
        console.warn("Could not update subscription usage widget", error);
      });
  }, [
    catalog.isReady,
    appearanceReady,
    snapshot,
    themeMode,
    themeVariablesByAppearance,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Android stores resolved colors; System appearance changes must republish them.
    androidAppearance,
  ]);
  const republishActivity = useEffectEvent(() => {
    republishAgentActivityWidget(resolve).catch((error: unknown) => {
      console.warn("Could not update agent activity widget", error);
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- republishes the agent activity widget's copy in the new UI language
  useEffect(
    () => republishActivity(),
    [
      // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the widget's copy follows the UI language.
      locale,
    ],
  );
  return null;
}
