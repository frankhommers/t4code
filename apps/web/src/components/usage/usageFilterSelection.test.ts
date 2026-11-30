import { describe, expect, it } from "vite-plus/test";

import {
  toggleAllCapableFilterSelection,
  toggleUsageHiddenProviders,
} from "./usageFilterSelection";

const PROVIDERS = ["codex", "claude", "cursor", "antigravity"] as const;

describe("toggleAllCapableFilterSelection", () => {
  it("selects only the clicked item when transitioning out of All", () => {
    const next = toggleAllCapableFilterSelection(null, PROVIDERS, "codex");
    expect([...(next ?? [])]).toEqual(["codex"]);
  });

  it("supports multi-selecting additional items and removing them", () => {
    const first = toggleAllCapableFilterSelection(null, PROVIDERS, "codex");
    const second = toggleAllCapableFilterSelection(first, PROVIDERS, "claude");
    expect([...(second ?? [])]).toEqual(["codex", "claude"]);

    const removed = toggleAllCapableFilterSelection(second, PROVIDERS, "codex");
    expect([...(removed ?? [])]).toEqual(["claude"]);
  });

  it("resets back to All when unchecking the last selected item or selecting all items", () => {
    const single = toggleAllCapableFilterSelection(null, PROVIDERS, "codex");
    expect(toggleAllCapableFilterSelection(single, PROVIDERS, "codex")).toBeNull();

    const three = new Set<(typeof PROVIDERS)[number]>(["codex", "claude", "cursor"]);
    expect(toggleAllCapableFilterSelection(three, PROVIDERS, "antigravity")).toBeNull();
  });

  it("keeps All when there is only one available item", () => {
    expect(toggleAllCapableFilterSelection(null, ["only"], "only")).toBeNull();
  });
});

describe("toggleUsageHiddenProviders", () => {
  it("selects only one provider from All, then adds another, then resets to All when unchecked", () => {
    const onlyCodex = toggleUsageHiddenProviders(
      new Set<(typeof PROVIDERS)[number]>(),
      PROVIDERS,
      "codex",
    );
    expect(onlyCodex).toEqual(["claude", "cursor", "antigravity"]);

    const codexAndClaude = toggleUsageHiddenProviders(new Set(onlyCodex), PROVIDERS, "claude");
    expect(codexAndClaude).toEqual(["cursor", "antigravity"]);

    const onlyClaude = toggleUsageHiddenProviders(new Set(codexAndClaude), PROVIDERS, "codex");
    expect(onlyClaude).toEqual(["codex", "cursor", "antigravity"]);

    const backToAll = toggleUsageHiddenProviders(new Set(onlyClaude), PROVIDERS, "claude");
    expect(backToAll).toEqual([]);
  });
});
