import { useId, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";

import { cn } from "../../lib/cn";
import type { RemoteClientConnectionState } from "../../lib/connection";
import { SymbolView, type AppSymbolName } from "./AppSymbol";

export type SettingsIconTileTone =
  | "neutral"
  | "light"
  | "blue"
  | "indigo"
  | "purple"
  | "red"
  | "orange"
  | "green"
  | "teal"
  | "slate"
  | "dark";

const TILE_GRADIENTS: Record<
  Exclude<SettingsIconTileTone, "neutral" | "light">,
  readonly [string, string]
> = {
  blue: ["#3B9BFF", "#007AFF"],
  indigo: ["#7A78F5", "#5856D6"],
  purple: ["#C46BFF", "#9333EA"],
  red: ["#FF6259", "#FF3B30"],
  orange: ["#FFB340", "#FF9500"],
  green: ["#4CD964", "#28CD41"],
  teal: ["#5AC8FA", "#1CA3C8"],
  slate: ["#AEB0B6", "#8A8D93"],
  dark: ["#2E3035", "#141518"],
};

const STATUS_BADGE_COLOR: Record<RemoteClientConnectionState, string> = {
  connected: "#34C759",
  connecting: "#FF9500",
  reconnecting: "#FF9500",
  error: "#FF3B30",
  offline: "#FF3B30",
  available: "#C7C7CC",
  unsupported: "#C7C7CC",
};

export function SettingsIconTile(props: {
  readonly icon?: AppSymbolName;
  readonly tone?: SettingsIconTileTone;
  readonly iconSize?: number;
  readonly tintColorClassName?: string;
  readonly statusState?: RemoteClientConnectionState;
  readonly children?: ReactNode;
}) {
  const gradientId = useId();
  const tone = props.tone ?? "neutral";
  const isNeutral = tone === "neutral";
  const isLight = tone === "light";
  const gradient = !isNeutral && !isLight ? TILE_GRADIENTS[tone] : null;
  const statusColor = props.statusState ? STATUS_BADGE_COLOR[props.statusState] : null;

  return (
    <View
      className="relative size-7 shrink-0"
      style={
        gradient
          ? {
              borderRadius: 7,
              shadowColor: "#000000",
              shadowOpacity: 0.08,
              shadowRadius: 2,
              shadowOffset: { width: 0, height: 1 },
            }
          : undefined
      }
    >
      <View
        className={cn(
          "size-7 items-center justify-center overflow-hidden rounded-[7px] border-continuous",
          isNeutral && "bg-subtle",
          isLight && "border border-border bg-grouped-card",
        )}
      >
        {gradient ? (
          <Svg
            width={28}
            height={28}
            viewBox="0 0 28 28"
            style={StyleSheet.absoluteFill}
            pointerEvents="none"
          >
            <Defs>
              <LinearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                <Stop offset="0" stopColor={gradient[0]} />
                <Stop offset="1" stopColor={gradient[1]} />
              </LinearGradient>
            </Defs>
            <Rect width={28} height={28} fill={`url(#${gradientId})`} />
          </Svg>
        ) : null}
        {props.children ? (
          props.children
        ) : props.icon ? (
          <SymbolView
            name={props.icon}
            size={props.iconSize ?? 15}
            tintColorClassName={
              isNeutral || isLight ? (props.tintColorClassName ?? "accent-icon") : undefined
            }
            tintColor={isNeutral || isLight ? undefined : "#FFFFFF"}
            type="monochrome"
            weight="medium"
          />
        ) : null}
      </View>
      {statusColor ? (
        <View
          className="absolute -right-[2px] -bottom-[2px] size-[10px] items-center justify-center rounded-full bg-grouped-card"
          pointerEvents="none"
        >
          <View className="size-[7px] rounded-full" style={{ backgroundColor: statusColor }} />
        </View>
      ) : null}
    </View>
  );
}
