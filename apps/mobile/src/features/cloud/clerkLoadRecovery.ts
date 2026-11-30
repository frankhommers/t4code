import {
  createClerkLoadRecovery,
  type ClerkLoadRecoveryController,
  type RecoverableClerkInstance,
  setManagedRelayAuthLoadState,
} from "@t3tools/client-runtime/relay";
import * as Network from "expo-network";
import { AppState, type AppStateStatus } from "react-native";

import { appAtomRegistry } from "../../state/atom-registry";

const INITIAL_BOOTSTRAP_REQUEST_TIMEOUT_MS = 15_000;

interface MobileClerkHooks extends RecoverableClerkInstance {
  readonly __internal_onBeforeRequest?: (
    callback: (requestInit: { signal?: AbortSignal | null }) => void | Promise<void>,
  ) => void;
  readonly __internal_onAfterResponse?: (
    callback: (requestInit: object, response?: Response) => void | Promise<void>,
  ) => void;
}

const timeoutHookedClerks = new WeakSet<object>();

let activeRecovery: ClerkLoadRecoveryController | null = null;
let activeDetach: (() => void) | null = null;

function installInitialBootstrapTimeout(clerk: MobileClerkHooks): void {
  if (
    timeoutHookedClerks.has(clerk) ||
    typeof clerk.__internal_onBeforeRequest !== "function" ||
    typeof AbortController === "undefined"
  ) {
    return;
  }
  timeoutHookedClerks.add(clerk);
  const timers = new WeakMap<object, ReturnType<typeof setTimeout>>();

  clerk.__internal_onBeforeRequest((requestInit) => {
    if (clerk.loaded || requestInit.signal) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      timers.delete(requestInit);
      controller.abort();
    }, INITIAL_BOOTSTRAP_REQUEST_TIMEOUT_MS);
    timers.set(requestInit, timer);
    requestInit.signal = controller.signal;
  });

  clerk.__internal_onAfterResponse?.((requestInit) => {
    const timer = timers.get(requestInit);
    if (timer !== undefined) {
      clearTimeout(timer);
      timers.delete(requestInit);
    }
  });
}

function isNetworkStateOnline(state: Network.NetworkState): boolean {
  return state.isConnected !== false && state.isInternetReachable !== false;
}

/**
 * Attaches automatic Clerk startup-failure recovery on iOS/Android:
 * retries with exponential backoff while online in the foreground, and wakes immediately
 * on network recovery, Wi-Fi/cellular path changes, or returning to foreground.
 */
export function attachMobileClerkLoadRecovery(clerk: RecoverableClerkInstance): () => void {
  activeDetach?.();
  installInitialBootstrapTimeout(clerk as MobileClerkHooks);

  let online = true;
  let inForeground = AppState.currentState !== "background";
  let seenConnectedState = false;
  let previousNetworkType: Network.NetworkStateType | undefined;
  let previousInternetReachable: boolean | null | undefined;
  let networkEventSeq = 0;

  const controller = createClerkLoadRecovery({
    clerk,
    isOnline: () => online && inForeground,
    onStateChange: (state) => {
      setManagedRelayAuthLoadState(appAtomRegistry, state);
    },
  });
  activeRecovery = controller;

  const applyNetworkState = (
    state: Network.NetworkState,
    options: { readonly fromEvent: boolean; readonly wakeOnForeground?: boolean },
  ) => {
    const isConnected = isNetworkStateOnline(state);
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

    if (!inForeground) return;
    if (options.wakeOnForeground) {
      void controller.wake("foreground");
    } else if (wasOffline || becameReachable || (options.fromEvent && firstConnectedSignal)) {
      void controller.wake("online");
    } else if (typeChanged) {
      void controller.wake("network-changed");
    } else if (!options.fromEvent && controller.getState() === "error") {
      void controller.wake("online");
    }
  };

  // Subscribe before sampling so an older async NWPathMonitor snapshot cannot overwrite a live event.
  const networkSubscription = Network.addNetworkStateListener((state) => {
    networkEventSeq += 1;
    applyNetworkState(state, { fromEvent: true });
  });

  const sampleNetworkState = (wakeOnForeground: boolean) => {
    const sampleSeq = networkEventSeq;
    void Network.getNetworkStateAsync()
      .then((state) => {
        if (activeRecovery !== controller || networkEventSeq !== sampleSeq) return;
        applyNetworkState(state, { fromEvent: false, wakeOnForeground });
      })
      .catch(() => {
        if (wakeOnForeground && activeRecovery === controller && inForeground) {
          void controller.wake("foreground");
        }
      });
  };

  sampleNetworkState(false);

  const appStateSubscription = AppState.addEventListener("change", (nextState: AppStateStatus) => {
    inForeground = nextState !== "background";
    if (nextState !== "active") return;
    sampleNetworkState(true);
  });

  const detach = () => {
    networkSubscription.remove();
    appStateSubscription.remove();
    controller.dispose();
    if (activeRecovery === controller) {
      activeRecovery = null;
    }
    if (activeDetach === detach) {
      activeDetach = null;
    }
  };
  activeDetach = detach;
  return detach;
}

export function retryMobileClerkLoad(): Promise<boolean> {
  return activeRecovery ? activeRecovery.retryNow() : Promise.resolve(false);
}
