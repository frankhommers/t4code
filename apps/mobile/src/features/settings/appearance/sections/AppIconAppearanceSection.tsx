import { Image } from "expo-image";
import { msg, useGT, useMessages, type Msg } from "gt-react-native";
import { useEffect, useState } from "react";
import { Platform, Pressable, View } from "react-native";

import { SymbolView } from "../../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../../components/ui/AppText";
import * as Dialog from "../../../../components/ui/Dialog";
import { cn } from "../../../../lib/cn";
import {
  getAlternateAppIconState,
  isAlternateAppIconApiAvailable,
  setAlternateAppIcon,
  type AppIconName,
} from "../../../../native/native-app-icon";
import { SettingsSection } from "../../components/SettingsSection";

const BLUEPRINT_ICON = require("../../../../../assets/app-icons/blueprint.png");
const BLACK_ICON = require("../../../../../assets/app-icons/black.png");
const NIGHTLY_ICON = require("../../../../../assets/app-icons/nightly.png");
const LIGHT_ICON = require("../../../../../assets/app-icons/light.png");

const APP_ICON_OPTIONS: ReadonlyArray<{
  readonly name: AppIconName;
  readonly label: string | Msg;
  readonly preview: number;
}> = [
  { name: null, label: msg("Blueprint"), preview: BLUEPRINT_ICON },
  { name: "AppIconBlack", label: msg("Obsidian"), preview: BLACK_ICON },
  { name: "AppIconNightly", label: msg("Nightly"), preview: NIGHTLY_ICON },
  { name: "AppIconLight", label: msg("Light"), preview: LIGHT_ICON },
];

export function AppIconAppearanceSection() {
  const gt = useGT();
  const m = useMessages();
  const [supported, setSupported] = useState(false);
  const [currentIcon, setCurrentIcon] = useState<AppIconName>(null);
  const [pendingIcon, setPendingIcon] = useState<AppIconName | undefined>(undefined);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the current native iOS alternate app icon state once on mount
  useEffect(() => {
    if (Platform.OS !== "ios" || !isAlternateAppIconApiAvailable()) return;
    let active = true;
    void getAlternateAppIconState().then((state) => {
      if (!active) return;
      setSupported(state.supported);
      setCurrentIcon(state.iconName);
    });
    return () => {
      active = false;
    };
  }, []);

  if (Platform.OS !== "ios" || !supported) {
    return null;
  }

  const handleSelectIcon = (nextName: AppIconName) => {
    if (pendingIcon !== undefined || nextName === currentIcon) return;
    setPendingIcon(nextName);
    void setAlternateAppIcon(nextName)
      .then(() => {
        setCurrentIcon(nextName);
        setPendingIcon(undefined);
      })
      .catch((error: unknown) => {
        const detail = error instanceof Error ? error.message : gt`Try again.`;
        setPendingIcon(undefined);
        Dialog.alert(gt`Could not change app icon`, detail);
      });
  };

  return (
    <SettingsSection title={gt`App icon`}>
      <View className="flex-row items-start justify-between gap-2 px-3 py-3.5">
        {APP_ICON_OPTIONS.map((option) => {
          const selected = currentIcon === option.name;
          const busy = pendingIcon !== undefined;
          const label = m(option.label);
          return (
            <Pressable
              key={option.name ?? "default"}
              accessibilityRole="radio"
              accessibilityLabel={label}
              accessibilityState={{ selected, disabled: busy }}
              disabled={busy}
              onPress={() => void handleSelectIcon(option.name)}
              className="flex-1 items-center gap-2 active:opacity-75 disabled:opacity-60"
            >
              <View className="relative">
                <View
                  className={cn(
                    "rounded-[18px] p-[2.5px] border-2",
                    selected ? "border-foreground" : "border-transparent",
                  )}
                >
                  <Image
                    source={option.preview}
                    style={{ width: 58, height: 58, borderRadius: 14 }}
                    contentFit="cover"
                  />
                </View>
                {selected ? (
                  <View className="absolute -bottom-1 -right-1 h-5 w-5 items-center justify-center rounded-full border-2 border-card bg-foreground">
                    <SymbolView
                      name="checkmark"
                      size={9}
                      weight="bold"
                      tintColorClassName="accent-screen"
                      type="monochrome"
                    />
                  </View>
                ) : null}
              </View>
              <Text
                numberOfLines={1}
                className={cn(
                  "text-center text-xs",
                  selected ? "font-t3-medium text-foreground" : "font-sans text-foreground-muted",
                )}
              >
                {label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </SettingsSection>
  );
}
