import { GlassView } from "expo-glass-effect";
import { Pressable } from "react-native";
import { withUniwind } from "uniwind";

import { useAppearancePreferences } from "../../features/settings/appearance/AppearancePreferencesProvider";
import { cn } from "../../lib/cn";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../native/native-glass";
import { SymbolView } from "./AppSymbol";
import type { IconButtonProps } from "./IconButton.types";

const IconButtonGlass = withUniwind(GlassView, {
  style: { fromClassName: "className" },
  tintColor: { fromClassName: "tintColorClassName", styleProperty: "accentColor" },
});

const VARIANT_CLASS_NAMES = {
  standard: ["", "accent-foreground"],
  primary: ["rounded-full bg-primary", "accent-primary-foreground"],
  danger: ["rounded-full bg-danger", "accent-danger-foreground"],
  tonal: ["rounded-full bg-secondary", "accent-secondary-foreground"],
} as const;

const GLASS_TINT_CLASS_NAMES = {
  primary: "accent-primary",
  danger: "accent-danger",
  tonal: undefined,
} as const;

export function IconButton(props: IconButtonProps) {
  const variant = props.variant ?? "standard";
  const [containerClassName, iconTintClassName] = VARIANT_CLASS_NAMES[variant];
  const { themeAppearance } = useAppearancePreferences();
  const useGlass = NATIVE_LIQUID_GLASS_SUPPORTED && variant !== "standard";
  const symbol = (
    <SymbolView
      name={props.icon}
      size={24}
      tintColorClassName={
        props.disabled
          ? "accent-icon-subtle"
          : variant === "standard"
            ? (props.tintColorClassName ?? iconTintClassName)
            : iconTintClassName
      }
    />
  );

  if (useGlass) {
    return (
      <Pressable
        onPress={props.onPress}
        disabled={props.disabled}
        accessibilityLabel={props.accessibilityLabel}
        accessibilityRole="button"
        accessibilityState={{ disabled: Boolean(props.disabled), selected: props.selected }}
        className={props.disabled ? "opacity-55" : undefined}
      >
        <IconButtonGlass
          glassEffectStyle="regular"
          isInteractive={!props.disabled}
          colorScheme={themeAppearance}
          tintColorClassName={props.disabled ? undefined : GLASS_TINT_CLASS_NAMES[variant]}
          className="size-12 items-center justify-center rounded-full"
          style={{ borderRadius: 9999, overflow: "hidden" }}
        >
          {symbol}
        </IconButtonGlass>
      </Pressable>
    );
  }

  return (
    <Pressable
      onPress={props.onPress}
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityRole="button"
      accessibilityState={{ disabled: Boolean(props.disabled), selected: props.selected }}
      className={cn(
        "size-12 items-center justify-center",
        props.disabled && variant !== "standard"
          ? "rounded-full bg-subtle-strong"
          : containerClassName,
      )}
    >
      {symbol}
    </Pressable>
  );
}
