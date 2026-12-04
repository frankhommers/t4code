import type { EnvironmentId, SidebarProjectGroupingMode } from "@t3tools/contracts";
import { DEFAULT_SIDEBAR_PROJECT_SORT_ORDER } from "@t3tools/contracts";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { createContext, createElement, useContext, useState, type PropsWithChildren } from "react";

import type { ThreadListFilters } from "../../persistence/mobile-preferences";
import { saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  normalizeSelectedEnvironmentIds,
  toggleSelectedEnvironmentIds,
} from "./home-list-filter-menu";
import type { HomeProjectSortOrder } from "./homeThreadList";

export { toggleSelectedEnvironmentIds };

export interface HomeListOptions {
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly selectedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly selectedProjectKey: string | null;
  readonly projectSortOrder: HomeProjectSortOrder;
}

export interface ResolvedHomeListOptions extends HomeListOptions {
  readonly projectGroupingMode: SidebarProjectGroupingMode;
}

function sameEnvironmentIds(
  left: ReadonlyArray<EnvironmentId>,
  right: ReadonlyArray<EnvironmentId>,
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function defaultHomeListOptions(filters?: ThreadListFilters): HomeListOptions {
  const initialIds =
    filters?.environmentIds !== undefined
      ? normalizeSelectedEnvironmentIds(filters.environmentIds)
      : filters?.environmentId != null
        ? [filters.environmentId]
        : [];
  return {
    selectedEnvironmentId: initialIds.length === 1 ? initialIds[0]! : null,
    selectedEnvironmentIds: initialIds,
    selectedProjectKey: filters?.projectKey ?? null,
    projectSortOrder:
      DEFAULT_SIDEBAR_PROJECT_SORT_ORDER === "manual"
        ? "updated_at"
        : DEFAULT_SIDEBAR_PROJECT_SORT_ORDER,
  };
}

interface HomeListOptionsContextValue {
  readonly options: HomeListOptions;
  readonly updateOptions: (patch: Partial<HomeListOptions>) => void;
  readonly projectGroupingMode: SidebarProjectGroupingMode;
}

const HomeListOptionsContext = createContext<HomeListOptionsContextValue | null>(null);

export function HomeListOptionsProvider({
  children,
  projectGroupingMode,
  savedFilters,
}: PropsWithChildren<{
  readonly projectGroupingMode: SidebarProjectGroupingMode;
  readonly savedFilters?: ThreadListFilters | undefined;
}>) {
  const registry = useContext(RegistryContext);
  const [optionsAtom] = useState(() => Atom.make(defaultHomeListOptions(savedFilters)));
  const options = useAtomValue(optionsAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  // Only the scope persists; the sort order is per session. Updates read the
  // registry, so several in one event each build on the last and save it.
  const updateOptions = (patch: Partial<HomeListOptions>) => {
    const current = registry.get(optionsAtom);
    const nextIds =
      patch.selectedEnvironmentIds !== undefined
        ? normalizeSelectedEnvironmentIds(patch.selectedEnvironmentIds)
        : patch.selectedEnvironmentId !== undefined
          ? patch.selectedEnvironmentId === null
            ? []
            : [patch.selectedEnvironmentId]
          : current.selectedEnvironmentIds;
    const next: HomeListOptions = {
      ...current,
      ...patch,
      selectedEnvironmentIds: nextIds,
      selectedEnvironmentId: nextIds.length === 1 ? nextIds[0]! : null,
    };
    registry.set(optionsAtom, next);
    if (
      !sameEnvironmentIds(next.selectedEnvironmentIds, current.selectedEnvironmentIds) ||
      next.selectedProjectKey !== current.selectedProjectKey
    ) {
      void savePreferences({
        threadListFilters: {
          environmentId: next.selectedEnvironmentId,
          environmentIds: next.selectedEnvironmentIds,
          projectKey: next.selectedProjectKey,
        },
      });
    }
  };
  const value = { options, updateOptions, projectGroupingMode };
  return createElement(HomeListOptionsContext, { value }, children);
}

export function useHomeListOptions(availableEnvironmentIds: ReadonlySet<EnvironmentId>) {
  const shared = useContext(HomeListOptionsContext);
  const [localOptions, setLocalOptions] = useState<HomeListOptions>(defaultHomeListOptions);
  const options = shared?.options ?? localOptions;
  const updateOptions =
    shared?.updateOptions ??
    ((patch: Partial<HomeListOptions>) =>
      setLocalOptions((current) => {
        const nextIds =
          patch.selectedEnvironmentIds !== undefined
            ? normalizeSelectedEnvironmentIds(patch.selectedEnvironmentIds)
            : patch.selectedEnvironmentId !== undefined
              ? patch.selectedEnvironmentId === null
                ? []
                : [patch.selectedEnvironmentId]
              : current.selectedEnvironmentIds;
        return {
          ...current,
          ...patch,
          selectedEnvironmentIds: nextIds,
          selectedEnvironmentId: nextIds.length === 1 ? nextIds[0]! : null,
        };
      }));
  const filteredIds = options.selectedEnvironmentIds.filter((id) =>
    availableEnvironmentIds.has(id),
  );
  const selectedEnvironmentIds =
    availableEnvironmentIds.size > 0 && filteredIds.length >= availableEnvironmentIds.size
      ? []
      : filteredIds;
  const selectedEnvironmentId =
    selectedEnvironmentIds.length === 1 ? selectedEnvironmentIds[0]! : null;
  const availableOptions =
    sameEnvironmentIds(selectedEnvironmentIds, options.selectedEnvironmentIds) &&
    selectedEnvironmentId === options.selectedEnvironmentId
      ? options
      : { ...options, selectedEnvironmentIds, selectedEnvironmentId };
  const resolvedOptions: ResolvedHomeListOptions = {
    ...availableOptions,
    projectGroupingMode: shared?.projectGroupingMode ?? "repository",
  };

  const setSelectedEnvironmentIds = (value: ReadonlyArray<EnvironmentId>) => {
    const next = normalizeSelectedEnvironmentIds(value);
    updateOptions({
      selectedEnvironmentIds:
        availableEnvironmentIds.size > 0 && next.length >= availableEnvironmentIds.size ? [] : next,
    });
  };
  const toggleSelectedEnvironmentId = (environmentId: EnvironmentId) => {
    updateOptions({
      selectedEnvironmentIds: toggleSelectedEnvironmentIds(
        selectedEnvironmentIds,
        environmentId,
        availableEnvironmentIds,
      ),
    });
  };
  const setSelectedEnvironmentId = (value: EnvironmentId | null) => {
    updateOptions({ selectedEnvironmentIds: value === null ? [] : [value] });
  };
  const setSelectedProjectKey = (value: string | null) => {
    updateOptions({ selectedProjectKey: value });
  };
  const setProjectSortOrder = (value: HomeProjectSortOrder) => {
    updateOptions({ projectSortOrder: value });
  };
  return {
    options: resolvedOptions,
    setSelectedEnvironmentId,
    setSelectedEnvironmentIds,
    toggleSelectedEnvironmentId,
    setSelectedProjectKey,
    setProjectSortOrder,
  } as const;
}
