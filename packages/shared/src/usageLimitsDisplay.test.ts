import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, type ServerProviderUsageWindow } from "@t3tools/contracts";

import {
  balanceUsageLimitCardKey,
  cleanCardDisplayPreference,
  magpieUsageLimitCardKey,
  mergeUsageLimitsDisplayPreferences,
  moveUsageCardAccount,
  moveUsageLimitCard,
  nativeUsageLimitCardKey,
  orderUsageLimitCards,
  parseBalanceSplitSegments,
  resolveSyncedUsageLimitsDisplay,
  resolveUsageCardAccounts,
  resolveVisibleAccountWindows,
  sanitizeUsageAccountLabel,
  sortAccountUsageWindows,
} from "./usageLimitsDisplay.ts";
import { matchProviderBrandIconId, resolveProviderBrandIcon } from "./providerBrandIcons.ts";

describe("sanitizeUsageAccountLabel", () => {
  it("strips private-use, replacement, and hexagram glyphs that render as tofu on iOS", () => {
    expect(sanitizeUsageAccountLabel("\u4DC0 LB.徐")).toBe("LB.徐");
    expect(sanitizeUsageAccountLabel("\uE001  赵宜哲 \uFFFD")).toBe("赵宜哲");
    expect(sanitizeUsageAccountLabel("EF")).toBe("EF");
  });
});

describe("provider brand icon matching", () => {
  it("matches domestic and international AI services", () => {
    expect(matchProviderBrandIconId("WorkBuddy")).toBe("tencentcloud");
    expect(matchProviderBrandIconId("WorkBuddy AI")).toBe("tencentcloud");
    expect(matchProviderBrandIconId("DeepSeek")).toBe("deepseek");
    expect(matchProviderBrandIconId("Kimi Code")).toBe("kimi");
    expect(matchProviderBrandIconId("智谱 GLM")).toBe("zhipu");
    expect(matchProviderBrandIconId("MiniMax")).toBe("minimax");
    expect(matchProviderBrandIconId("硅基流动")).toBe("siliconcloud");
    expect(matchProviderBrandIconId("OpenRouter")).toBe("openrouter");
    expect(resolveProviderBrandIcon("DeepSeek")?.dataUri).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(matchProviderBrandIconId("Unknown Custom Gateway")).toBeNull();
  });
});

describe("usage limits card and account ordering", () => {
  it("orders and moves unified native, magpie, and balance cards together", () => {
    const cards = [
      { cardKey: nativeUsageLimitCardKey("codex") },
      { cardKey: magpieUsageLimitCardKey("workbuddy") },
      { cardKey: balanceUsageLimitCardKey("deepseek:deepseek") },
    ];
    const ordered = orderUsageLimitCards(cards, [
      balanceUsageLimitCardKey("deepseek:deepseek"),
      nativeUsageLimitCardKey("codex"),
    ]);
    expect(ordered.map((c) => c.cardKey)).toEqual([
      "balance:deepseek:deepseek",
      "codex",
      "magpie:workbuddy",
    ]);

    const moved = moveUsageLimitCard(ordered, undefined, 2, -1);
    expect(moved).toEqual(["balance:deepseek:deepseek", "magpie:workbuddy", "codex"]);
  });

  it("applies account order, aliases, individual visibility, and maxVisibleAccounts", () => {
    const accounts = [
      { key: "zhao", defaultLabel: "赵宜哲" },
      { key: "xu", defaultLabel: "\u4DC0LB.徐" },
      { key: "extra", defaultLabel: "测试号" },
    ];
    const resolved = resolveUsageCardAccounts(accounts, {
      accountOrder: ["xu", "zhao", "extra"],
      maxVisibleAccounts: 1,
      accounts: {
        xu: { alias: "徐哥 · 备用" },
      },
    });
    expect(resolved.ordered.map((a) => a.key)).toEqual(["xu", "zhao", "extra"]);
    expect(resolved.ordered[0]?.displayLabel).toBe("徐哥 · 备用");
    expect(resolved.ordered[0]?.sanitizedDefaultLabel).toBe("LB.徐");
    expect(resolved.visible.map((a) => a.key)).toEqual(["xu"]);
    expect(resolved.ordered[1]?.hiddenByCap).toBe(true);

    const swapped = moveUsageCardAccount(
      resolved.ordered,
      { accountOrder: ["xu", "zhao", "extra"] },
      0,
      1,
    );
    expect(swapped).toEqual(["zhao", "xu", "extra"]);
  });
});

describe("account window sorting and per-account line filtering", () => {
  it("always orders 5h / session before weekly before monthly before other", () => {
    const windows: ServerProviderUsageWindow[] = [
      { id: "secondary", kind: "weekly", label: "Weekly", usedPercent: 40 },
      { id: "other-pool", kind: "other", label: "Total credits", usedPercent: 10 },
      { id: "primary", kind: "session", label: "5h", usedPercent: 20 },
      { id: "monthly", kind: "monthly", label: "Monthly", usedPercent: 5 },
    ];
    const sorted = sortAccountUsageWindows(windows, "codex");
    expect(sorted.map((w) => w.kind)).toEqual(["session", "weekly", "monthly", "other"]);

    const visible = resolveVisibleAccountWindows(
      sorted,
      { hiddenMetrics: ["primary"] },
      undefined,
      "codex",
    );
    expect(visible.map((w) => w.id)).toEqual(["secondary", "monthly", "other-pool"]);
  });
});

describe("balance split parsing and synced preferences merge", () => {
  it("parses numeric split amounts into proportional ratios with topped-up left and granted right", () => {
    const segments = parseBalanceSplitSegments([
      { label: "Granted", text: "¥4.03" },
      { label: "Topped up", text: "¥37.75" },
    ]);
    expect(segments).toHaveLength(2);
    expect(segments[0]!.label).toBe("Topped up");
    expect(segments[0]!.isGranted).toBe(false);
    expect(segments[0]!.ratio).toBeGreaterThan(0.85);
    expect(segments[1]!.label).toBe("Granted");
    expect(segments[1]!.isGranted).toBe(true);
    expect(segments[0]!.ratio + segments[1]!.ratio).toBeCloseTo(1, 5);
  });

  it("merges patches cleanly and prunes empty card preferences", () => {
    const merged = mergeUsageLimitsDisplayPreferences(
      {
        cardOrder: ["codex"],
        cards: {
          codex: { maxVisibleAccounts: 1 },
          "magpie:workbuddy": { hidden: true },
        },
      },
      {
        cards: {
          "magpie:workbuddy": null,
          claudeAgent: { accounts: { a1: { alias: "主力 Claude" } } },
        },
      },
    );
    expect(merged.cards?.["magpie:workbuddy"]).toBeUndefined();
    expect(merged.cards?.codex?.maxVisibleAccounts).toBe(1);
    expect(merged.cards?.claudeAgent?.accounts?.a1?.alias).toBe("主力 Claude");

    expect(cleanCardDisplayPreference({ accounts: { a1: { alias: "   " } } })).toBeNull();
  });

  it("resolves synced preferences from connected presentations", () => {
    const presentations = new Map([
      [
        EnvironmentId.make("env-1"),
        {
          entry: { target: { label: "Work" } },
          serverConfig: {
            providers: [],
            settings: {
              usageLimitsDisplay: {
                cardOrder: ["codex", "magpie:workbuddy"],
              },
            },
          },
        },
      ],
    ]);
    expect(resolveSyncedUsageLimitsDisplay(presentations).cardOrder).toEqual([
      "codex",
      "magpie:workbuddy",
    ]);
  });
});
