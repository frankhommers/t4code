import { GlassView } from "expo-glass-effect";
import { Pressable } from "react-native";
import { withUniwind } from "uniwind";

import { useAppearancePreferences } from "../../features/settings/appearance/AppearancePreferencesProvider";
import { cn } from "../../lib/cn";
import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../native/native-glass";
import { AppActivityIndicator } from "./AppActivityIndicator";
import { SymbolView, type AppSymbolName } from "./AppSymbol";
import { AppText } from "./AppText";

const ButtonGlass = withUniwind(GlassView, {
  style: { fromClassName: "className" },
  tintColor: { fromClassName: "tintColorClassName", styleProperty: "accentColor" },
});

export interface ButtonProps {
  readonly label: string;
  readonly accessibilityLabel?: string;
  readonly icon?: AppSymbolName;
  readonly onPress: () => void;
  readonly disabled?: boolean;
  readonly accessibilityHint?: string;
  readonly loading?: boolean;
  readonly tone?: "primary" | "secondary" | "danger" | "text" | "contrast";
  readonly fullWidth?: boolean;
  readonly size?: "default" | "compact";
}

const TONE_CLASS_NAMES = {
  contrast: ["bg-foreground", "text-screen"],
  primary: ["bg-primary", "text-primary-foreground"],
  secondary: ["bg-secondary", "text-secondary-foreground"],
  danger: ["bg-danger", "text-danger-foreground"],
  text: ["bg-transparent", "text-primary-text"],
} as const;

const GLASS_TINT_CLASS_NAMES = {
  contrast: "accent-foreground",
  primary: "accent-primary",
  secondary: undefined,
  danger: "accent-danger",
} as const;

export function Button(props: ButtonProps) {
  const tone = props.tone ?? "secondary";
  const [containerClassName, labelClassName] = TONE_CLASS_NAMES[tone];
  const disabled = Boolean(props.disabled || props.loading);
  const { themeAppearance } = useAppearancePreferences();
  const useGlass = NATIVE_LIQUID_GLASS_SUPPORTED && tone !== "text";
  const sizeClassName =
    props.size === "compact" ? "min-h-10 px-5" : "min-h-[44px] px-6 android:min-h-[48px]";
  const content = (
    <>
      {props.loading ? (
        <AppActivityIndicator colorClassName="accent-foreground-muted" />
      ) : props.icon ? (
        <SymbolView
          name={props.icon}
          size={18}
          tintColorClassName={
            disabled ? "accent-foreground-muted" : labelClassName.replace("text-", "accent-")
          }
        />
      ) : null}
      <AppText
        className={cn(
          "min-w-0 shrink text-center font-t3-medium",
          disabled ? "text-foreground-muted" : labelClassName,
        )}
      >
        {props.label}
      </AppText>
    </>
  );

  if (useGlass) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={props.accessibilityLabel ?? props.label}
        accessibilityHint={props.accessibilityHint}
        accessibilityState={{ disabled, busy: Boolean(props.loading) }}
        disabled={disabled}
        onPress={props.onPress}
        hitSlop={props.size === "compact" ? { top: 2, bottom: 2 } : undefined}
        className={cn(props.fullWidth ? "w-full" : "self-start", disabled && "opacity-55")}
      >
        <ButtonGlass
          glassEffectStyle="regular"
          isInteractive={!disabled}
          colorScheme={themeAppearance}
          tintColorClassName={disabled ? undefined : GLASS_TINT_CLASS_NAMES[tone]}
          className={cn(
            "flex-row items-center justify-center gap-2 rounded-full",
            sizeClassName,
            props.fullWidth && "w-full",
          )}
          style={{ borderRadius: 9999 }}
        >
          {content}
        </ButtonGlass>
      </Pressable>
    );
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      accessibilityHint={props.accessibilityHint}
      accessibilityState={{ disabled, busy: Boolean(props.loading) }}
      disabled={disabled}
      onPress={props.onPress}
      hitSlop={props.size === "compact" ? { top: 2, bottom: 2 } : undefined}
      className={cn(
        "flex-row items-center justify-center gap-2 rounded-full active:opacity-70",
        sizeClassName,
        props.fullWidth ? "w-full" : "self-start",
        disabled ? "bg-subtle-strong" : containerClassName,
      )}
    >
      {content}
    </Pressable>
  );
}
