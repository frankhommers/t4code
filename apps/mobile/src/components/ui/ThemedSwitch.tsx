import { Platform, Switch } from "react-native";

import { NATIVE_LIQUID_GLASS_SUPPORTED } from "../../native/native-glass";
import { NativeSwitch } from "./NativeSwitch";
import type { ThemedSwitchProps } from "./NativeSwitch.types";

export type { ThemedSwitchProps } from "./NativeSwitch.types";

export function ThemedSwitch(props: ThemedSwitchProps) {
  if (Platform.OS === "android") {
    return <NativeSwitch {...props} />;
  }

  return (
    <Switch
      {...props}
      // RN paints ios_backgroundColor onto a borderRadius: 16 host behind iOS 26's Liquid Glass UISwitch.
      ios_backgroundColorClassName={
        NATIVE_LIQUID_GLASS_SUPPORTED ? undefined : "accent-switch-inactive-track"
      }
      trackColorOffClassName="accent-switch-inactive-track"
      trackColorOnClassName="accent-switch-active-track"
    />
  );
}
