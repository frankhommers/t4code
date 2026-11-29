import { T } from "gt-react-native";
import type { EnvironmentId } from "@t3tools/contracts";
import type { ComponentProps } from "react";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ListDivider } from "../../components/ui/ListDivider";
import { MOBILE_SHAPE } from "../../lib/designTokens";
import { ConnectionEnvironmentRow } from "./ConnectionEnvironmentRow";

type EnvironmentRowProps = ComponentProps<typeof ConnectionEnvironmentRow>;

export function LocalEnvironmentList({
  environments,
  expandedId,
  onToggle,
  ...rowActions
}: Pick<
  EnvironmentRowProps,
  "onReconnect" | "onRemove" | "onSetEnabled" | "onUpdate" | "opensDetails"
> & {
  readonly environments: ReadonlyArray<EnvironmentRowProps["environment"]>;
  readonly expandedId: EnvironmentId | null;
  readonly onToggle: (environmentId: EnvironmentId) => void;
}) {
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
    <View
      collapsable={false}
      className="overflow-hidden border-continuous bg-grouped-card"
      style={{ borderRadius: MOBILE_SHAPE.group.ios }}
    >
      {environments.map((environment, index) => (
        <View key={environment.environmentId} collapsable={false}>
          {index > 0 ? <ListDivider inset="tile" /> : null}
          <ConnectionEnvironmentRow
            environment={environment}
            expanded={expandedId === environment.environmentId}
            onToggle={() => onToggle(environment.environmentId)}
            {...rowActions}
          />
        </View>
      ))}
    </View>
  );
}
