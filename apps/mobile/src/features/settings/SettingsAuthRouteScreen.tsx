import { useAuth } from "@clerk/expo";
import {
  AuthView,
  type UserProfileCustomPage,
  UserProfileView,
} from "@clerk/expo/native-components";
import { useAtomValue } from "@effect/atom-react";
import { managedRelayAuthLoadStateAtom } from "@t3tools/client-runtime/relay";
import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { retryMobileClerkLoad } from "../cloud/clerkLoadRecovery";
import { cloudAccountService } from "../cloud/cloudAccountService";
import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { T3ConnectProfilePage } from "../cloud/T3ConnectProfilePage";

const USER_PROFILE_CUSTOM_PAGES = [
  {
    path: "t3-connect",
    label: "T4 Connect",
    icon: "globe",
    content: <T3ConnectProfilePage />,
  },
] satisfies UserProfileCustomPage[];

// Without cloud config the app has no entry point here and appLinking drops the deep link.
export function SettingsAuthRouteScreen() {
  return hasCloudPublicConfig() ? <ConfiguredSettingsAuthRouteScreen /> : null;
}

function ConfiguredSettingsAuthRouteScreen() {
  const gt = useGT();
  const { isLoaded, isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  const authLoadState = useAtomValue(managedRelayAuthLoadStateAtom);
  const navigation = useNavigation();
  const handleHostBack = () => navigation.goBack();
  // Once signed in, stay on the profile view so signing out pops back instead of
  // flashing the sign-in form.
  const [hasBeenSignedIn, setHasBeenSignedIn] = useState(isSignedIn === true);
  if (isSignedIn && !hasBeenSignedIn) setHasBeenSignedIn(true);
  const [slowLoading, setSlowLoading] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- surfaces a manual retry action if Clerk stays stuck in loading on a stalled socket
  useEffect(() => {
    if (isLoaded) return;
    const timer = setTimeout(() => {
      setSlowLoading(true);
    }, 8_000);
    return () => {
      clearTimeout(timer);
    };
  }, [isLoaded]);

  // Clerk reports sign-out only through its auth store (the native profile view
  // and the T3 Connect page can both sign out), so this follows that store.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pops the navigator when Clerk's auth store reports a sign-out from the profile view or Connect page
  useEffect(() => {
    if (hasBeenSignedIn && isLoaded && isSignedIn === false) {
      cloudAccountService.confirmExplicitSignOut();
      navigation.goBack();
    }
  }, [hasBeenSignedIn, isLoaded, isSignedIn, navigation]);

  return (
    <View collapsable={false} className="flex-1 overflow-hidden bg-sheet">
      {isLoaded ? (
        hasBeenSignedIn ? (
          <UserProfileView
            customPages={USER_PROFILE_CUSTOM_PAGES}
            isDismissible={false}
            onHostBack={handleHostBack}
          />
        ) : (
          <AuthView isDismissible={false} onHostBack={handleHostBack} />
        )
      ) : authLoadState === "error" || slowLoading ? (
        <View className="flex-1 items-center justify-center gap-4 px-6">
          <Text className="text-center text-sm text-foreground-muted">
            {gt`T4 Connect sign-in did not load. Check your connection, then try again.`}
          </Text>
          <Button
            label={gt`Retry T4 Connect`}
            icon="arrow.clockwise"
            onPress={() => {
              void retryMobileClerkLoad();
            }}
          />
        </View>
      ) : null}
    </View>
  );
}
