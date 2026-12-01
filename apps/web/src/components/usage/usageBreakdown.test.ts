import { EnvironmentId } from "@t3tools/contracts";
import type { EnvironmentTotals, ModelTotals } from "@t3tools/shared/usageMerge";
import { describe, expect, it } from "vite-plus/test";

import {
  cacheHitRate,
  costPerMillionTokens,
  environmentSegments,
  sortEnvironmentsByMetric,
} from "./usageBreakdown";

const model = (
  name: string,
  totalTokens: number,
  costUsd: number,
  overrides: Partial<ModelTotals> = {},
): ModelTotals => ({
  model: name,
  provider: "codex",
  costUsd,
  totalTokens,
  tokens: {
    uncachedInputTokens: totalTokens,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
  },
  records: 1,
  unpricedRecords: 0,
  unpricedTokens: 0,
  costShare: 0,
  tokenShare: 0,
  ...overrides,
});

describe("model rates", () => {
  it("counts cache writes as misses and leaves unpriced tokens out of $/1M", () => {
    const mixed = model("mixed", 4_000_000, 6, {
      tokens: {
        uncachedInputTokens: 1_000_000,
        cachedInputTokens: 1_000_000,
        cacheCreationTokens: 2_000_000,
        outputTokens: 0,
        reasoningTokens: 0,
      },
      records: 4,
      unpricedRecords: 1,
      unpricedTokens: 1_000_000,
    });

    expect(cacheHitRate(mixed)).toBe(0.25);
    expect(costPerMillionTokens(mixed)).toBe(2);
    expect(costPerMillionTokens({ ...mixed, unpricedRecords: 4 })).toBeNull();
  });

  it("orders environment shares by the active metric and keeps raw machine labels", () => {
    const environments: readonly EnvironmentTotals[] = [
      {
        environmentId: EnvironmentId.make("env-home"),
        label: "Home",
        costUsd: 120,
        totalTokens: 200_000,
        records: 10,
        unpricedRecords: 0,
        sessions: 3,
        costShare: 0.6,
        tokenShare: 0.2,
      },
      {
        environmentId: EnvironmentId.make("env-work"),
        label: "Work",
        costUsd: 80,
        totalTokens: 800_000,
        records: 20,
        unpricedRecords: 0,
        sessions: 8,
        costShare: 0.4,
        tokenShare: 0.8,
      },
    ];

    expect(sortEnvironmentsByMetric(environments, "cost").map((entry) => entry.label)).toEqual([
      "Home",
      "Work",
    ]);
    expect(sortEnvironmentsByMetric(environments, "tokens").map((entry) => entry.label)).toEqual([
      "Work",
      "Home",
    ]);
    expect(
      environmentSegments(environments, "tokens").map(({ label, value, rawLabel }) => ({
        label,
        value,
        rawLabel,
      })),
    ).toEqual([
      { label: "Work", value: 800_000, rawLabel: true },
      { label: "Home", value: 200_000, rawLabel: true },
    ]);
  });
});
