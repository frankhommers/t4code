import { ClerkProvider, useClerk } from "@clerk/react";
import { setManagedRelayAuthLoadState } from "@t3tools/client-runtime/relay";
import { useEffect, type ReactNode } from "react";

import { ManagedRelayAuthProvider } from "../../cloud/managedAuth";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { clerkAppearance } from "./clerkAppearance";

function BrowserClerkLoadStateSync({ children }: { readonly children: ReactNode }) {
  const clerk = useClerk();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- syncs Clerk's external status into client-runtime so connection diagnostics distinguish load failure from initial loading
  useEffect(() => {
    const sync = (status: string) => {
      if (status === "ready" || status === "degraded") {
        setManagedRelayAuthLoadState(appAtomRegistry, "ready");
      } else if (status === "error") {
        setManagedRelayAuthLoadState(appAtomRegistry, "error");
      } else {
        setManagedRelayAuthLoadState(appAtomRegistry, "loading");
      }
    };
    sync(clerk.status);
    clerk.on("status", sync);
    return () => {
      clerk.off("status", sync);
    };
  }, [clerk]);
  return children;
}

/** Lazy-load Clerk so cloudless local mode never downloads it. */
export default function BrowserManagedAuthShell({
  publishableKey,
  children,
}: {
  readonly publishableKey: string;
  readonly children: ReactNode;
}) {
  return (
    <ClerkProvider appearance={clerkAppearance} publishableKey={publishableKey}>
      <BrowserClerkLoadStateSync>
        <ManagedRelayAuthProvider>{children}</ManagedRelayAuthProvider>
      </BrowserClerkLoadStateSync>
    </ClerkProvider>
  );
}
