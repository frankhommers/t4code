import {
  type AuthMcpClientAccess,
  EnvironmentId,
  type PeerLinkSummary,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  buildMobileEnvironmentMapModel,
  peerAccessMeterLevel,
  peerEdgesForHost,
  type MobileMapHostInput,
} from "./mobileEnvironmentsMap.logic";

const NOW = DateTime.makeUnsafe("2026-11-29T00:00:00.000Z");

const ENV_WORK = EnvironmentId.make("env-work");
const ENV_MBA = EnvironmentId.make("env-mba");
const ENV_HOME = EnvironmentId.make("env-home");
const ENV_US4 = EnvironmentId.make("env-us4");

function makeHost(
  environmentId: EnvironmentId,
  label: string,
  overrides: Partial<MobileMapHostInput> = {},
): MobileMapHostInput {
  return {
    environmentId,
    label,
    systemLabel: label,
    machine: "laptop",
    phase: "connected",
    enabled: true,
    isRelayManaged: true,
    serverVersion: "0.1.13-t4.20",
    routes: [
      {
        id: `relay:${environmentId}`,
        kind: "relay",
        transport: "relay-self-hosted",
        label: "T4 Connect",
        address: null,
      },
    ],
    activeRouteId: `relay:${environmentId}`,
    refusedRouteIds: [],
    canLink: true,
    outgoingLinks: [],
    ...overrides,
  };
}

function makeLink(
  environmentId: EnvironmentId,
  label: string,
  overrides: {
    readonly access?: AuthMcpClientAccess;
    readonly expiresAt?: DateTime.Utc;
    readonly status?: PeerLinkSummary["status"];
  } = {},
): PeerLinkSummary {
  return {
    environmentId,
    label,
    urls: [`https://${label}.test`],
    linkedAt: DateTime.makeUnsafe("2026-11-01T00:00:00.000Z"),
    expiresAt: overrides.expiresAt ?? DateTime.makeUnsafe("2028-01-01T00:00:00.000Z"),
    status: overrides.status ?? "reachable",
    access: overrides.access ?? "full-access",
    lastReachedAt: null,
    lastError: null,
  };
}

describe("buildMobileEnvironmentMapModel", () => {
  it("merges reciprocal peer links into a single bidirectional edge and assigns non-overlapping lanes", () => {
    const model = buildMobileEnvironmentMapModel({
      now: NOW,
      offered: [],
      hosts: [
        makeHost(ENV_WORK, "Work", {
          outgoingLinks: [
            makeLink(ENV_HOME, "Home", { access: "full-access" }),
            makeLink(ENV_US4, "US4", {
              access: "read-only",
              expiresAt: DateTime.makeUnsafe("2026-12-01T12:00:00.000Z"),
            }),
          ],
        }),
        makeHost(ENV_MBA, "Work-MBA", {
          routes: [
            {
              id: "lan:1",
              kind: "lan",
              transport: "lan",
              label: "LAN",
              address: "198.18.0.1:3773",
            },
            {
              id: "relay:mba",
              kind: "relay",
              transport: "relay-self-hosted",
              label: "T4 Connect",
              address: null,
            },
          ],
          activeRouteId: "lan:1",
        }),
        makeHost(ENV_HOME, "Home", {
          outgoingLinks: [makeLink(ENV_WORK, "Work", { access: "auto" })],
        }),
        makeHost(ENV_US4, "US4", { machine: "cloud" }),
      ],
    });

    expect(model.onlineCount).toBe(4);
    expect(model.peerLinkCount).toBe(2);
    expect(model.attentionCount).toBe(1);

    const workHome = model.peerEdges.find((edge) => edge.bidirectional);
    expect(workHome).toMatchObject({
      fromId: ENV_WORK,
      toId: ENV_HOME,
      bidirectional: true,
      access: "full-access",
      accessLevel: 5,
      needsAttention: false,
      internal: true,
    });

    const workUs4 = model.peerEdges.find((edge) => !edge.bidirectional);
    expect(workUs4).toMatchObject({
      fromId: ENV_WORK,
      toId: ENV_US4,
      bidirectional: false,
      access: "read-only",
      accessLevel: 1,
      needsAttention: true,
      internal: true,
    });

    // Overlapping spans [0, 2] and [0, 3] must get distinct rail lanes.
    expect(workHome?.laneIndex).not.toBe(workUs4?.laneIndex);

    const mba = model.hosts.find((host) => host.environmentId === ENV_MBA);
    expect(mba?.primaryRoute?.state).toBe("in-use");
    expect(mba?.primaryRoute?.kind).toBe("lan");
    expect(mba?.routes[1]?.state).toBe("standby");

    expect(peerEdgesForHost(model.peerEdges, ENV_WORK)).toHaveLength(2);
    expect(peerEdgesForHost(model.peerEdges, ENV_MBA)).toHaveLength(0);
  });

  it("maps access levels monotonically from read-only to full-access", () => {
    expect(peerAccessMeterLevel("read-only")).toBe(1);
    expect(peerAccessMeterLevel("approval-required")).toBe(2);
    expect(peerAccessMeterLevel("auto-accept-edits")).toBe(3);
    expect(peerAccessMeterLevel("auto")).toBe(4);
    expect(peerAccessMeterLevel("full-access")).toBe(5);
    expect(peerAccessMeterLevel(null)).toBe(1);
  });
});
