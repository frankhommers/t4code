import { expect, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  UsageLimitSourceId,
  type ProviderInstanceConfig,
  type ServerProvider,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { HttpClient, HttpClientResponse } from "effect/http";

import {
  MAGPIE_AUTO_URL,
  downsampleHistoryPoints,
  makeMagpieApi,
  mapMagpieHistoryEntries,
  mapMagpieQuotaEntries,
  preserveLegacyUsageLimitSourceUpdates,
  projectUsageLimitSourcesForClient,
  suppressMagpieManagedNativeLimits,
} from "./magpieApi.ts";

const makeTestHttpClient = (
  handler: (request: { readonly url: string; readonly auth: string | undefined }) => {
    readonly status: number;
    readonly body: unknown;
  },
) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      const response = handler({
        url: request.url,
        auth: request.headers.authorization,
      });
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(
            typeof response.body === "string" ? response.body : JSON.stringify(response.body),
            {
              status: response.status,
              headers: { "content-type": "application/json" },
            },
          ),
        ),
      );
    }),
  );

it("maps Magpie quotas across native drivers, extra subscriptions, balances, and filters auxiliary rows", () => {
  const mapped = mapMagpieQuotaEntries(
    [
      {
        provider: "claude",
        name: "Claude Code",
        kind: "subscription",
        plan: "max",
        user: "jack@example.com",
        readAt: "2026-12-01T02:30:00+08:00",
        windows: [
          { name: "5 hours", used: 8, remaining: 92, resetsAt: "2026-12-01T06:20:00+08:00" },
          { name: "7 days", used: 24, remaining: 76, resetsAt: "2026-12-05T15:00:00+08:00" },
          {
            name: "7 days · Fable",
            used: 25,
            remaining: 75,
            resetsAt: "2026-12-05T15:00:00+08:00",
          },
        ],
      },
      {
        provider: "codex",
        name: "ChatGPT",
        kind: "subscription",
        plan: "pro",
        user: "ez@example.com",
        readAt: "2026-12-01T02:30:39+08:00",
        windows: [
          { name: "7 days", used: 72, remaining: 28, resetsAt: "2026-12-05T18:56:38+08:00" },
          { name: "Image generation", used: 0, remaining: 100, text: true, aside: true },
        ],
        resets: {
          count: 2,
          until: "2026-12-12T22:46:28Z",
          each: [{ id: "credit_1", until: "2026-12-12T22:46:28Z" }],
        },
      },
      {
        provider: "agy-cli",
        name: "Antigravity CLI",
        kind: "subscription",
        user: "dev@example.com",
        windows: [],
        error: "usage not read: asking Google for it every few minutes puts the account at risk",
      },
      {
        provider: "factory",
        name: "Factory",
        kind: "subscription",
        user: "hi@example.com",
        windows: [
          { name: "7 days", used: 34, remaining: 66, resetsAt: "2026-12-07T12:28:53Z" },
          { name: "30 days", used: 77, remaining: 23, resetsAt: "2026-12-04T07:11:21Z" },
        ],
      },
      {
        provider: "deepseek",
        name: "DeepSeek",
        kind: "balance",
        balance: "¥41.80",
        balanceSplit: [
          { label: "Granted", text: "¥4.04" },
          { label: "Topped up", text: "¥37.75" },
        ],
        readAt: "2026-12-01T02:33:00+08:00",
      },
    ],
    "2026-12-01T00:00:00.000Z",
  );

  // Antigravity intentional skip should not pollute native accounts with probeFailed.
  expect(mapped.accounts.map((account) => account.driver)).toEqual([
    ProviderDriverKind.make("claudeAgent"),
    ProviderDriverKind.make("codex"),
  ]);
  expect(mapped.accounts[0]?.plan).toBe("Max");
  expect(
    mapped.accounts[0]?.usageLimits.windows.map((w) => [w.id, w.kind, w.windowDurationMins]),
  ).toEqual([
    ["five_hour", "session", 300],
    ["seven_day", "weekly", 10080],
    ["seven_day_fable", "weekly", 10080],
  ]);
  expect(mapped.accounts[1]?.usageLimits.windows.map((w) => [w.id, w.usedPercent])).toEqual([
    ["secondary", 72],
  ]);
  expect(mapped.accounts[1]?.usageLimits.resetCredits).toEqual({
    availableCount: 2,
    nextExpiresAt: "2026-12-12T22:46:28.000Z",
  });
  expect(mapped.accounts[1]?.usageLimits.resetCredits?.nextCreditId).toBeUndefined();
  expect(mapped.quotaAccounts).toHaveLength(1);
  expect(mapped.quotaAccounts[0]?.label).toBe("Factory · hi@example.com");
  expect(mapped.quotaAccounts[0]?.windows).toHaveLength(2);
  expect(mapped.balances).toEqual([
    {
      id: "deepseek:DeepSeek",
      provider: "deepseek",
      label: "DeepSeek",
      balance: "¥41.80",
      split: [
        { label: "Granted", text: "¥4.04" },
        { label: "Topped up", text: "¥37.75" },
      ],
      checkedAt: "2026-11-30T18:33:00.000Z",
    },
  ]);
});

it("downsamples large history series while preserving drops and staying within the cap", () => {
  const points = Array.from({ length: 500 }, (_, index) => ({
    at: 1_700_000_000_000 + index * 60_000,
    remaining: Math.max(0, 100 - Math.floor(index / 5)),
  }));
  const downsampled = downsampleHistoryPoints(points, 80);
  expect(downsampled.length).toBeLessThanOrEqual(80);
  expect(downsampled[0]).toEqual(points[0]);
  expect(downsampled.at(-1)).toEqual(points.at(-1));
});

it("filters Magpie history to the active reset cycle and maps window identities", () => {
  const nowMs = Date.parse("2026-12-01T00:00:00.000Z");
  const series = mapMagpieHistoryEntries(
    [
      {
        provider: "claude",
        user: "jack@example.com",
        lines: [
          {
            name: "7 days",
            points: [
              // Old cycle should be excluded
              {
                at: "2026-11-22T00:00:00Z",
                left: 10,
                start: "2026-11-21T00:00:00Z",
                resetsAt: "2026-11-28T00:00:00Z",
              },
              // Active cycle
              {
                at: "2026-11-29T00:00:00Z",
                left: 90,
                start: "2026-11-28T00:00:00Z",
                resetsAt: "2026-12-05T00:00:00Z",
              },
              {
                at: "2026-11-30T12:00:00Z",
                left: 76,
                start: "2026-11-28T00:00:00Z",
                resetsAt: "2026-12-05T00:00:00Z",
              },
            ],
          },
        ],
      },
    ],
    nowMs,
  );
  expect(series).toEqual([
    {
      driver: ProviderDriverKind.make("claudeAgent"),
      windowId: "seven_day",
      windowKind: "weekly",
      points: [
        { at: Date.parse("2026-11-29T00:00:00Z"), remaining: 90 },
        { at: Date.parse("2026-11-30T12:00:00Z"), remaining: 76 },
      ],
    },
  ]);
});

it.effect(
  "uses ?kept=1 for background polls, live endpoint for fresh refresh, and discovers gateway.json",
  () =>
    Effect.gen(function* () {
      const requestedUrls: string[] = [];
      const api = yield* makeMagpieApi.pipe(
        Effect.provide([
          makeTestHttpClient(({ url }) => {
            requestedUrls.push(url);
            if (url.endsWith("/api/hello")) {
              return { status: 200, body: { name: "magpie", version: "0.1.5224" } };
            }
            if (url.includes("/v1/magpie/quotas")) {
              return {
                status: 200,
                body: {
                  object: "list",
                  data: [
                    {
                      provider: "grok",
                      name: "Grok",
                      kind: "subscription",
                      user: "dev@example.com",
                      windows: [{ name: "7 days", used: 23, remaining: 77 }],
                    },
                  ],
                },
              };
            }
            return { status: 404, body: {} };
          }),
          Layer.succeed(
            FileSystem.FileSystem,
            FileSystem.makeNoop({
              readFileString: () =>
                Effect.succeed(JSON.stringify({ url: "http://127.0.0.1:3100" })),
            }),
          ),
          Path.layer,
        ]),
      );

      const detected = yield* api.detectLocalGateway();
      expect(detected).toEqual({
        found: true,
        url: "http://127.0.0.1:3100",
        version: "0.1.5224",
        source: "gatewayFile",
      });

      const cached = yield* api.readQuotas({ url: MAGPIE_AUTO_URL, managementKey: "" });
      expect(cached.origin).toBe("http://127.0.0.1:3100");
      expect(cached.accounts[0]?.driver).toBe(ProviderDriverKind.make("grok"));

      yield* api.readQuotas({ url: MAGPIE_AUTO_URL, managementKey: "", fresh: true });
      expect(requestedUrls).toEqual([
        "http://127.0.0.1:3100/api/hello",
        "http://127.0.0.1:3100/v1/magpie/quotas?kept=1",
        "http://127.0.0.1:3100/v1/magpie/quotas",
      ]);
    }),
);

it.effect("surfaces an actionable error when a Magpie gateway key is held", () =>
  Effect.gen(function* () {
    const api = yield* makeMagpieApi.pipe(
      Effect.provide(
        makeTestHttpClient(() => ({
          status: 403,
          body: { error: { code: "gateway_key_held", message: "forbidden" } },
        })),
      ),
    );
    const error = yield* api
      .readQuotas({ url: "http://127.0.0.1:3100", managementKey: "secret-key" })
      .pipe(Effect.flip);
    expect(error.detail).toContain("magpie gateway-key quotas");
  }),
);

it("keeps windows with balance: null and records top-level balances on subscription entries", () => {
  const mapped = mapMagpieQuotaEntries(
    [
      {
        provider: "claude",
        name: "Claude Code",
        kind: "subscription",
        user: "jack@example.com",
        balance: "$12.50",
        windows: [{ name: "5 hours", used: 10, remaining: 90, balance: null }],
      },
    ],
    "2026-12-01T00:00:00.000Z",
  );
  expect(mapped.accounts).toHaveLength(1);
  expect(mapped.accounts[0]?.usageLimits.windows).toHaveLength(1);
  expect(mapped.balances).toHaveLength(1);
  expect(mapped.balances[0]?.balance).toBe("$12.50");
});

it.effect("falls back to default port when gateway.json points to a dead port", () =>
  Effect.gen(function* () {
    const requestedUrls: string[] = [];
    const api = yield* makeMagpieApi.pipe(
      Effect.provide([
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            requestedUrls.push(request.url);
            if (request.url.startsWith("http://127.0.0.1:3999")) {
              return Effect.fail(new Error("ECONNREFUSED") as never);
            }
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(
                  JSON.stringify({
                    object: "list",
                    data: [
                      {
                        provider: "grok",
                        kind: "subscription",
                        user: "dev@example.com",
                        windows: [{ name: "7 days", used: 15, remaining: 85 }],
                      },
                    ],
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              ),
            );
          }),
        ),
        Layer.succeed(
          FileSystem.FileSystem,
          FileSystem.makeNoop({
            readFileString: () => Effect.succeed(JSON.stringify({ url: "http://127.0.0.1:3999" })),
          }),
        ),
        Path.layer,
      ]),
    );
    const snapshot = yield* api.readQuotas({ url: MAGPIE_AUTO_URL, managementKey: "" });
    expect(snapshot.origin).toBe("http://127.0.0.1:3425");
    expect(snapshot.accounts).toHaveLength(1);
    expect(requestedUrls).toEqual([
      "http://127.0.0.1:3999/v1/magpie/quotas?kept=1",
      "http://127.0.0.1:3425/v1/magpie/quotas?kept=1",
    ]);
  }),
);

it("projects Magpie snapshots cleanly for older clients and suppresses native limits only when pinned", () => {
  const checkedAt = "2026-12-01T00:00:00.000Z";
  const baseSnapshot: UsageLimitSourceSnapshot = {
    id: UsageLimitSourceId.make("magpie"),
    kind: "magpie",
    label: "Magpie",
    origin: "http://127.0.0.1:3100",
    checkedAt,
    accounts: [
      {
        id: "claude:jack@example.com",
        driver: ProviderDriverKind.make("claudeAgent"),
        email: "jack@example.com",
        usageLimits: {
          checkedAt,
          windows: [{ id: "five_hour", kind: "session", label: "5-hour", usedPercent: 10 }],
        },
      },
    ],
    balances: [
      {
        id: "deepseek:DeepSeek",
        provider: "deepseek",
        label: "DeepSeek",
        balance: "¥41.80",
      },
    ],
  };

  // Magpie-capable client gets full snapshot unchanged.
  expect(
    projectUsageLimitSourcesForClient([baseSnapshot], {
      httpUsageLimitSources: true,
      magpieUsageLimitSources: true,
    })[0]?.kind,
  ).toBe("magpie");

  // Older http-capable client without extra quotaAccounts gets cliproxy to avoid empty-source notices.
  const projectedWithoutQuota = projectUsageLimitSourcesForClient([baseSnapshot], {
    httpUsageLimitSources: true,
    magpieUsageLimitSources: false,
  })[0];
  expect(projectedWithoutQuota?.kind).toBe("cliproxy");
  expect(projectedWithoutQuota?.balances).toBeUndefined();

  // Older http-capable client WITH extra quotaAccounts gets http with quotaAccounts preserved.
  const withQuota: UsageLimitSourceSnapshot = {
    ...baseSnapshot,
    quotaAccounts: [
      {
        id: "factory:hi@example.com",
        label: "Factory · hi@example.com",
        windows: [{ id: "7_days", kind: "weekly", label: "7 days", usedPercent: 34 }],
      },
    ],
  };
  const projectedWithQuota = projectUsageLimitSourcesForClient([withQuota], {
    httpUsageLimitSources: true,
    magpieUsageLimitSources: false,
  })[0];
  expect(projectedWithQuota?.kind).toBe("http");
  expect(projectedWithQuota?.quotaAccounts).toHaveLength(1);
  expect(projectedWithQuota?.balances).toBeUndefined();

  // Pre-http client always gets cliproxy without quotaAccounts or balances.
  const projectedPreHttp = projectUsageLimitSourcesForClient([withQuota], {
    httpUsageLimitSources: false,
    magpieUsageLimitSources: false,
  })[0];
  expect(projectedPreHttp?.kind).toBe("cliproxy");
  expect(projectedPreHttp?.quotaAccounts).toBeUndefined();

  // Native limits suppression applies only to providers pinned to "magpie" while a Magpie source exists.
  const pinnedProvider = {
    instanceId: ProviderInstanceId.make("claude-1"),
    driver: ProviderDriverKind.make("claudeAgent"),
    usageLimitSource: "magpie" as const,
    usageLimits: {
      checkedAt,
      windows: [{ id: "five_hour", kind: "session" as const, label: "5-hour", usedPercent: 50 }],
    },
  } as unknown as ServerProvider;
  const autoProvider = {
    ...pinnedProvider,
    instanceId: ProviderInstanceId.make("claude-2"),
    usageLimitSource: undefined,
  } as unknown as ServerProvider;
  const suppressed = suppressMagpieManagedNativeLimits(
    [pinnedProvider, autoProvider],
    [baseSnapshot],
  );
  expect(suppressed[0]?.usageLimits).toBeUndefined();
  expect(suppressed[1]?.usageLimits?.windows[0]?.usedPercent).toBe(50);
  expect(suppressMagpieManagedNativeLimits([pinnedProvider], [])[0]?.usageLimits).toBeDefined();
});

it("preserves stored usageLimitSource pins when older clients upsert or patch provider instances", () => {
  const id = ProviderInstanceId.make("claude-1");
  const storedInstance = {
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    displayName: "Work Claude",
    usageLimitSource: "magpie" as const,
  } as unknown as ProviderInstanceConfig;
  const legacyIncoming = {
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    displayName: "Renamed on old iPhone",
  } as unknown as ProviderInstanceConfig;

  const upsertResult = preserveLegacyUsageLimitSourceUpdates({
    currentInstances: { [id]: storedInstance },
    patch: {},
    mutation: { operation: "upsert", instanceId: id, instance: legacyIncoming },
  });
  expect(
    upsertResult.mutation?.operation === "upsert"
      ? upsertResult.mutation.instance.usageLimitSource
      : undefined,
  ).toBe("magpie");

  const patchResult = preserveLegacyUsageLimitSourceUpdates({
    currentInstances: { [id]: storedInstance },
    patch: { providerInstances: { [id]: legacyIncoming } },
    mutation: undefined,
  });
  expect(patchResult.patch.providerInstances?.[id]?.usageLimitSource).toBe("magpie");

  // Null deletion in patch stays null.
  const deleteResult = preserveLegacyUsageLimitSourceUpdates({
    currentInstances: { [id]: storedInstance },
    patch: { providerInstances: { [id]: null } },
    mutation: undefined,
  });
  expect(deleteResult.patch.providerInstances?.[id]).toBeNull();
});
