import { T, useGT } from "gt-react-native";
import type { EnvironmentId } from "@t3tools/contracts";
import { useState, type ComponentProps } from "react";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { MOBILE_SHAPE } from "../../lib/designTokens";
import { SettingsSection } from "../settings/components/SettingsSection";
import { ConnectionEnvironmentRow } from "./ConnectionEnvironmentRow";
import { ReorderableEnvironmentRows } from "./ReorderableEnvironmentRows";

type EnvironmentRowProps = ComponentProps<typeof ConnectionEnvironmentRow>;

export function LocalEnvironmentList({
  environments,
  expandedId,
  onToggle,
  onReorder,
  onDraggingChange,
  ...rowActions
}: Pick<
  EnvironmentRowProps,
  "onReconnect" | "onRemove" | "onSetEnabled" | "onUpdate" | "opensDetails"
> & {
  readonly environments: ReadonlyArray<EnvironmentRowProps["environment"]>;
  readonly expandedId: EnvironmentId | null;
  readonly onToggle: (environmentId: EnvironmentId) => void;
  readonly onReorder?: (
    visibleIds: ReadonlyArray<EnvironmentId>,
    fromIndex: number,
    toIndex: number,
  ) => void;
  readonly onDraggingChange?: (dragging: boolean) => void;
}) {
  const gt = useGT();
  const [editing, setEditing] = useState(false);
  const canReorder = onReorder !== undefined && environments.length > 1;
  const isEditing = editing && canReorder;

  if (environments.length === 0) {
    return (
      <View
        collapsable={false}
        className="items-center gap-3 border-continuous bg-grouped-card px-6 py-8"
        style={{ borderRadius: MOBILE_SHAPE.group.ios }}
      >
        <View className="h-12 w-12 items-center justify-center rounded-[14px] border-continuous bg-subtle">
          <SymbolView
            name="point.3.connected.trianglepath.dotted"
            size={20}
            tintColorClassName="accent-icon-muted"
            type="monochrome"
          />
        </View>
        <Text className="text-center text-sm leading-normal text-foreground-muted">
          <T>No environments connected yet.</T>
          {"\n"}
          <T>
            Tap <Text className="font-t3-bold text-foreground">+</Text> to add one.
          </T>
        </Text>
      </View>
    );
  }

  return (
    <SettingsSection
      title={canReorder ? gt("Direct connections") : undefined}
      trailing={
        canReorder ? (
          <Button
            label={isEditing ? gt("Done") : gt("Edit")}
            tone="text"
            onPress={() => setEditing((value) => !value)}
          />
        ) : undefined
      }
      footer={
        isEditing ? gt("Drag handles to reorder environments across lists and filters.") : undefined
      }
    >
      <ReorderableEnvironmentRows
        items={environments}
        getKey={(environment) => environment.environmentId}
        getLabel={(environment) => environment.environmentLabel}
        editing={isEditing}
        onDraggingChange={onDraggingChange}
        onReorder={(fromIndex, toIndex) =>
          onReorder?.(
            environments.map((environment) => environment.environmentId),
            fromIndex,
            toIndex,
          )
        }
        renderRow={(environment, controls) => (
          <ConnectionEnvironmentRow
            environment={environment}
            expanded={expandedId === environment.environmentId}
            editing={controls.editing}
            dragHandle={controls.dragHandle}
            onToggle={() => onToggle(environment.environmentId)}
            {...rowActions}
          />
        )}
      />
    </SettingsSection>
  );
}
