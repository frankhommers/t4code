import { useAtomValue } from "@effect/atom-react";
import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  type UsageLimitsDisplayPreferences,
  type UsageLimitsDisplayPreferencesPatch,
  sessionGrantsScope,
} from "@t3tools/contracts";
import type { LimitPresentations } from "@t3tools/shared/usageLimits";
import {
  buildUsageLimitsDisplaySyncPatch,
  mergeUsageLimitsDisplayPreferences,
  resolveSyncedUsageLimitsDisplay,
} from "@t3tools/shared/usageLimitsDisplay";
import { AsyncResult, Atom } from "effect/reactivity";
import { useRef } from "react";

import { environmentPresentations } from "../../state/presentation";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";

const writableEnvironmentIdsAtom = Atom.make((get): readonly EnvironmentId[] =>
  [...get(environmentPresentations.presentationsAtom)].flatMap(([environmentId, environment]) => {
    if (environment.connection.phase !== "connected") return [];
    const session = get(environmentSession.sessionStateAtom(environmentId));
    const sessionData = AsyncResult.getOrElse(session, () => null);
    if (sessionData === null || !sessionGrantsScope(sessionData, AuthSettingsWriteScope)) {
      return [];
    }
    return [environmentId];
  }),
);

export function useSyncedUsageLimitsDisplay(presentations: LimitPresentations): {
  readonly displayPreferences: UsageLimitsDisplayPreferences;
  readonly patchDisplayPreferences: (patch: UsageLimitsDisplayPreferencesPatch) => void;
} {
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const localPrefs = AsyncResult.isSuccess(preferencesResult) ? preferencesResult.value : {};
  const writableEnvironmentIds = useAtomValue(writableEnvironmentIdsAtom);
  const saveLocal = useAtomCommand(saveMobilePreferences, "usage limits display preferences");
  const updateServerSettings = useAtomCommand(
    serverEnvironment.updateSettings,
    "usage limits display preferences",
  );

  const synced = resolveSyncedUsageLimitsDisplay(presentations, localPrefs.usageLimitsDisplay);
  const displayPreferences: UsageLimitsDisplayPreferences =
    synced.cardOrder !== undefined || !localPrefs.usageLimitsProviderOrder?.length
      ? synced
      : { ...synced, cardOrder: localPrefs.usageLimitsProviderOrder };

  const pendingRef = useRef<UsageLimitsDisplayPreferences | null>(null);

  const patchDisplayPreferences = (patch: UsageLimitsDisplayPreferencesPatch) => {
    const pending = pendingRef.current;
    const base =
      pending && (pending.updatedAt ?? 0) > (displayPreferences.updatedAt ?? 0)
        ? pending
        : displayPreferences;
    const merged = mergeUsageLimitsDisplayPreferences(base, patch, Date.now());
    pendingRef.current = merged;
    const syncPatch = buildUsageLimitsDisplaySyncPatch(merged, patch);
    void saveLocal({
      usageLimitsDisplay: merged,
      ...(patch.cardOrder !== undefined ? { usageLimitsProviderOrder: [...patch.cardOrder] } : {}),
    });
    for (const environmentId of writableEnvironmentIds) {
      void updateServerSettings({
        environmentId,
        input: { patch: { usageLimitsDisplay: syncPatch } },
      });
    }
  };

  return { displayPreferences, patchDisplayPreferences };
}
