import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  clearLastSettingsPath,
  DEFAULT_SETTINGS_PATH,
  LAST_SETTINGS_PATH_STORAGE_KEY,
  normalizeRememberedSettingsPath,
  readLastSettingsPath,
  rememberLastSettingsPath,
} from "./lastSettingsSection";

function installMemoryStorage() {
  const map = new Map<string, string>();
  const storage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
    clear: () => {
      map.clear();
    },
  };
  Object.defineProperty(globalThis, "window", {
    value: { localStorage: storage },
    configurable: true,
    writable: true,
  });
  return map;
}

describe("lastSettingsSection", () => {
  afterEach(() => {
    clearLastSettingsPath();
  });

  it("normalizes canonical, trailing-slash, moved, and detail settings paths", () => {
    expect(normalizeRememberedSettingsPath("/settings/connections")).toBe("/settings/connections");
    expect(normalizeRememberedSettingsPath("/settings/connections/")).toBe("/settings/connections");
    expect(normalizeRememberedSettingsPath("/settings/integrations")).toBe("/settings/browser");
    expect(normalizeRememberedSettingsPath("/settings/open-source-licenses")).toBe(
      "/settings/about",
    );
    expect(normalizeRememberedSettingsPath("/settings")).toBeNull();
    expect(normalizeRememberedSettingsPath("/settings/does-not-exist")).toBeNull();
    expect(normalizeRememberedSettingsPath("/board")).toBeNull();
  });

  it("gates desktop-only snap-shot path to desktop clients", () => {
    expect(normalizeRememberedSettingsPath("/settings/snap-shot", { desktop: false })).toBeNull();
    expect(normalizeRememberedSettingsPath("/settings/snap-shot", { desktop: true })).toBe(
      "/settings/snap-shot",
    );
  });

  it("persists and restores the last visited settings section with safe fallback", () => {
    const store = installMemoryStorage();
    expect(readLastSettingsPath()).toBe(DEFAULT_SETTINGS_PATH);

    rememberLastSettingsPath("/settings/connections");
    expect(store.get(LAST_SETTINGS_PATH_STORAGE_KEY)).toBe("/settings/connections");
    expect(readLastSettingsPath()).toBe("/settings/connections");

    // Corrupted or obsolete stored values fall back cleanly to General.
    store.set(LAST_SETTINGS_PATH_STORAGE_KEY, "/settings/removed-section");
    expect(readLastSettingsPath()).toBe(DEFAULT_SETTINGS_PATH);

    // Moved legacy values stored from older builds follow their redirect target.
    store.set(LAST_SETTINGS_PATH_STORAGE_KEY, "/settings/integrations");
    expect(readLastSettingsPath()).toBe("/settings/browser");
  });
});
