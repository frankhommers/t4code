import type { EnvironmentId } from "@t3tools/contracts";

/**
 * Sorts environment items according to the user's saved `environmentOrder`.
 * Unlisted environments retain their original relative order after saved ones.
 */
export function orderEnvironmentsByPreference<T extends { readonly environmentId: EnvironmentId }>(
  items: ReadonlyArray<T>,
  order: readonly string[] | undefined,
): ReadonlyArray<T> {
  if (!order || order.length === 0 || items.length <= 1) return items;
  const rank = new Map<string, number>();
  for (let i = 0; i < order.length; i += 1) {
    const id = order[i];
    if (id !== undefined && !rank.has(id)) rank.set(id, i);
  }
  if (rank.size === 0) return items;

  let changed = false;
  const indexed = items.map((item, index) => ({
    item,
    index,
    rank: rank.get(String(item.environmentId)),
  }));
  indexed.sort((left, right) => {
    if (left.rank !== undefined && right.rank !== undefined) return left.rank - right.rank;
    if (left.rank !== undefined) return -1;
    if (right.rank !== undefined) return 1;
    return left.index - right.index;
  });
  for (let i = 0; i < indexed.length; i += 1) {
    if (indexed[i]!.index !== i) {
      changed = true;
      break;
    }
  }
  return changed ? indexed.map((entry) => entry.item) : items;
}

/**
 * Sorts environment items by the user's saved `environmentOrder` first,
 * falling back to alphabetical `label` order for unlisted environments.
 */
export function sortEnvironmentsWithPreferenceFallback<
  T extends { readonly environmentId: EnvironmentId; readonly label: string },
>(
  items: ReadonlyArray<T>,
  order: readonly string[] | undefined,
  options?: { readonly caseInsensitive?: boolean },
): ReadonlyArray<T> {
  const rank = new Map<string, number>();
  if (order) {
    for (let i = 0; i < order.length; i += 1) {
      const id = order[i];
      if (id !== undefined && !rank.has(id)) rank.set(id, i);
    }
  }
  const caseInsensitive = options?.caseInsensitive === true;
  return [...items].sort((left, right) => {
    const leftRank = rank.get(String(left.environmentId));
    const rightRank = rank.get(String(right.environmentId));
    if (leftRank !== undefined && rightRank !== undefined) return leftRank - rightRank;
    if (leftRank !== undefined) return -1;
    if (rightRank !== undefined) return 1;
    const leftLabel = caseInsensitive ? left.label.toLocaleLowerCase() : left.label;
    const rightLabel = caseInsensitive ? right.label.toLocaleLowerCase() : right.label;
    if (leftLabel < rightLabel) return -1;
    if (leftLabel > rightLabel) return 1;
    return 0;
  });
}

/**
 * Computes the next persisted `environmentOrder` when moving one visible environment
 * from `fromIndex` to `toIndex`, preserving any non-visible IDs already saved.
 */
export function reorderEnvironmentOrder(
  currentOrder: readonly string[] | undefined,
  visibleIds: ReadonlyArray<EnvironmentId>,
  fromIndex: number,
  toIndex: number,
): readonly string[] {
  if (
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= visibleIds.length ||
    toIndex >= visibleIds.length ||
    fromIndex === toIndex
  ) {
    return currentOrder ?? visibleIds.map(String);
  }
  const reorderedVisible = visibleIds.map(String);
  const [moved] = reorderedVisible.splice(fromIndex, 1);
  if (moved === undefined) return currentOrder ?? visibleIds.map(String);
  reorderedVisible.splice(toIndex, 0, moved);

  const visibleSet = new Set(reorderedVisible);
  const trailingHidden = (currentOrder ?? []).filter((id) => id.length > 0 && !visibleSet.has(id));
  const result: string[] = [];
  const seen = new Set<string>();
  for (const id of [...reorderedVisible, ...trailingHidden]) {
    if (seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}
