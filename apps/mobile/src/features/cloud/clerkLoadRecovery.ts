import {
  createClerkLoadRecovery,
  type ClerkLoadRecoveryController,
  type RecoverableClerkInstance,
  setManagedRelayAuthLoadState,
} from "@t3tools/client-runtime/relay";
import * as Network from "expo-network";
import { AppState, type AppStateStatus } from "react-native";

import { appAtomRegistry } from "../../state/atom-registry";

let activeRecovery: ClerkLoadRecoveryController | null = null;

/**
 * Attaches automatic Clerk startup-failure recovery on iOS/Android:
 * retries with exponential backoff while online and wakes immediately on
 * network recovery, Wi-Fi/cellular path changes, or returning to foreground.
 */
export function attachMobileClerkLoadRecovery(clerk: RecoverableClerkInstance): () => void {
  activeRecovery?.dispose();

  let online = true;
  let seenConnectedState = false;
  let previousNetworkType: Network.NetworkStateType | undefined;
  let previousInternetReachable: boolean | null | undefined;

  const controller = createClerkLoadRecovery({
    clerk,
    isOnline: () => online,
    onStateChange: (state) => {
      setManagedRelayAuthLoadState(appAtomRegistry, state);
    },
  });
  activeRecovery = controller;

  const handleNetworkState = (state: Network.NetworkState) => {
    const isConnected = state.isConnected !== false && state.isInternetReachable !== false;
    const wasOffline = !online;
    online = isConnected;
    if (!isConnected) {
      if (state.isInternetReachable !== undefined) {
        previousInternetReachable = state.isInternetReachable;
      }
      return;
    }
    const typeChanged =
      previousNetworkType !== undefined &&
      state.type !== undefined &&
      state.type !== previousNetworkType;
    const becameReachable =
      previousInternetReachable === false && state.isInternetReachable === true;
    const firstConnectedSignal = !seenConnectedState;
    seenConnectedState = true;
    if (state.type !== undefined) {
      previousNetworkType = state.type;
    }
    if (state.isInternetReachable !== undefined) {
      previousInternetReachable = state.isInternetReachable;
    }
    if (wasOffline || firstConnectedSignal || becameReachable) {
      void controller.wake("online");
    } else if (typeChanged) {
      void controller.wake("network-changed");
    }
  };

  void Network.getNetworkStateAsync()
    .then((state) => {
      if (activeRecovery !== controller) return;
      const isConnected = state.isConnected !== false && state.isInternetReachable !== false;
      online = isConnected;
      if (state.isInternetReachable !== undefined) {
        previousInternetReachable = state.isInternetReachable;
      }
      if (isConnected) {
        seenConnectedState = true;
        if (state.type !== undefined) {
          previousNetworkType = state.type;
        }
        if (controller.getState() === "error") {
          void controller.wake("online");
        }
      }
    })
    .catch(() => undefined);

  const networkSubscription = Network.addNetworkStateListener(handleNetworkState);
  const appStateSubscription = AppState.addEventListener("change", (nextState: AppStateStatus) => {
    if (nextState !== "active") return;
    void Network.getNetworkStateAsync()
      .then((state) => {
        if (activeRecovery !== controller) return;
        online = state.isConnected !== false && state.isInternetReachable !== false;
        if (online) {
          void controller.wake("foreground");
        }
      })
      .catch(() => {
        if (activeRecovery === controller) {
          void controller.wake("foreground");
        }
      });
  });

  return () => {
    networkSubscription.remove();
    appStateSubscription.remove();
    controller.dispose();
    if (activeRecovery === controller) {
      activeRecovery = null;
    }
  };
}

export function retryMobileClerkLoad(): Promise<boolean> {
  return activeRecovery ? activeRecovery.retryNow() : Promise.resolve(false);
}
