import {
  flattenThemeColor,
  themeColorWithAlpha,
  type MobileThemeMode,
  type MobileThemeVariables,
} from "../lib/mobileTheme";

export interface WidgetPalette {
  background: string;
  foreground: string;
  secondary: string;
  track: string;
  danger: string;
}

export interface WidgetTheme {
  mode: MobileThemeMode;
  light: WidgetPalette;
  dark: WidgetPalette;
}

export function createWidgetTheme(
  mode: MobileThemeMode,
  palettes: Readonly<Record<"light" | "dark", MobileThemeVariables>>,
): WidgetTheme {
  const palette = (variables: MobileThemeVariables, scheme: "light" | "dark") => ({
    background: variables["--color-card"],
    foreground: variables["--color-foreground"],
    secondary: variables["--color-foreground-secondary"],
    // Keep unfilled tracks legible on dark/translucent widget surfaces.
    track: flattenThemeColor(
      themeColorWithAlpha(variables["--color-foreground"], scheme === "dark" ? 0.16 : 0.11),
      variables["--color-card"],
    ),
    danger: variables["--color-danger-foreground"],
  });
  return {
    mode,
    light: palette(palettes.light, "light"),
    dark: palette(palettes.dark, "dark"),
  };
}
