import type { ReactNode } from "react";
import { View } from "react-native";

import { cn } from "../../lib/cn";
import { SymbolView, type AppSymbolName } from "./AppSymbol";

export type SettingsIconTileTone =
  | "neutral"
  | "blue"
  | "indigo"
  | "purple"
  | "red"
  | "orange"
  | "green"
  | "teal"
  | "slate"
  | "dark";

const TILE_BACKGROUND: Record<Exclude<SettingsIconTileTone, "neutral">, string> = {
  blue: "#007AFF",
  indigo: "#5856D6",
  purple: "#AF52DE",
  red: "#FF3B30",
  orange: "#FF9500",
  green: "#34C759",
  teal: "#30B0C7",
  slate: "#8E8E93",
  dark: "#3A3A3C",
};

export function SettingsIconTile(props: {
  readonly icon?: AppSymbolName;
  readonly tone?: SettingsIconTileTone;
  readonly iconSize?: number;
  readonly tintColorClassName?: string;
  readonly children?: ReactNode;
}) {
  const tone = props.tone ?? "neutral";
  const isNeutral = tone === "neutral";
  return (
    <View
      className={cn(
        "size-[30px] shrink-0 items-center justify-center rounded-[8px] border-continuous",
        isNeutral && "bg-subtle",
      )}
      style={!isNeutral ? { backgroundColor: TILE_BACKGROUND[tone] } : undefined}
    >
      {props.children ? (
        props.children
      ) : props.icon ? (
        <SymbolView
          name={props.icon}
          size={props.iconSize ?? 16}
          tintColorClassName={isNeutral ? (props.tintColorClassName ?? "accent-icon") : undefined}
          tintColor={isNeutral ? undefined : "#FFFFFF"}
          type="monochrome"
          weight="medium"
        />
      ) : null}
    </View>
  );
}
