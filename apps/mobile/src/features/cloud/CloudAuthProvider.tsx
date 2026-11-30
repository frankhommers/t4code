import { ClerkProvider, getClerkInstance } from "@clerk/expo";
import { tokenCache } from "@clerk/expo/token-cache";
import { type RecoverableClerkInstance } from "@t3tools/client-runtime/relay";
import type { ReactNode } from "react";

import { attachMobileClerkLoadRecovery } from "./clerkLoadRecovery";
import { cloudAccountService, deactivateCloudRelayAccount } from "./cloudAccountService";
import { resolveCloudPublicConfig } from "./publicConfig";

const cloudConfig = resolveCloudPublicConfig();
// Build-time constant: null when this build has no cloud config.
const publishableKey = cloudConfig.relay.url ? cloudConfig.clerk.publishableKey : null;

if (publishableKey) {
  // The same native singleton ClerkProvider renders with, so the service
  // observes it for the app's lifetime without a React subscription.
  const clerk = getClerkInstance({ publishableKey });
  cloudAccountService.attach(clerk);
  attachMobileClerkLoadRecovery(clerk as unknown as RecoverableClerkInstance);
} else {
  // Without cloud config no account can ever activate, so drop anything a
  // previous build with cloud enabled left registered.
  deactivateCloudRelayAccount();
}

export function CloudAuthProvider(props: { readonly children: ReactNode }) {
  if (!publishableKey) {
    return props.children;
  }

  return (
    <ClerkProvider
      publishableKey={publishableKey}
      tokenCache={tokenCache}
      experimental={{ rethrowOfflineNetworkErrors: true }}
    >
      {props.children}
    </ClerkProvider>
  );
}
