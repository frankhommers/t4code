import { selectComposerModelMentions } from "@t3tools/client-runtime/composer-model-mentions";
import type { ProviderInstanceId } from "@t3tools/contracts";
import type { MentionModelMode } from "@t3tools/contracts/settings";

import { providerModelKey } from "../../modelOrdering";
import { isProviderInstancePickerReady, type ProviderInstanceEntry } from "../../providerInstances";
import type { ComposerCommandItem } from "./ComposerCommandMenu";
import { getDisplayModelName, type ModelEsque } from "./providerIconUtils";

type ComposerModelItem = Extract<ComposerCommandItem, { type: "model" }>;

export function matchComposerModelItems(input: {
  readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
  readonly query: string;
  readonly mode?: MentionModelMode;
  readonly favoriteOrderKeys?: ReadonlyArray<string>;
}): ComposerModelItem[] {
  const favoriteRank = new Map<string, number>();
  for (const [index, key] of (input.favoriteOrderKeys ?? []).entries()) {
    if (!favoriteRank.has(key)) favoriteRank.set(key, index);
  }
  const candidates: Array<{
    entry: ProviderInstanceEntry;
    option: ModelEsque;
    key: string;
    isFavorite: boolean;
  }> = [];
  for (const entry of input.instanceEntries) {
    if (!isProviderInstancePickerReady(entry)) continue;
    for (const option of input.modelOptionsByInstance.get(entry.instanceId) ?? []) {
      const key = providerModelKey(entry.instanceId, option.slug);
      const isFavorite = favoriteRank.has(key);
      // The picker hides legacy models by default; skip them unless favorited.
      if ((option.isLegacy && !isFavorite) || option.isUnavailable) continue;
      candidates.push({ entry, option, key, isFavorite });
    }
  }

  return selectComposerModelMentions(
    candidates,
    input.query,
    ({ entry, option }) => ({
      name: option.name,
      ...(option.shortName ? { shortName: option.shortName } : {}),
      ...(option.subProvider ? { subProvider: option.subProvider } : {}),
      driverKind: entry.driverKind,
      providerDisplayName: entry.displayName,
    }),
    {
      ...(input.mode === undefined ? {} : { mode: input.mode }),
      isFavorite: (candidate) => candidate.isFavorite,
      favoriteOrder: (candidate) => favoriteRank.get(candidate.key) ?? Number.MAX_SAFE_INTEGER,
    },
  ).map(({ entry, option, isFavorite }) => ({
    id: `model:${entry.instanceId}:${option.slug}`,
    type: "model",
    instanceId: entry.instanceId,
    model: option.slug,
    driverKind: entry.driverKind,
    providerDisplayName: entry.displayName,
    acpRegistryAgentId: entry.acpRegistryAgentId,
    acpRegistryIconUrl: entry.acpRegistryIconUrl,
    label: getDisplayModelName(option),
    description: option.subProvider ?? entry.displayName,
    isFavorite,
  }));
}
