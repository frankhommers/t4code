import { describe, expect, it, vi } from "vite-plus/test";

import { registerClerkLoadRetryHandler, retryClerkLoad } from "./clerkLoadFailure";

describe("clerkLoadFailure", () => {
  it("invokes the registered in-place retry handler instead of reloading the window", () => {
    const handler = vi.fn();
    const unregister = registerClerkLoadRetryHandler(handler);
    try {
      retryClerkLoad();
      expect(handler).toHaveBeenCalledTimes(1);
    } finally {
      unregister();
    }
  });

  it("ignores stale unregister calls after a newer handler replaces an older one", () => {
    const first = vi.fn();
    const second = vi.fn();
    const unregisterFirst = registerClerkLoadRetryHandler(first);
    const unregisterSecond = registerClerkLoadRetryHandler(second);
    try {
      unregisterFirst();
      retryClerkLoad();
      expect(first).not.toHaveBeenCalled();
      expect(second).toHaveBeenCalledTimes(1);
    } finally {
      unregisterSecond();
    }
  });
});
