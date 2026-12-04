import { describe, expect, it } from "vite-plus/test";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";

import { collectLimitAccounts } from "./usageLimits.ts";
import {
  balanceUsageLimitCardKey,
  buildUsageLimitsDisplaySyncPatch,
  cleanCardDisplayPreference,
  magpieUsageLimitCardKey,
  mergeUsageLimitsDisplayPreferences,
  moveUsageCardAccount,
  moveUsageLimitCard,
  nativeUsageAccountLegacyKeys,
  nativeUsageAccountPreferenceKey,
  nativeUsageLimitCardKey,
  orderUsageLimitCards,
  parseBalanceSplitSegments,
  reorderUsageLimitCard,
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

    const draggedDown = reorderUsageLimitCard(
      ordered,
      ["balance:deepseek:deepseek", "codex", "magpie:workbuddy", "claudeAgent"],
      0,
      2,
    );
    expect(draggedDown).toEqual([
      "codex",
      "magpie:workbuddy",
      "balance:deepseek:deepseek",
      "claudeAgent",
    ]);
    expect(reorderUsageLimitCard(ordered, undefined, 1, 1)).toBeNull();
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

  it("prefers newer local updatedAt over stale server settings and newer server over older local", () => {
    const presentations = new Map([
      [
        EnvironmentId.make("env-stale"),
        {
          entry: { target: { label: "Work" } },
          serverConfig: {
            providers: [],
            settings: {
              usageLimitsDisplay: {
                updatedAt: 1000,
                cardOrder: ["codex"],
                cards: { codex: { hidden: false } },
              },
            },
          },
        },
      ],
    ]);

    const newerLocal = mergeUsageLimitsDisplayPreferences(
      { cardOrder: ["codex"] },
      { cards: { codex: { accounts: { "codex:me@example.com": { alias: "Pro200" } } } } },
      2000,
    );
    expect(resolveSyncedUsageLimitsDisplay(presentations, newerLocal)).toEqual(newerLocal);

    const olderLocal = {
      updatedAt: 500,
      cardOrder: ["grok"],
    };
    expect(resolveSyncedUsageLimitsDisplay(presentations, olderLocal).cardOrder).toEqual(["codex"]);

    const syncPatch = buildUsageLimitsDisplaySyncPatch(newerLocal, {
      cards: { grok: null },
    });
    expect(syncPatch.updatedAt).toBe(2000);
    expect(syncPatch.cards?.codex?.accounts?.["codex:me@example.com"]?.alias).toBe("Pro200");
    expect(syncPatch.cards?.grok).toBeNull();
  });

  it("keeps native account preference keys stable across environment connect order and matches legacy keys", () => {
    const makeProvider = (driver: string, email?: string): ServerProvider => ({
      instanceId: ProviderInstanceId.make(driver),
      driver: ProviderDriverKind.make(driver),
      displayName: driver,
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated", ...(email ? { email } : {}) },
      checkedAt: "2026-12-01T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt: "2026-12-01T00:00:00.000Z",
        windows: [{ id: "weekly", label: "Weekly", kind: "weekly", usedPercent: 20 }],
      },
    });

    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const orderAB = new Map([
      [
        envA,
        {
          entry: { target: { label: "A" } },
          serverConfig: {
            providers: [makeProvider("codex", "user@example.com"), makeProvider("grok")],
          },
        },
      ],
      [
        envB,
        {
          entry: { target: { label: "B" } },
          serverConfig: {
            providers: [makeProvider("codex", "user@example.com"), makeProvider("grok")],
          },
        },
      ],
    ]);
    const orderBA = new Map([...orderAB].reverse());

    const accountsAB = collectLimitAccounts(orderAB);
    const accountsBA = collectLimitAccounts(orderBA);

    const codexAB = accountsAB.find((a) => a.driver === "codex")!;
    const codexBA = accountsBA.find((a) => a.driver === "codex")!;
    expect(nativeUsageAccountPreferenceKey(codexAB)).toBe("codex:user@example.com");
    expect(nativeUsageAccountPreferenceKey(codexBA)).toBe("codex:user@example.com");

    const grokAB = accountsAB.find((a) => a.driver === "grok")!;
    const grokBA = accountsBA.find((a) => a.driver === "grok")!;
    expect(nativeUsageAccountPreferenceKey(grokAB)).toBe("instance:grok:grok");
    expect(nativeUsageAccountPreferenceKey(grokBA)).toBe("instance:grok:grok");

    // Legacy environment-prefixed preferences saved before stabilization still match.
    const resolved = resolveUsageCardAccounts(
      [
        {
          key: nativeUsageAccountPreferenceKey(codexBA),
          legacyKeys: nativeUsageAccountLegacyKeys(codexBA),
          defaultLabel: "Codex",
          account: codexBA,
        },
      ],
      {
        accounts: {
          "env-a:codex": { alias: "Pro200", hiddenMetrics: ["primary"] },
        },
      },
    );
    expect(resolved.ordered[0]?.displayLabel).toBe("Pro200");
    expect(resolved.ordered[0]?.pref?.hiddenMetrics).toEqual(["primary"]);
  });
});
