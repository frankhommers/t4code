import { GlassView } from "expo-glass-effect";
import { type ComponentProps, type ReactNode } from "react";
import { Platform, Pressable, View } from "react-native";
import { withUniwind } from "uniwind";

import { useAppearancePreferences } from "../../features/settings/appearance/AppearancePreferencesProvider";
import { cn } from "../../lib/cn";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../native/native-glass";
import { SymbolView } from "./AppSymbol";
import { AppText as Text } from "./AppText";
import { IconButton } from "./IconButton";
import { Button } from "./Button";
import { useAndroidControlSizing } from "./useAndroidControlSizing";

const ControlPillGlass = withUniwind(GlassView, {
  style: { fromClassName: "className" },
  tintColor: { fromClassName: "tintColorClassName", styleProperty: "accentColor" },
});

export function ControlPill(props: {
  readonly icon?: ComponentProps<typeof SymbolView>["name"];
  readonly iconNode?: ReactNode;
  readonly label?: string;
  readonly accessibilityLabel?: string;
  readonly onPress?: () => void;
  readonly variant?: "circle" | "pill" | "primary" | "danger";
  readonly disabled?: boolean;
  readonly className?: string;
}) {
  const variant = props.variant ?? "circle";
  const { smallIconSize } = useAndroidControlSizing();
  const { themeAppearance } = useAppearancePreferences();

  const iconTintClassName =
    variant === "primary"
      ? props.disabled
        ? "accent-icon-subtle"
        : "accent-primary-foreground"
      : variant === "danger"
        ? "accent-danger-foreground"
        : "accent-icon";

  const isCircle =
    variant === "circle" || variant === "danger" || (variant === "primary" && !props.label);
  const shapeClassName = cn(
    isCircle
      ? "h-[44px] w-[44px] items-center justify-center rounded-full android:h-[48px] android:w-[48px]"
      : variant === "primary"
        ? "h-[44px] flex-row items-center justify-center gap-2 rounded-full px-5 android:h-[48px]"
        : "h-[44px] flex-row items-center justify-center gap-2 rounded-full px-3.5 android:h-[48px]",
    props.className,
  );
  const containerClassName = cn(
    shapeClassName,
    variant === "primary"
      ? props.disabled
        ? "bg-subtle-strong"
        : "bg-primary"
      : variant === "danger"
        ? "bg-danger"
        : "bg-subtle",
  );
  const useGlass =
    NATIVE_LIQUID_GLASS_SUPPORTED &&
    !props.className?.includes("bg-transparent") &&
    !props.className?.includes("bg-glass-fallback");
  const glassTintClassName = props.disabled
    ? undefined
    : variant === "primary"
      ? "accent-primary"
      : variant === "danger"
        ? "accent-danger"
        : undefined;
  const labelClassName = cn(
    "text-center text-xs font-t3-bold",
    variant === "primary"
      ? props.disabled
        ? "text-foreground-muted"
        : "text-primary-foreground"
      : variant === "danger"
        ? "text-danger-foreground"
        : "text-foreground",
  );

  if (
    Platform.OS === "android" &&
    (variant === "pill" || variant === "primary") &&
    props.label &&
    props.onPress &&
    !props.icon &&
    !props.iconNode &&
    !props.className &&
    (!props.accessibilityLabel || props.accessibilityLabel === props.label)
  ) {
    return (
      <Button
        label={props.label}
        onPress={props.onPress}
        disabled={props.disabled}
        tone={variant === "primary" ? "primary" : "secondary"}
      />
    );
  }

  if (
    Platform.OS === "android" &&
    props.accessibilityLabel &&
    props.icon &&
    !props.iconNode &&
    !props.label &&
    !props.className
  ) {
    return (
      <IconButton
        accessibilityLabel={props.accessibilityLabel}
        icon={props.icon}
        onPress={props.onPress}
        disabled={props.disabled}
        variant={variant === "primary" ? "primary" : variant === "danger" ? "danger" : "tonal"}
      />
    );
  }

  const content = (
    <>
      {props.iconNode ? (
        <View className="h-4 w-4 items-center justify-center">{props.iconNode}</View>
      ) : props.icon ? (
        <SymbolView
          name={props.icon}
          size={smallIconSize}
          tintColorClassName={iconTintClassName}
          type="monochrome"
        />
      ) : null}
      {props.label ? <Text className={labelClassName}>{props.label}</Text> : null}
    </>
  );

  if (useGlass) {
    return (
      <Pressable
        accessibilityLabel={props.accessibilityLabel ?? props.label}
        accessibilityRole="button"
        onPress={props.onPress}
        disabled={props.disabled}
        className={props.disabled ? "opacity-55" : undefined}
      >
        <ControlPillGlass
          glassEffectStyle="regular"
          isInteractive={!props.disabled}
          colorScheme={themeAppearance}
          tintColorClassName={glassTintClassName}
          className={shapeClassName}
          style={{ borderRadius: 9999 }}
        >
          {content}
        </ControlPillGlass>
      </Pressable>
    );
  }

  return (
    <Pressable
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      accessibilityRole="button"
      onPress={props.onPress}
      disabled={props.disabled}
      className={cn(containerClassName, props.disabled && variant !== "primary" && "opacity-55")}
    >
      {content}
    </Pressable>
  );
}
