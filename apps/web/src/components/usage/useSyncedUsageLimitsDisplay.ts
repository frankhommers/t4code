import { useAtomValue } from "@effect/atom-react";
import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  type UsageLimitsDisplayPreferences,
  type UsageLimitsDisplayPreferencesPatch,
  sessionGrantsScope,
} from "@t3tools/contracts";
import {
  buildUsageLimitsDisplaySyncPatch,
  mergeUsageLimitsDisplayPreferences,
  resolveSyncedUsageLimitsDisplay,
} from "@t3tools/shared/usageLimitsDisplay";
import type { LimitPresentations } from "@t3tools/shared/usageLimits";
import { AsyncResult, Atom } from "effect/reactivity";
import { useRef } from "react";

import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  readUsagePagePreferences,
  saveUsagePagePreferences,
  useUsagePagePreferences,
} from "./usagePagePreferences";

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
  const localPreferences = useUsagePagePreferences();
  const writableEnvironmentIds = useAtomValue(writableEnvironmentIdsAtom);
  const updateServerSettings = useAtomCommand(
    serverEnvironment.updateSettings,
    "usage limits display preferences",
  );

  const synced = resolveSyncedUsageLimitsDisplay(
    presentations,
    localPreferences.usageLimitsDisplay,
  );
  // Fall back to legacy local limitsProviderOrder if cardOrder has not been synced yet.
  const displayPreferences: UsageLimitsDisplayPreferences =
    synced.cardOrder !== undefined || !localPreferences.limitsProviderOrder?.length
      ? synced
      : { ...synced, cardOrder: localPreferences.limitsProviderOrder };

  const pendingRef = useRef<UsageLimitsDisplayPreferences | null>(null);

  const patchDisplayPreferences = (patch: UsageLimitsDisplayPreferencesPatch) => {
    const currentLocal = readUsagePagePreferences();
    const pending = pendingRef.current;
    const base =
      pending && (pending.updatedAt ?? 0) > (displayPreferences.updatedAt ?? 0)
        ? pending
        : displayPreferences;
    const merged = mergeUsageLimitsDisplayPreferences(base, patch, Date.now());
    pendingRef.current = merged;
    const syncPatch = buildUsageLimitsDisplaySyncPatch(merged, patch);
    saveUsagePagePreferences({
      ...currentLocal,
      ...(patch.cardOrder !== undefined ? { limitsProviderOrder: [...patch.cardOrder] } : {}),
      usageLimitsDisplay: merged,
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
