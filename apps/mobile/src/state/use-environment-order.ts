import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { reorderEnvironmentOrder } from "./environmentOrder";
import { mobilePreferencesAtom, saveMobilePreferences } from "./preferences";
import { useAtomCommand } from "./use-atom-command";

const EMPTY_ENVIRONMENT_ORDER: readonly string[] = [];

export const environmentOrderAtom = Atom.make((get): readonly string[] => {
  const result = get(mobilePreferencesAtom);
  if (!AsyncResult.isSuccess(result)) return EMPTY_ENVIRONMENT_ORDER;
  return result.value.environmentOrder ?? EMPTY_ENVIRONMENT_ORDER;
}).pipe(Atom.keepAlive, Atom.withLabel("mobile:environment-order"));

export function useEnvironmentOrder() {
  const environmentOrder = useAtomValue(environmentOrderAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences, "save environment order");

  const reorderEnvironments = (
    visibleIds: ReadonlyArray<EnvironmentId>,
    fromIndex: number,
    toIndex: number,
  ) => {
    const nextOrder = reorderEnvironmentOrder(environmentOrder, visibleIds, fromIndex, toIndex);
    void savePreferences({ environmentOrder: nextOrder });
  };

  return { environmentOrder, reorderEnvironments } as const;
}
