import type { ReactNode } from "react";
import { Platform, useWindowDimensions, View } from "react-native";

import { cn } from "../../lib/cn";
import { AppText } from "./AppText";
import { SymbolView, type AppSymbolName } from "./AppSymbol";
import { SettingsIconTile, type SettingsIconTileTone } from "./SettingsIconTile";

export interface ListRowContentProps {
  readonly icon?: AppSymbolName;
  readonly iconTileTone?: SettingsIconTileTone;
  /** Drawn in the icon column for marks a single symbol can't express. */
  readonly leading?: ReactNode;
  readonly leadingSize?: "default" | "tile";
  readonly label: string;
  readonly description?: string;
  readonly detail?: string;
  readonly detailBadge?: boolean;
  /** Rich secondary content under the description, such as scores with emphasized values. */
  readonly meta?: ReactNode;
  readonly disabled?: boolean;
}

export function ListRowLayout({
  icon,
  iconTileTone,
  leading,
  leadingSize = "default",
  label,
  description,
  detail,
  detailBadge,
  meta,
  disabled,
  accessory,
  tone = "default",
}: ListRowContentProps & {
  readonly accessory?: ReactNode;
  readonly tone?: "default" | "primary" | "danger";
}) {
  const { fontScale } = useWindowDimensions();
  const stackDetail = fontScale >= 1.5;
  const usesTileRail = iconTileTone !== undefined || leadingSize === "tile";
  const labelColorClassName =
    tone === "danger"
      ? "text-danger-foreground"
      : tone === "primary"
        ? "text-primary-text"
        : "text-foreground";
  const iconTintClassName =
    tone === "danger"
      ? "accent-danger-foreground"
      : tone === "primary"
        ? "accent-primary-text"
        : "accent-icon";
  return (
    <View
      className={cn(
        "min-h-[52px] flex-row items-center px-4 py-3",
        usesTileRail ? "gap-3.5" : "gap-3",
        description && "min-h-16",
        disabled && "opacity-45",
      )}
    >
      {icon && iconTileTone !== undefined ? (
        <SettingsIconTile icon={icon} tone={iconTileTone} tintColorClassName={iconTintClassName} />
      ) : icon ? (
        <View className="size-6 items-center justify-center">
          <SymbolView
            name={icon}
            size={Platform.OS === "android" ? 24 : 21}
            tintColorClassName={iconTintClassName}
            type="monochrome"
            weight="regular"
          />
        </View>
      ) : leading ? (
        <View
          className={cn(
            "shrink-0 items-center justify-center",
            usesTileRail ? "size-[30px]" : "size-6",
          )}
        >
          {leading}
        </View>
      ) : null}
      <View className="min-w-0 flex-1 gap-0.5">
        <AppText textRole="body" className={labelColorClassName}>
          {label}
        </AppText>
        {description ? (
          <AppText textRole="footnote" className="text-foreground-muted">
            {description}
          </AppText>
        ) : null}
        {meta}
        {detail && stackDetail ? (
          <AppText textRole="footnote" className="text-foreground-muted">
            {detail}
          </AppText>
        ) : null}
      </View>
      {detail && !stackDetail ? (
        detailBadge ? (
          <View className="min-w-[24px] shrink-0 items-center justify-center rounded-full bg-subtle px-2 py-0.5">
            <AppText
              textRole="footnote"
              className="font-t3-medium tabular-nums text-foreground-muted"
              numberOfLines={1}
            >
              {detail}
            </AppText>
          </View>
        ) : (
          <AppText
            className="max-w-[44%] shrink text-right text-sm tabular-nums text-foreground-muted"
            numberOfLines={1}
            ellipsizeMode="middle"
          >
            {detail}
          </AppText>
        )
      ) : null}
      {accessory}
    </View>
  );
}
