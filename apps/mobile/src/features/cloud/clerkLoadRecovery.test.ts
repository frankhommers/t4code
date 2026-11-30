import {
  managedRelayAuthLoadStateAtom,
  type RecoverableClerkInstance,
} from "@t3tools/client-runtime/relay";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../../state/atom-registry";

const mocks = vi.hoisted(() => ({
  networkListeners: new Set<(state: { isConnected?: boolean; type?: string }) => void>(),
  appStateListeners: new Set<(state: string) => void>(),
  networkState: { isConnected: false, type: "NONE" } as { isConnected?: boolean; type?: string },
}));

vi.mock("expo-network", () => ({
  getNetworkStateAsync: vi.fn(async () => mocks.networkState),
  addNetworkStateListener: vi.fn(
    (listener: (state: { isConnected?: boolean; type?: string }) => void) => {
      mocks.networkListeners.add(listener);
      return {
        remove: () => {
          mocks.networkListeners.delete(listener);
        },
      };
    },
  ),
}));

vi.mock("react-native", () => ({
  AppState: {
    addEventListener: vi.fn((_event: string, listener: (state: string) => void) => {
      mocks.appStateListeners.add(listener);
      return {
        remove: () => {
          mocks.appStateListeners.delete(listener);
        },
      };
    }),
  },
}));

import { attachMobileClerkLoadRecovery, retryMobileClerkLoad } from "./clerkLoadRecovery";

function fakeClerk(initialStatus: string = "error") {
  const listeners = new Set<(status: string) => void>();
  let status = initialStatus;
  let loaded = initialStatus === "ready";
  const reload = vi.fn<() => Promise<unknown>>();
  const emitStatus = (next: string) => {
    status = next;
    loaded = next === "ready";
    for (const listener of listeners) listener(next);
  };
  const clerk: RecoverableClerkInstance = {
    get status() {
      return status;
    },
    get loaded() {
      return loaded;
    },
    on(_event, listener, options) {
      listeners.add(listener);
      if (options?.notify) listener(status);
    },
    off(_event, listener) {
      listeners.delete(listener);
    },
    __internal_reloadInitialResources: reload,
  };
  return { clerk, emitStatus, reload };
}

afterEach(() => {
  mocks.networkListeners.clear();
  mocks.appStateListeners.clear();
  mocks.networkState = { isConnected: false, type: "NONE" };
  vi.clearAllMocks();
});

describe("attachMobileClerkLoadRecovery", () => {
  it("recovers automatically when mobile connectivity returns or the app returns to foreground", async () => {
    const { clerk, emitStatus, reload } = fakeClerk("error");
    reload.mockImplementation(async () => {
      emitStatus("ready");
    });

    const detach = attachMobileClerkLoadRecovery(clerk);
    try {
      expect(appAtomRegistry.get(managedRelayAuthLoadStateAtom)).toBe("error");

      // Simulate connectivity returning on iOS (Wi-Fi connected)
      mocks.networkState = { isConnected: true, type: "WIFI" };
      for (const listener of mocks.networkListeners) {
        listener(mocks.networkState);
      }

      await vi.waitFor(() => {
        expect(reload).toHaveBeenCalledTimes(1);
        expect(appAtomRegistry.get(managedRelayAuthLoadStateAtom)).toBe("ready");
      });
    } finally {
      detach();
    }
  });

  it("retries immediately on foreground return and manual retryMobileClerkLoad", async () => {
    const { clerk, emitStatus, reload } = fakeClerk("error");
    let calls = 0;
    reload.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) throw new Error("TLS failed");
      emitStatus("ready");
    });

    mocks.networkState = { isConnected: true, type: "CELLULAR" };
    const detach = attachMobileClerkLoadRecovery(clerk);
    try {
      for (const listener of mocks.appStateListeners) {
        listener("active");
      }
      await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
      expect(appAtomRegistry.get(managedRelayAuthLoadStateAtom)).toBe("error");

      await expect(retryMobileClerkLoad()).resolves.toBe(true);
      expect(appAtomRegistry.get(managedRelayAuthLoadStateAtom)).toBe("ready");
    } finally {
      detach();
    }
  });
});
