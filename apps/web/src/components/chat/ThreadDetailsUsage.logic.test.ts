import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type UsageLimitSourceSnapshot,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  poolSources,
  resolveThreadDetailsLimits,
  resolveThreadHttpQuotas,
} from "./ThreadDetailsUsage.logic";

const now = Date.parse("2026-10-30T12:00:00.000Z");
const checkedAt = "2026-10-30T11:59:00.000Z";
const claude = ProviderDriverKind.make("claudeAgent");
const codex = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("claudeAgent");

function limitsAt(usedPercent: number): ServerProviderUsageLimits {
  return {
    checkedAt,
    windows: [
      {
        id: "five_hour",
        kind: "session",
        label: "Session",
        usedPercent,
        windowDurationMins: 300,
        resetsAt: "2026-10-30T13:17:00.000Z",
      },
    ],
  };
}

const unsupported: ServerProviderUsageLimits = {
  checkedAt,
  windows: [],
  unavailable: { reason: "unsupported" },
};

function claudeInstance(usageLimits: ServerProviderUsageLimits): ServerProvider {
  return {
    instanceId,
    driver: claude,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: {
      status: "authenticated",
      type: "customEndpoint",
      label: "Custom API endpoint",
      endpoint: "http://127.0.0.1:8317",
    },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits,
  };
}

interface HubAccountInput {
  readonly id: string;
  readonly driver?: ProviderDriverKind;
  readonly models?: readonly string[];
  readonly limits: ServerProviderUsageLimits;
}

function hub(
  label: string,
  accounts: readonly HubAccountInput[],
  origin = "http://127.0.0.1:8317",
): UsageLimitSourceSnapshot {
  return {
    id: UsageLimitSourceId.make(label),
    kind: "cliproxy",
    label,
    origin,
    checkedAt,
    accounts: accounts.map((account) => ({
      id: account.id,
      driver: account.driver ?? claude,
      ...(account.models ? { models: account.models } : {}),
      usageLimits: account.limits,
    })),
  };
}

function shown(
  own: ServerProviderUsageLimits,
  sources: readonly UsageLimitSourceSnapshot[],
  model: string | null,
) {
  const resolved = resolveThreadDetailsLimits(
    instanceId,
    model,
    [claudeInstance(own)],
    sources,
    now,
  );
  if (resolved?.kind !== "pool") return resolved;
  return {
    kind: resolved.kind,
    rows: resolved.windows.map((window) => ({
      label: window.label,
      left: window.remainingPercent,
      accounts: window.members.length,
      from: poolSources(window),
    })),
  };
}

describe("resolveThreadDetailsLimits", () => {
  it("keeps an instance's failed reading instead of a hub it is not sent to", () => {
    const failed: ServerProviderUsageLimits = {
      checkedAt,
      windows: [],
      unavailable: { reason: "probeFailed" },
    };
    const direct = { ...claudeInstance(failed), auth: { status: "authenticated" as const } };
    const elsewhere = claudeInstance(unsupported);
    const readableHub = hub("Hub", [{ id: "a.json", limits: limitsAt(20) }]);
    const otherHub = hub("Other", [{ id: "a.json", limits: limitsAt(20) }], "http://hub");
    expect(resolveThreadDetailsLimits(instanceId, null, [direct], [readableHub], now)).toEqual({
      kind: "instance",
      limits: failed,
    });
    expect(resolveThreadDetailsLimits(instanceId, null, [elsewhere], [otherHub], now)).toEqual({
      kind: "instance",
      limits: unsupported,
    });
  });

  it("pools only the accounts the hub routes the model to, even of another driver", () => {
    const sources = [
      hub("Hub", [
        { id: "a.json", models: ["claude-opus-5-5"], limits: limitsAt(10) },
        { id: "c.json", driver: codex, models: ["gpt-5.6-sol"], limits: limitsAt(30) },
      ]),
    ];
    expect(shown(unsupported, sources, "gpt-5.6-sol[1m]")).toEqual({
      kind: "pool",
      rows: [{ label: "Session", left: 70, accounts: 1, from: { hubs: ["Hub"], signedIn: false } }],
    });
  });

  it("filters Antigravity windows by active model and honors hiddenLimitWindows from /usage", () => {
    const antigravity = ProviderDriverKind.make("antigravity");
    const agInstanceId = ProviderInstanceId.make("antigravity");
    const agProvider: ServerProvider = {
      ...claudeInstance({
        checkedAt,
        windows: [
          {
            id: "gemini-5h",
            kind: "session",
            label: "Gemini · 5-hour",
            usedPercent: 6,
            windowDurationMins: 300,
          },
          {
            id: "3p-weekly",
            kind: "weekly",
            label: "Claude & GPT · Weekly",
            usedPercent: 100,
            windowDurationMins: 10_080,
          },
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Gemini · Weekly",
            usedPercent: 49,
            windowDurationMins: 10_080,
          },
        ],
      }),
      instanceId: agInstanceId,
      driver: antigravity,
      auth: { status: "authenticated" },
    };

    const geminiResolved = resolveThreadDetailsLimits(
      agInstanceId,
      "gemini-4-neon",
      [agProvider],
      [],
      now,
    );
    expect(geminiResolved?.kind).toBe("instance");
    if (geminiResolved?.kind === "instance") {
      expect(geminiResolved.limits.windows.map((w) => w.id)).toEqual([
        "gemini-5h",
        "gemini-weekly",
      ]);
    }

    const hiddenResolved = resolveThreadDetailsLimits(agInstanceId, null, [agProvider], [], now, {
      hiddenWindowKeys: ["antigravity:3p-weekly"],
    });
    expect(hiddenResolved?.kind).toBe("instance");
    if (hiddenResolved?.kind === "instance") {
      expect(hiddenResolved.limits.windows.map((w) => w.id)).toEqual([
        "gemini-5h",
        "gemini-weekly",
      ]);
    }
  });

  it("falls back to a connected peer environment's readable limits when the local machine has none", () => {
    const antigravity = ProviderDriverKind.make("antigravity");
    const agInstanceId = ProviderInstanceId.make("antigravity");
    const workId = EnvironmentId.make("env:work");
    const homeId = EnvironmentId.make("env:home");

    const workProvider: ServerProvider = {
      ...claudeInstance(unsupported),
      instanceId: agInstanceId,
      driver: antigravity,
      auth: { status: "authenticated" },
    };
    const homeProvider: ServerProvider = {
      ...claudeInstance({
        checkedAt,
        windows: [
          {
            id: "gemini-5h",
            kind: "session",
            label: "Gemini · 5-hour",
            usedPercent: 6,
            windowDurationMins: 300,
          },
          {
            id: "3p-weekly",
            kind: "weekly",
            label: "Claude & GPT · Weekly",
            usedPercent: 100,
            windowDurationMins: 10_080,
          },
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Gemini · Weekly",
            usedPercent: 49,
            windowDurationMins: 10_080,
          },
        ],
      }),
      instanceId: agInstanceId,
      driver: antigravity,
      auth: { status: "authenticated", email: "user@example.com" },
    };

    const resolved = resolveThreadDetailsLimits(
      agInstanceId,
      "gemini-4-neon",
      [workProvider],
      [],
      now,
      {
        currentEnvironmentId: workId,
        otherEnvironments: [
          {
            environmentId: workId,
            label: "Work",
            providers: [workProvider],
            sources: [],
          },
          {
            environmentId: homeId,
            label: "Home",
            providers: [homeProvider],
            sources: [],
          },
        ],
        hiddenWindowKeys: ["antigravity:3p-weekly"],
      },
    );

    expect(resolved?.kind).toBe("instance");
    if (resolved?.kind === "instance") {
      expect(resolved.sourceLabel).toBe("Home");
      expect(resolved.limits.windows.map((w) => w.id)).toEqual(["gemini-5h", "gemini-weekly"]);
    }
  });

  it("refuses ambiguous email-only peer fallback across distinct workspaces", () => {
    const workId = EnvironmentId.make("env:work");
    const teamAId = EnvironmentId.make("env:team-a");
    const teamBId = EnvironmentId.make("env:team-b");

    const localProvider: ServerProvider = {
      ...claudeInstance(unsupported),
      auth: { status: "authenticated", email: "user@example.com" },
    };
    const teamAProvider: ServerProvider = {
      ...claudeInstance(limitsAt(20)),
      auth: { status: "authenticated", email: "user@example.com", workspaceId: "teamA" },
    };
    const teamBProvider: ServerProvider = {
      ...claudeInstance({
        ...limitsAt(80),
        checkedAt: "2026-10-30T11:59:59.000Z",
      }),
      auth: { status: "authenticated", email: "user@example.com", workspaceId: "teamB" },
    };

    const resolved = resolveThreadDetailsLimits(instanceId, null, [localProvider], [], now, {
      currentEnvironmentId: workId,
      otherEnvironments: [
        { environmentId: teamAId, label: "Team A", providers: [teamAProvider], sources: [] },
        { environmentId: teamBId, label: "Team B", providers: [teamBProvider], sources: [] },
      ],
    });

    expect(resolved).toEqual({ kind: "instance", limits: unsupported });
  });

  it("still refuses ambiguous email-only peer fallback when one workspace peer fails its probe", () => {
    const workId = EnvironmentId.make("env:work");
    const teamAId = EnvironmentId.make("env:team-a");
    const teamBId = EnvironmentId.make("env:team-b");

    const localProvider: ServerProvider = {
      ...claudeInstance(unsupported),
      auth: { status: "authenticated", email: "user@example.com" },
    };
    const teamAProvider: ServerProvider = {
      ...claudeInstance(limitsAt(20)),
      auth: { status: "authenticated", email: "user@example.com", workspaceId: "teamA" },
    };
    const teamBFailedProvider: ServerProvider = {
      ...claudeInstance({
        checkedAt,
        windows: [],
        unavailable: { reason: "probeFailed" },
      }),
      auth: { status: "authenticated", email: "user@example.com", workspaceId: "teamB" },
    };

    const resolved = resolveThreadDetailsLimits(instanceId, null, [localProvider], [], now, {
      currentEnvironmentId: workId,
      otherEnvironments: [
        { environmentId: teamAId, label: "Team A", providers: [teamAProvider], sources: [] },
        { environmentId: teamBId, label: "Team B", providers: [teamBFailedProvider], sources: [] },
      ],
    });

    expect(resolved).toEqual({ kind: "instance", limits: unsupported });
  });

  it("ignores disabled peer providers even when they retain cached usageLimits", () => {
    const workId = EnvironmentId.make("env:work");
    const homeId = EnvironmentId.make("env:home");
    const localProvider: ServerProvider = {
      ...claudeInstance(unsupported),
      auth: { status: "authenticated" },
    };
    const disabledHomeProvider: ServerProvider = {
      ...claudeInstance(limitsAt(25)),
      enabled: false,
      auth: { status: "authenticated", email: "user@example.com" },
    };

    const resolved = resolveThreadDetailsLimits(instanceId, null, [localProvider], [], now, {
      currentEnvironmentId: workId,
      otherEnvironments: [
        {
          environmentId: homeId,
          label: "Home",
          providers: [disabledHomeProvider],
          sources: [],
        },
      ],
    });

    expect(resolved).toEqual({ kind: "instance", limits: unsupported });
  });

  it("falls through to hub or peer when local or peer instance only has unrelated model windows", () => {
    const antigravity = ProviderDriverKind.make("antigravity");
    const agInstanceId = ProviderInstanceId.make("antigravity");
    const workId = EnvironmentId.make("env:work");
    const homeId = EnvironmentId.make("env:home");

    const localThirdPartyOnly: ServerProvider = {
      ...claudeInstance({
        checkedAt,
        windows: [
          { id: "3p-5h", kind: "session", label: "Claude & GPT · 5-hour", usedPercent: 50 },
        ],
      }),
      instanceId: agInstanceId,
      driver: antigravity,
      auth: { status: "authenticated" },
    };
    const peerThirdPartyWithGeminiHub: ServerProvider = {
      ...claudeInstance({
        checkedAt,
        windows: [
          { id: "3p-5h", kind: "session", label: "Claude & GPT · 5-hour", usedPercent: 40 },
        ],
      }),
      instanceId: agInstanceId,
      driver: antigravity,
      auth: {
        status: "authenticated",
        type: "customEndpoint",
        endpoint: "http://127.0.0.1:8317",
      },
    };
    const peerHub: UsageLimitSourceSnapshot = {
      id: UsageLimitSourceId.make("peer-ag-hub"),
      kind: "cliproxy",
      label: "Peer AG Hub",
      origin: "http://127.0.0.1:8317",
      checkedAt,
      accounts: [
        {
          id: "ag.json",
          driver: antigravity,
          usageLimits: {
            checkedAt,
            windows: [
              { id: "gemini-5h", kind: "session", label: "Gemini · 5-hour", usedPercent: 15 },
            ],
          },
        },
      ],
    };

    const resolved = resolveThreadDetailsLimits(
      agInstanceId,
      "gemini-4-neon",
      [localThirdPartyOnly],
      [],
      now,
      {
        currentEnvironmentId: workId,
        otherEnvironments: [
          {
            environmentId: homeId,
            label: "Home",
            providers: [peerThirdPartyWithGeminiHub],
            sources: [peerHub],
          },
        ],
      },
    );
    expect(resolved?.kind).toBe("pool");
    if (resolved?.kind === "pool") {
      expect(resolved.sourceLabel).toBe("Home");
      expect(resolved.windows.map((w) => [w.id, w.remainingPercent])).toEqual([["gemini-5h", 85]]);
    }
  });

  it("returns null instead of local unsupported when the only matching peer/hub windows are hidden", () => {
    const antigravity = ProviderDriverKind.make("antigravity");
    const agInstanceId = ProviderInstanceId.make("antigravity");
    const workId = EnvironmentId.make("env:work");
    const homeId = EnvironmentId.make("env:home");

    const workProvider: ServerProvider = {
      ...claudeInstance(unsupported),
      instanceId: agInstanceId,
      driver: antigravity,
      auth: { status: "authenticated" },
    };
    const homeProvider: ServerProvider = {
      ...claudeInstance({
        checkedAt,
        windows: [{ id: "gemini-5h", kind: "session", label: "Gemini · 5-hour", usedPercent: 10 }],
      }),
      instanceId: agInstanceId,
      driver: antigravity,
      auth: { status: "authenticated", email: "user@example.com" },
    };

    const resolved = resolveThreadDetailsLimits(
      agInstanceId,
      "gemini-4-neon",
      [workProvider],
      [],
      now,
      {
        currentEnvironmentId: workId,
        otherEnvironments: [
          { environmentId: homeId, label: "Home", providers: [homeProvider], sources: [] },
        ],
        hiddenWindowKeys: ["antigravity:gemini-5h"],
      },
    );
    expect(resolved).toBeNull();
  });

  it("rejects reverse workspace ambiguity and isolates distinct hub endpoints across peers", () => {
    const workId = EnvironmentId.make("env:work");
    const homeId = EnvironmentId.make("env:home");
    const vpsId = EnvironmentId.make("env:vps");

    const localTeamA: ServerProvider = {
      ...claudeInstance(unsupported),
      auth: { status: "authenticated", email: "alice@example.com", workspaceId: "teamA" },
    };
    const peerTeamB: ServerProvider = {
      ...claudeInstance(limitsAt(15)),
      auth: { status: "authenticated", email: "alice@example.com", workspaceId: "teamB" },
    };
    const peerNoWorkspace: ServerProvider = {
      ...claudeInstance(limitsAt(35)),
      auth: { status: "authenticated", email: "alice@example.com" },
    };
    const reverseAmbiguous = resolveThreadDetailsLimits(instanceId, null, [localTeamA], [], now, {
      currentEnvironmentId: workId,
      otherEnvironments: [
        { environmentId: homeId, label: "Home", providers: [peerTeamB], sources: [] },
        { environmentId: vpsId, label: "VPS", providers: [peerNoWorkspace], sources: [] },
      ],
    });
    expect(reverseAmbiguous).toEqual({ kind: "instance", limits: unsupported });

    const localHubA: ServerProvider = {
      ...claudeInstance(unsupported),
      auth: {
        status: "authenticated",
        type: "customEndpoint",
        endpoint: "http://hub-a.local:8317",
      },
    };
    const peerHubB: ServerProvider = {
      ...claudeInstance(unsupported),
      auth: {
        status: "authenticated",
        type: "customEndpoint",
        endpoint: "http://hub-b.local:8317",
      },
    };
    const hubBSources = [
      hub("Hub", [{ id: "b.json", limits: limitsAt(10) }], "http://hub-b.local:8317"),
    ];
    const crossHub = resolveThreadDetailsLimits(instanceId, null, [localHubA], [], now, {
      currentEnvironmentId: workId,
      otherEnvironments: [
        { environmentId: homeId, label: "Home", providers: [peerHubB], sources: hubBSources },
      ],
    });
    expect(crossHub).toEqual({ kind: "instance", limits: unsupported });
  });

  it("filters peer windows before picking freshest peer and supports peer hub pools", () => {
    const antigravity = ProviderDriverKind.make("antigravity");
    const agInstanceId = ProviderInstanceId.make("antigravity");
    const workId = EnvironmentId.make("env:work");
    const olderPeerId = EnvironmentId.make("env:older");
    const newerPeerId = EnvironmentId.make("env:newer");
    const hubPeerId = EnvironmentId.make("env:hub");

    const workProvider: ServerProvider = {
      ...claudeInstance(unsupported),
      instanceId: agInstanceId,
      driver: antigravity,
      auth: { status: "authenticated" },
    };
    const olderPeerProvider: ServerProvider = {
      ...claudeInstance({
        checkedAt: "2026-10-30T11:50:00.000Z",
        windows: [{ id: "gemini-5h", kind: "session", label: "Gemini · 5-hour", usedPercent: 12 }],
      }),
      instanceId: agInstanceId,
      driver: antigravity,
      auth: { status: "authenticated", email: "user@example.com" },
    };
    const newerThirdPartyOnlyProvider: ServerProvider = {
      ...claudeInstance({
        checkedAt: "2026-10-30T11:59:59.000Z",
        windows: [
          { id: "3p-weekly", kind: "weekly", label: "Claude & GPT · Weekly", usedPercent: 90 },
        ],
      }),
      instanceId: agInstanceId,
      driver: antigravity,
      auth: { status: "authenticated", email: "user@example.com" },
    };

    const picked = resolveThreadDetailsLimits(
      agInstanceId,
      "gemini-4-neon",
      [workProvider],
      [],
      now,
      {
        currentEnvironmentId: workId,
        otherEnvironments: [
          {
            environmentId: olderPeerId,
            label: "Older",
            providers: [olderPeerProvider],
            sources: [],
          },
          {
            environmentId: newerPeerId,
            label: "Newer",
            providers: [newerThirdPartyOnlyProvider],
            sources: [],
          },
        ],
      },
    );
    expect(picked?.kind).toBe("instance");
    if (picked?.kind === "instance") {
      expect(picked.sourceLabel).toBe("Older");
      expect(picked.limits.windows.map((w) => w.id)).toEqual(["gemini-5h"]);
    }

    const sharedHubOrigin = "https://hub.example.com";
    const localSharedHubProvider: ServerProvider = {
      ...claudeInstance(unsupported),
      auth: { status: "authenticated", type: "customEndpoint", endpoint: sharedHubOrigin },
    };
    const peerHubProvider: ServerProvider = {
      ...claudeInstance(unsupported),
      auth: { status: "authenticated", type: "customEndpoint", endpoint: sharedHubOrigin },
    };
    const peerHubSources = [
      {
        ...hub("PeerHub", [{ id: "a.json", limits: limitsAt(25) }]),
        origin: sharedHubOrigin,
      },
    ];
    const fromPeerHub = resolveThreadDetailsLimits(
      instanceId,
      null,
      [localSharedHubProvider],
      [],
      now,
      {
        currentEnvironmentId: workId,
        otherEnvironments: [
          {
            environmentId: hubPeerId,
            label: "Home",
            providers: [peerHubProvider],
            sources: peerHubSources,
          },
        ],
      },
    );
    expect(fromPeerHub?.kind).toBe("pool");
    if (fromPeerHub?.kind === "pool") {
      expect(fromPeerHub.sourceLabel).toBe("Home");
      expect(fromPeerHub.windows.map((w) => [w.label, w.remainingPercent])).toEqual([
        ["Session", 75],
      ]);
    }
  });

  it("keeps Antigravity hub pools filtered by active model even when a fresher signed-in login joins", () => {
    const antigravity = ProviderDriverKind.make("antigravity");
    const agInstanceId = ProviderInstanceId.make("antigravity");
    const hubBackedProvider: ServerProvider = {
      ...claudeInstance(unsupported),
      instanceId: agInstanceId,
      driver: antigravity,
      auth: {
        status: "authenticated",
        type: "customEndpoint",
        endpoint: "http://127.0.0.1:8317",
      },
    };
    const signedInProvider: ServerProvider = {
      ...claudeInstance({
        checkedAt: "2026-10-30T11:59:59.000Z",
        windows: [
          { id: "gemini-5h", kind: "session", label: "Gemini · 5-hour", usedPercent: 10 },
          { id: "3p-5h", kind: "session", label: "Claude & GPT · 5-hour", usedPercent: 80 },
        ],
      }),
      instanceId: ProviderInstanceId.make("antigravity-signed-in"),
      driver: antigravity,
      auth: { status: "authenticated", email: "user@example.com" },
    };
    const agHub: UsageLimitSourceSnapshot = {
      id: UsageLimitSourceId.make("ag-hub"),
      kind: "cliproxy",
      label: "AG Hub",
      origin: "http://127.0.0.1:8317",
      checkedAt,
      accounts: [
        {
          id: "ag.json",
          driver: antigravity,
          email: "user@example.com",
          usageLimits: {
            checkedAt: "2026-10-30T11:50:00.000Z",
            windows: [
              { id: "gemini-5h", kind: "session", label: "Gemini · 5-hour", usedPercent: 20 },
              { id: "3p-5h", kind: "session", label: "Claude & GPT · 5-hour", usedPercent: 95 },
            ],
          },
        },
      ],
    };

    const resolved = resolveThreadDetailsLimits(
      agInstanceId,
      "gemini-4-neon",
      [hubBackedProvider, signedInProvider],
      [agHub],
      now,
    );
    expect(resolved?.kind).toBe("pool");
    if (resolved?.kind === "pool") {
      expect(resolved.windows.map((w) => w.id)).toEqual(["gemini-5h"]);
    }
  });

  it("matches Codex hiddenLimitWindows by window kind and normalizes Cursor instance windows", () => {
    const codexId = ProviderInstanceId.make("codex");
    const codexProvider: ServerProvider = {
      ...claudeInstance({
        checkedAt,
        windows: [
          { id: "primary", kind: "session", label: "5h", usedPercent: 20 },
          { id: "secondary", kind: "weekly", label: "Weekly", usedPercent: 40 },
        ],
      }),
      instanceId: codexId,
      driver: codex,
      auth: { status: "authenticated" },
    };
    const codexResolved = resolveThreadDetailsLimits(codexId, null, [codexProvider], [], now, {
      hiddenWindowKeys: ["codex:session"],
    });
    expect(codexResolved?.kind).toBe("instance");
    if (codexResolved?.kind === "instance") {
      expect(codexResolved.limits.windows.map((w) => w.id)).toEqual(["secondary"]);
    }

    // Duplicate Codex kinds mirror /usage: first weekly is `codex:weekly`, second is `codex:weekly:secondary`.
    const codexDuplicateWeekly: ServerProvider = {
      ...claudeInstance({
        checkedAt,
        windows: [
          { id: "primary", kind: "weekly", label: "Weekly A", usedPercent: 20 },
          { id: "secondary", kind: "weekly", label: "Weekly B", usedPercent: 40 },
        ],
      }),
      instanceId: codexId,
      driver: codex,
      auth: { status: "authenticated" },
    };
    const codexDupResolved = resolveThreadDetailsLimits(
      codexId,
      null,
      [codexDuplicateWeekly],
      [],
      now,
      { hiddenWindowKeys: ["codex:weekly"] },
    );
    expect(codexDupResolved?.kind).toBe("instance");
    if (codexDupResolved?.kind === "instance") {
      expect(codexDupResolved.limits.windows.map((w) => w.id)).toEqual(["secondary"]);
    }

    const cursor = ProviderDriverKind.make("cursor");
    const cursorId = ProviderInstanceId.make("cursor");
    const cursorProvider: ServerProvider = {
      ...claudeInstance({
        checkedAt,
        windows: [
          { id: "totalPercentUsed", kind: "monthly", label: "Overall", usedPercent: 30 },
          { id: "apiPercentUsed", kind: "monthly", label: "API", usedPercent: 25 },
          { id: "autoPercentUsed", kind: "monthly", label: "Auto", usedPercent: 35 },
        ],
      }),
      instanceId: cursorId,
      driver: cursor,
      auth: { status: "authenticated" },
    };
    const cursorResolved = resolveThreadDetailsLimits(cursorId, null, [cursorProvider], [], now);
    expect(cursorResolved?.kind).toBe("instance");
    if (cursorResolved?.kind === "instance") {
      expect(cursorResolved.limits.windows.map((w) => w.id)).toEqual([
        "autoPercentUsed",
        "apiPercentUsed",
      ]);
    }
  });

  it("does not bypass a known local workspace via shared endpoint and isolates loopback hubs per machine", () => {
    const workId = EnvironmentId.make("env:work");
    const homeId = EnvironmentId.make("env:home");
    const teamBId = EnvironmentId.make("env:team-b");

    // 1. Known local workspace + shared public endpoint must reject an unlabelled peer (no email/workspace).
    const localWorkspaceEndpoint: ServerProvider = {
      ...claudeInstance(unsupported),
      auth: {
        status: "authenticated",
        type: "customEndpoint",
        endpoint: "https://hub.example.com",
        email: "alice@example.com",
        workspaceId: "teamA",
      },
    };
    const peerOtherWorkspace: ServerProvider = {
      ...claudeInstance({
        checkedAt,
        windows: [{ id: "five_hour", kind: "session", label: "5-hour", usedPercent: 10 }],
      }),
      auth: {
        status: "authenticated",
        type: "customEndpoint",
        endpoint: "https://hub.example.com",
        email: "alice@example.com",
        workspaceId: "teamB",
      },
    };
    const peerUnlabelledSameEndpoint: ServerProvider = {
      ...claudeInstance({
        checkedAt,
        windows: [{ id: "five_hour", kind: "session", label: "5-hour", usedPercent: 25 }],
      }),
      auth: {
        status: "authenticated",
        type: "customEndpoint",
        endpoint: "https://hub.example.com",
      },
    };
    const workspaceEndpointResolved = resolveThreadDetailsLimits(
      instanceId,
      null,
      [localWorkspaceEndpoint],
      [],
      now,
      {
        currentEnvironmentId: workId,
        otherEnvironments: [
          { environmentId: teamBId, label: "Team B", providers: [peerOtherWorkspace], sources: [] },
          {
            environmentId: homeId,
            label: "Home",
            providers: [peerUnlabelledSameEndpoint],
            sources: [],
          },
        ],
      },
    );
    expect(workspaceEndpointResolved).toEqual({ kind: "instance", limits: unsupported });

    // 2. Two machines each running a loopback hub on 127.0.0.1:8317 must never cross-borrow quotas.
    const localLoopbackHub: ServerProvider = {
      ...claudeInstance(unsupported),
      auth: { status: "authenticated", type: "customEndpoint", endpoint: "http://127.0.0.1:8317" },
    };
    const peerLoopbackHub: ServerProvider = {
      ...claudeInstance(unsupported),
      auth: { status: "authenticated", type: "customEndpoint", endpoint: "http://127.0.0.1:8317" },
    };
    const peerLoopbackSource: UsageLimitSourceSnapshot = {
      id: UsageLimitSourceId.make("home-local-hub"),
      kind: "cliproxy",
      label: "Local Hub",
      origin: "http://127.0.0.1:8317",
      checkedAt,
      accounts: [
        {
          id: "claude.json",
          driver: claude,
          usageLimits: {
            checkedAt,
            windows: [{ id: "five_hour", kind: "session", label: "5-hour", usedPercent: 25 }],
          },
        },
      ],
    };
    const loopbackResolved = resolveThreadDetailsLimits(
      instanceId,
      null,
      [localLoopbackHub],
      [],
      now,
      {
        currentEnvironmentId: workId,
        otherEnvironments: [
          {
            environmentId: homeId,
            label: "Home",
            providers: [peerLoopbackHub],
            sources: [peerLoopbackSource],
          },
        ],
      },
    );
    expect(loopbackResolved).toEqual({ kind: "instance", limits: unsupported });
  });

  it("matches a Magpie-pinned provider's own login instead of pooling all Magpie accounts", () => {
    const { usageLimits: _strippedNative, ...baseClaude } = claudeInstance(unsupported);
    const pinnedProvider: ServerProvider = {
      ...baseClaude,
      usageLimitSource: "magpie",
      auth: { status: "authenticated", email: "alice@example.com" },
    };
    const magpieSource: UsageLimitSourceSnapshot = {
      id: UsageLimitSourceId.make("magpie"),
      kind: "magpie",
      label: "Magpie",
      origin: "http://127.0.0.1:3100",
      checkedAt,
      accounts: [
        {
          id: "claude:alice@example.com",
          driver: claude,
          email: "alice@example.com",
          usageLimits: {
            checkedAt,
            windows: [{ id: "five_hour", kind: "session", label: "5-hour", usedPercent: 18 }],
          },
        },
        {
          id: "claude:bob@example.com",
          driver: claude,
          email: "bob@example.com",
          usageLimits: {
            checkedAt,
            windows: [{ id: "five_hour", kind: "session", label: "5-hour", usedPercent: 88 }],
          },
        },
      ],
    };
    const resolved = resolveThreadDetailsLimits(
      instanceId,
      null,
      [pinnedProvider],
      [magpieSource],
      now,
    );
    expect(resolved?.kind).toBe("instance");
    if (resolved?.kind === "instance") {
      expect(resolved.limits.windows[0]?.usedPercent).toBe(18);
    }
  });
});

describe("resolveThreadHttpQuotas", () => {
  it("shows only the quota accounts bound to the thread's provider instance", () => {
    const window = { id: "monthly", kind: "monthly", label: "Monthly", usedPercent: 35 } as const;
    const source: UsageLimitSourceSnapshot = {
      id: UsageLimitSourceId.make("quota"),
      kind: "http",
      label: "Quota server",
      checkedAt,
      accounts: [],
      quotaAccounts: [
        { id: "bound", label: "Work plan", providerInstanceId: instanceId, windows: [window] },
        { id: "unbound", label: "Unbound", windows: [window] },
        {
          id: "other",
          label: "Other plan",
          providerInstanceId: ProviderInstanceId.make("other"),
          windows: [window],
        },
      ],
    };
    expect(
      resolveThreadHttpQuotas(instanceId, [source]).map((quota) => quota.accountLabel),
    ).toEqual(["Work plan"]);
    expect(resolveThreadHttpQuotas(null, [source])).toEqual([]);
  });
});
