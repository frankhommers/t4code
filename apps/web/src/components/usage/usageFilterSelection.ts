/**
 * Multi-select filter transitions where `null` represents "All":
 * - While "All" is active, individual items appear unchecked; clicking one selects only that item.
 * - While a subset is active, clicking another item adds it and clicking a checked item removes it.
 * - Unchecking the last remaining item, or selecting every item, returns to "All" (`null`).
 */
export function toggleAllCapableFilterSelection<T extends string>(
  currentSelected: ReadonlySet<T> | null,
  allItems: readonly T[],
  item: T,
): ReadonlySet<T> | null {
  if (allItems.length === 0) return null;
  if (currentSelected === null) {
    return allItems.length <= 1 ? null : new Set([item]);
  }
  const next = new Set(currentSelected);
  if (next.has(item)) {
    next.delete(item);
  } else {
    next.add(item);
  }
  if (next.size === 0 || next.size >= allItems.length) {
    return null;
  }
  return next;
}

export function toggleUsageHiddenProviders<T extends string>(
  hiddenProviders: ReadonlySet<T>,
  allProviders: readonly T[],
  provider: T,
): readonly T[] {
  const currentSelected =
    hiddenProviders.size === 0
      ? null
      : new Set(allProviders.filter((entry) => !hiddenProviders.has(entry)));
  const nextSelected = toggleAllCapableFilterSelection(currentSelected, allProviders, provider);
  if (nextSelected === null) return [];
  return allProviders.filter((entry) => !nextSelected.has(entry));
}
