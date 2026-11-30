import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createClerkLoadRecovery,
  type ClerkAuthLoadState,
  type RecoverableClerkInstance,
} from "./clerkLoadRecovery.ts";

function createFakeClerk(initialStatus: string = "loading") {
  const listeners = new Set<(status: string) => void>();
  let status = initialStatus;
  let loaded = initialStatus === "ready" || initialStatus === "degraded";
  const reload = vi.fn<() => Promise<unknown>>();

  const emitStatus = (next: string) => {
    status = next;
    loaded = next === "ready" || next === "degraded";
    for (const listener of listeners) {
      listener(next);
    }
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

  return { clerk, emitStatus, reload, listenerCount: () => listeners.size };
}

describe("createClerkLoadRecovery", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("retries with exponential backoff after an error and stops once Clerk reaches ready", async () => {
    const { clerk, emitStatus, reload } = createFakeClerk("loading");
    const states: ClerkAuthLoadState[] = [];
    let attempt = 0;
    reload.mockImplementation(async () => {
      attempt += 1;
      if (attempt < 3) {
        throw new Error("DNS timeout");
      }
      emitStatus("ready");
    });

    const controller = createClerkLoadRecovery({
      clerk,
      onStateChange: (state) => states.push(state),
      initialDelayMs: 1_000,
      maxDelayMs: 8_000,
    });

    expect(states).toEqual(["loading"]);
    emitStatus("error");
    expect(states).toEqual(["loading", "error"]);
    expect(reload).toHaveBeenCalledTimes(0);

    // First retry after 1s -> fails
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(controller.getState()).toBe("error");

    // Second retry after 2s -> fails
    await vi.advanceTimersByTimeAsync(1_999);
    expect(reload).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(reload).toHaveBeenCalledTimes(2);

    // Third retry after 4s -> succeeds and transitions to ready
    await vi.advanceTimersByTimeAsync(4_000);
    expect(reload).toHaveBeenCalledTimes(3);
    expect(controller.getState()).toBe("ready");
    expect(states).toEqual(["loading", "error", "ready"]);

    // No further retries once ready
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reload).toHaveBeenCalledTimes(3);
    controller.dispose();
  });

  it("pauses retries while offline and immediately recovers on online wake", async () => {
    const { clerk, emitStatus, reload } = createFakeClerk("error");
    let online = false;
    reload.mockImplementation(async () => {
      emitStatus("ready");
    });

    const controller = createClerkLoadRecovery({
      clerk,
      isOnline: () => online,
      initialDelayMs: 1_000,
    });

    await vi.advanceTimersByTimeAsync(30_000);
    expect(reload).not.toHaveBeenCalled();

    online = true;
    await expect(controller.wake("online")).resolves.toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(controller.getState()).toBe("ready");
    controller.dispose();
  });

  it("dedupes concurrent wake calls and nudges a stuck loading state after the threshold", async () => {
    const { clerk, emitStatus, reload } = createFakeClerk("loading");
    let nowMs = 1_000;
    let resolveReload!: () => void;
    reload.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveReload = () => {
            emitStatus("ready");
            resolve();
          };
        }),
    );

    const controller = createClerkLoadRecovery({
      clerk,
      now: () => nowMs,
      stuckLoadingNudgeMs: 5_000,
    });

    // Too early to nudge while still loading
    await expect(controller.wake("online")).resolves.toBe(false);
    expect(reload).not.toHaveBeenCalled();

    // After threshold, network recovery nudges and dedupes concurrent manual retry
    nowMs = 7_000;
    const p1 = controller.wake("network-changed");
    const p2 = controller.retryNow();
    expect(reload).toHaveBeenCalledTimes(1);

    resolveReload();
    await expect(Promise.all([p1, p2])).resolves.toEqual([true, true]);
    controller.dispose();
  });

  it("unsubscribes and cancels timers on dispose", async () => {
    const { clerk, listenerCount, reload } = createFakeClerk("error");
    const controller = createClerkLoadRecovery({ clerk, initialDelayMs: 1_000 });
    expect(listenerCount()).toBe(1);

    controller.dispose();
    expect(listenerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reload).not.toHaveBeenCalled();
  });

  it("skips scheduled backoff and non-manual wakeups while offline, and pauses on non-retryable 403 errors", async () => {
    let online = true;
    const { clerk, emitStatus, reload } = createFakeClerk("error");
    const controller = createClerkLoadRecovery({
      clerk,
      isOnline: () => online,
      initialDelayMs: 1_000,
    });

    // Go offline after backoff timer is scheduled: timer tick and foreground wake must not fire.
    online = false;
    await expect(controller.wake("foreground")).resolves.toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(reload).not.toHaveBeenCalled();

    // Return online and hit a permanent 403 unsupported_app_version error: stop automatic backoff.
    online = true;
    reload.mockRejectedValueOnce({ status: 403, errors: [{ code: "unsupported_app_version" }] });
    await expect(controller.wake("online")).resolves.toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    await expect(controller.wake("foreground")).resolves.toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);

    // Explicit manual retry still works and clears the pause on recovery.
    reload.mockImplementationOnce(async () => {
      emitStatus("ready");
    });
    await expect(controller.retryNow()).resolves.toBe(true);
    expect(controller.getState()).toBe("ready");
    controller.dispose();
  });
});
