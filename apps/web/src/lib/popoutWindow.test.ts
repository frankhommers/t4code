import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  buildPopoutThreadUrl,
  canOpenThreadInSeparateWindow,
  isPopoutChatWindow,
  openThreadInSeparateWindow,
  setPopoutChatWindowForTesting,
} from "./popoutWindow";

describe("popoutWindow", () => {
  afterEach(() => {
    setPopoutChatWindowForTesting(null);
    vi.restoreAllMocks();
  });

  it("builds a popout thread URL with window=chat query param", () => {
    const url = buildPopoutThreadUrl({
      environmentId: EnvironmentId.make("env:work"),
      threadId: ThreadId.make("thread:123"),
    });
    expect(url).toContain("/env%3Awork/thread%3A123?window=chat");
  });

  it("suppresses nested popout affordance when already inside a popout chat window", () => {
    setPopoutChatWindowForTesting(false);
    expect(isPopoutChatWindow()).toBe(false);
    expect(canOpenThreadInSeparateWindow()).toBe(true);

    setPopoutChatWindowForTesting(true);
    expect(isPopoutChatWindow()).toBe(true);
    expect(canOpenThreadInSeparateWindow()).toBe(false);
  });

  it("uses desktopBridge.openThreadWindow when running in Electron", async () => {
    const openThreadWindow = vi.fn(async () => undefined);
    const originalWindow = globalThis.window;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        location: { origin: "t3code://app", search: "", hash: "" },
        desktopBridge: { openThreadWindow },
      },
    });
    try {
      const opened = await openThreadInSeparateWindow(
        {
          environmentId: EnvironmentId.make("env:work"),
          threadId: ThreadId.make("thread:abc"),
        },
        { title: "CSP | 培训项目" },
      );
      expect(opened).toBe(true);
      expect(openThreadWindow).toHaveBeenCalledWith({
        environmentId: "env:work",
        threadId: "thread:abc",
        title: "CSP | 培训项目",
      });
    } finally {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: originalWindow,
      });
    }
  });
});
