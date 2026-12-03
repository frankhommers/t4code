import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";

export type AppIconName = null | "AppIconBlack" | "AppIconNightly" | "AppIconLight";

export interface AlternateAppIconState {
  readonly supported: boolean;
  readonly iconName: AppIconName;
}

interface NativeAppIconControlsModule {
  readonly getAlternateIconState?: () => Promise<{
    readonly supported?: boolean;
    readonly iconName?: string | null;
  }>;
  readonly setAlternateIconName?: (name: string | null) => Promise<void>;
}

const nativeControls = requireOptionalNativeModule<NativeAppIconControlsModule>("T3NativeControls");

function normalizeIconName(name: string | null | undefined): AppIconName {
  switch (name) {
    case "AppIconBlack":
    case "AppIconNightly":
    case "AppIconLight":
      return name;
    default:
      return null;
  }
}

export function isAlternateAppIconApiAvailable(): boolean {
  return (
    Platform.OS === "ios" &&
    typeof nativeControls?.getAlternateIconState === "function" &&
    typeof nativeControls?.setAlternateIconName === "function"
  );
}

export async function getAlternateAppIconState(): Promise<AlternateAppIconState> {
  if (!isAlternateAppIconApiAvailable() || !nativeControls?.getAlternateIconState) {
    return { supported: false, iconName: null };
  }
  try {
    const result = await nativeControls.getAlternateIconState();
    return {
      supported: result?.supported === true,
      iconName: normalizeIconName(result?.iconName),
    };
  } catch {
    return { supported: false, iconName: null };
  }
}

export async function setAlternateAppIcon(name: AppIconName): Promise<void> {
  if (!isAlternateAppIconApiAvailable() || !nativeControls?.setAlternateIconName) {
    throw new Error("Alternate app icons are not available in this build.");
  }
  await nativeControls.setAlternateIconName(name);
}
