import { GlassView } from "expo-glass-effect";
import { useGT, useMessages } from "gt-react-native";
import { Platform, Pressable, ScrollView, View } from "react-native";
import type { MenuAction } from "@react-native-menu/menu";
import { withUniwind } from "uniwind";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Chip } from "../../components/ui/Chip";
import { ENVIRONMENT_MACHINE_SYMBOLS } from "../../components/EnvironmentMachineSymbol";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../native/native-glass";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { ListFilterMenu } from "../layout/workspace/ListFilterMenu";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  DEFAULT_THREAD_LIST_SECTION_ORDER,
  DEFAULT_THREAD_LIST_SORT_ORDER,
  THREAD_LIST_SECTION_PRESETS,
  THREAD_LIST_SORT_OPTIONS,
  isThreadListSortOrder,
  sameThreadListSectionOrder,
  type ThreadListSection,
  type ThreadListSortOrder,
} from "../threads/threadListSort";
import type {
  HomeListFilterMenuEnvironment,
  HomeListFilterMenuProject,
} from "./home-list-filter-menu";

const FilterResetGlass = withUniwind(GlassView, {
  style: { fromClassName: "className" },
});

export function ThreadListFilters(props: {
  readonly environments: ReadonlyArray<HomeListFilterMenuEnvironment>;
  readonly projects: ReadonlyArray<HomeListFilterMenuProject>;
  readonly selectedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly selectedProjectKey: string | null;
  readonly needsDecisionOnly?: boolean;
  readonly needsDecisionCount?: number;
  readonly sortOrder: ThreadListSortOrder;
  readonly sectionOrder: readonly ThreadListSection[];
  readonly workingShelfEnabled: boolean;
  readonly onToggleEnvironment: (environmentId: EnvironmentId) => void;
  readonly onClearEnvironments: () => void;
  readonly onProjectChange: (projectKey: string | null) => void;
  readonly onToggleNeedsDecision?: () => void;
  readonly onSortOrderChange: (order: ThreadListSortOrder) => void;
  readonly onSectionOrderChange: (order: readonly ThreadListSection[]) => void;
  readonly onOpenSortSettings?: () => void;
  /** List padding the scroller bleeds through so pills start where row content does. */
  readonly gutter: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const { themeAppearance } = useAppearancePreferences();
  const selectedEnvironmentIdSet = new Set(props.selectedEnvironmentIds);
  const selectedEnvironments = props.environments.filter((environment) =>
    selectedEnvironmentIdSet.has(environment.environmentId),
  );
  const environmentFilterLabel =
    selectedEnvironments.length === 0
      ? gt`All environments`
      : selectedEnvironments.map((environment) => environment.label).join(", ");
  const selectedProject = props.projects.find(
    (project) => project.key === props.selectedProjectKey,
  );
  const activeSortOption =
    THREAD_LIST_SORT_OPTIONS.find((option) => option.order === props.sortOrder) ??
    THREAD_LIST_SORT_OPTIONS[0]!;
  const sortCustomized =
    props.sortOrder !== DEFAULT_THREAD_LIST_SORT_ORDER ||
    (props.workingShelfEnabled &&
      props.sortOrder !== "manual" &&
      !sameThreadListSectionOrder(props.sectionOrder, DEFAULT_THREAD_LIST_SECTION_ORDER));
  const sortActions: MenuAction[] = [
    ...THREAD_LIST_SORT_OPTIONS.map((option) => ({
      id: `sort:${option.order}`,
      title: m(option.label),
      state: option.order === props.sortOrder ? ("on" as const) : ("off" as const),
    })),
    ...(props.workingShelfEnabled && props.sortOrder !== "manual"
      ? [
          {
            id: "section-order",
            title: gt({ context: "chat list status group order heading" })`Group order`,
            displayInline: true,
            subactions: THREAD_LIST_SECTION_PRESETS.map((preset) => ({
              id: `preset:${preset.id}`,
              title: m(preset.label),
              state: sameThreadListSectionOrder(props.sectionOrder, preset.order)
                ? ("on" as const)
                : ("off" as const),
            })),
          },
        ]
      : []),
    ...(props.onOpenSortSettings
      ? [
          {
            id: "sort:settings",
            title: gt`Go to Settings`,
            image: Platform.OS === "ios" ? "gearshape" : undefined,
          },
        ]
      : []),
  ];
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={{ marginHorizontal: -props.gutter, overflow: "visible" }}
      contentContainerStyle={{
        paddingHorizontal: 20,
        paddingTop: 2,
        paddingBottom: 10,
        gap: 8,
        alignItems: "center",
      }}
    >
      <ListFilterMenu
        label={m(activeSortOption.shortLabel)}
        accessibilityLabel={gt`Sort threads`}
        active={sortCustomized}
        actions={sortActions}
        onSelect={(id) => {
          if (id === "sort:settings") {
            props.onOpenSortSettings?.();
            return;
          }
          if (id.startsWith("sort:")) {
            const candidate = id.slice("sort:".length);
            if (isThreadListSortOrder(candidate)) props.onSortOrderChange(candidate);
            return;
          }
          if (id.startsWith("preset:")) {
            const presetId = id.slice("preset:".length);
            const preset = THREAD_LIST_SECTION_PRESETS.find(
              (candidate) => candidate.id === presetId,
            );
            if (preset) props.onSectionOrderChange(preset.order);
          }
        }}
      />
      {props.onToggleNeedsDecision &&
      ((props.needsDecisionCount ?? 0) > 0 || Boolean(props.needsDecisionOnly)) ? (
        <Chip
          label={gt`Needs decision`}
          accessibilityLabel={gt`Filter threads needing a decision`}
          trailingText={
            (props.needsDecisionCount ?? 0) >= 2 ? String(props.needsDecisionCount) : undefined
          }
          trailingIcon={props.needsDecisionCount === 1 ? "hand.raised" : undefined}
          trailingIconSize={13}
          selected={Boolean(props.needsDecisionOnly)}
          glass
          onPress={props.onToggleNeedsDecision}
        />
      ) : null}
      <ListFilterMenu
        label={environmentFilterLabel}
        accessibilityLabel={gt`Filter threads by environment`}
        active={selectedEnvironments.length > 0}
        actions={[
          {
            id: "all",
            title: gt`All environments`,
            image: "square.stack",
            state: selectedEnvironments.length === 0 ? "on" : "off",
          },
          ...props.environments.map((environment) => ({
            id: JSON.stringify(environment.environmentId),
            title: environment.label,
            image: environment.machineKind
              ? ENVIRONMENT_MACHINE_SYMBOLS[environment.machineKind]
              : "desktopcomputer",
            state: selectedEnvironmentIdSet.has(environment.environmentId)
              ? ("on" as const)
              : ("off" as const),
            ...(Platform.OS === "ios" ? { attributes: { keepsMenuPresented: true } } : {}),
          })),
        ]}
        onSelect={(id) => {
          if (id === "all") props.onClearEnvironments();
          else {
            const environment = props.environments.find(
              (candidate) => JSON.stringify(candidate.environmentId) === id,
            );
            if (environment) props.onToggleEnvironment(environment.environmentId);
          }
        }}
      />
      <ListFilterMenu
        label={selectedProject?.label ?? gt`All projects`}
        accessibilityLabel={gt`Filter threads by project`}
        active={selectedProject !== undefined}
        actions={[
          {
            id: "all",
            title: gt`All projects`,
            image: "folder",
            state: props.selectedProjectKey === null ? "on" : "off",
          },
          ...props.projects.map((project) => ({
            id: JSON.stringify(project.key),
            title: project.label,
            image: project.icon ?? "folder",
            state: project.key === props.selectedProjectKey ? ("on" as const) : ("off" as const),
          })),
        ]}
        onSelect={(id) => {
          if (id === "all") props.onProjectChange(null);
          else {
            const project = props.projects.find(
              (candidate) => JSON.stringify(candidate.key) === id,
            );
            if (project) props.onProjectChange(project.key);
          }
        }}
      />
      {selectedEnvironments.length > 0 ||
      props.selectedProjectKey !== null ||
      props.needsDecisionOnly ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Reset thread filters`}
          hitSlop={6}
          className="active:opacity-70"
          onPress={() => {
            props.onClearEnvironments();
            props.onProjectChange(null);
            if (props.needsDecisionOnly) props.onToggleNeedsDecision?.();
          }}
        >
          {NATIVE_LIQUID_GLASS_SUPPORTED ? (
            <FilterResetGlass
              glassEffectStyle="regular"
              isInteractive
              colorScheme={themeAppearance}
              className="size-8 items-center justify-center rounded-full"
              style={{ borderRadius: 9999 }}
            >
              <SymbolView
                name="xmark"
                size={13}
                weight="semibold"
                tintColorClassName="accent-icon-muted"
              />
            </FilterResetGlass>
          ) : (
            <View className="size-8 items-center justify-center rounded-full bg-subtle">
              <SymbolView
                name="xmark"
                size={13}
                weight="semibold"
                tintColorClassName="accent-icon-muted"
              />
            </View>
          )}
        </Pressable>
      ) : null}
    </ScrollView>
  );
}
