import {
  managedRelayAuthLoadStateAtom,
  type RecoverableClerkInstance,
} from "@t3tools/client-runtime/relay";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../../state/atom-registry";

const mocks = vi.hoisted(() => ({
  networkListeners: new Set<
    (state: { isConnected?: boolean; isInternetReachable?: boolean | null; type?: string }) => void
  >(),
  appStateListeners: new Set<(state: string) => void>(),
  networkState: { isConnected: false, isInternetReachable: false, type: "NONE" } as {
    isConnected?: boolean;
    isInternetReachable?: boolean | null;
    type?: string;
  },
  getNetworkStateImpl: null as
    | null
    | (() => Promise<{
        isConnected?: boolean;
        isInternetReachable?: boolean | null;
        type?: string;
      }>),
}));

vi.mock("expo-network", () => ({
  getNetworkStateAsync: vi.fn(() =>
    mocks.getNetworkStateImpl ? mocks.getNetworkStateImpl() : Promise.resolve(mocks.networkState),
  ),
  addNetworkStateListener: vi.fn(
    (
      listener: (state: {
        isConnected?: boolean;
        isInternetReachable?: boolean | null;
        type?: string;
      }) => void,
    ) => {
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
    currentState: "active",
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
  mocks.networkState = { isConnected: false, isInternetReachable: false, type: "NONE" };
  mocks.getNetworkStateImpl = null;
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

  it("ignores stale offline getNetworkStateAsync snapshots that resolve after a live online event", async () => {
    vi.useFakeTimers();
    try {
      let resolveInitialSample!: (state: {
        isConnected?: boolean;
        isInternetReachable?: boolean;
        type?: string;
      }) => void;
      mocks.getNetworkStateImpl = () =>
        new Promise((resolve) => {
          resolveInitialSample = resolve;
        });

      const { clerk, emitStatus, reload } = fakeClerk("error");
      let calls = 0;
      reload.mockImplementation(async () => {
        calls += 1;
        if (calls === 1) throw new Error("transient DNS blip");
        emitStatus("ready");
      });

      const detach = attachMobileClerkLoadRecovery(clerk);
      try {
        // Live online event fires BEFORE the initial NWPathMonitor snapshot finishes.
        for (const listener of mocks.networkListeners) {
          listener({ isConnected: true, isInternetReachable: true, type: "WIFI" });
        }
        // Stale offline snapshot resolves afterward and must be discarded.
        resolveInitialSample({ isConnected: false, isInternetReachable: false, type: "NONE" });
        await Promise.resolve();
        await Promise.resolve();

        expect(reload).toHaveBeenCalledTimes(1);
        expect(appAtomRegistry.get(managedRelayAuthLoadStateAtom)).toBe("error");

        // Backoff timer must still run because the live online state was preserved.
        await vi.advanceTimersByTimeAsync(4_000);
        expect(reload).toHaveBeenCalledTimes(2);
        expect(appAtomRegistry.get(managedRelayAuthLoadStateAtom)).toBe("ready");
      } finally {
        detach();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("removes previous Network and AppState listeners when re-attached", () => {
    const first = fakeClerk("error");
    const second = fakeClerk("error");

    attachMobileClerkLoadRecovery(first.clerk);
    expect(mocks.networkListeners.size).toBe(1);
    expect(mocks.appStateListeners.size).toBe(1);

    const detachSecond = attachMobileClerkLoadRecovery(second.clerk);
    try {
      expect(mocks.networkListeners.size).toBe(1);
      expect(mocks.appStateListeners.size).toBe(1);
    } finally {
      detachSecond();
    }
    expect(mocks.networkListeners.size).toBe(0);
    expect(mocks.appStateListeners.size).toBe(0);
  });
});
