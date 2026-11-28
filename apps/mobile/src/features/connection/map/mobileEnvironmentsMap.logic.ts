import type {
  ConnectionRouteKind,
  ConnectionRouteTransport,
  EnvironmentConnectionPhase,
} from "@t3tools/client-runtime/connection";
import { peerLinkHealth, type PeerLinkHealth } from "@t3tools/client-runtime/state/peerLinks";
import {
  AuthMcpClientAccess,
  type EnvironmentId,
  type EnvironmentMachineKind,
  type PeerLinkSummary,
} from "@t3tools/contracts";
import type * as DateTime from "effect/DateTime";

export type MobileMapRouteState =
  | "in-use"
  | "standby"
  | "trying"
  | "down"
  | "idle"
  | "refused";

export interface MobileMapRoute {
  readonly id: string;
  readonly kind: ConnectionRouteKind;
  readonly transport: ConnectionRouteTransport;
  readonly label: string;
  readonly address: string | null;
  readonly state: MobileMapRouteState;
}

export interface MobileMapHostInput {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly systemLabel: string;
  readonly machine: EnvironmentMachineKind;
  readonly phase: EnvironmentConnectionPhase;
  readonly enabled: boolean;
  readonly isRelayManaged: boolean;
  readonly serverVersion: string | null;
  readonly routes: ReadonlyArray<Omit<MobileMapRoute, "state">>;
  readonly activeRouteId: string | null;
  readonly refusedRouteIds: ReadonlyArray<string>;
  readonly canLink: boolean;
  readonly outgoingLinks: ReadonlyArray<PeerLinkSummary>;
}

export interface MobileMapOfferedHost {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machine: EnvironmentMachineKind;
  readonly availability: "checking" | "online" | "offline" | "error";
}

export interface MobileMapHostNode {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly systemLabel: string;
  readonly machine: EnvironmentMachineKind;
  readonly phase: EnvironmentConnectionPhase;
  readonly enabled: boolean;
  readonly isRelayManaged: boolean;
  readonly serverVersion: string | null;
  readonly routes: ReadonlyArray<MobileMapRoute>;
  readonly primaryRoute: MobileMapRoute | null;
  readonly canLink: boolean;
  readonly peerCount: number;
  readonly hasAttentionPeer: boolean;
}

export interface MobileMapPeerEdge {
  readonly id: string;
  readonly fromId: EnvironmentId;
  readonly toId: EnvironmentId;
  readonly fromLabel: string;
  readonly toLabel: string;
  readonly bidirectional: boolean;
  readonly health: PeerLinkHealth;
  readonly needsAttention: boolean;
  readonly accessLevel: 1 | 2 | 3 | 4 | 5;
  readonly access: AuthMcpClientAccess | null;
  /** Non-overlapping lane index for vertical rail / horizontal arc routing. */
  readonly laneIndex: number;
  /** Whether both endpoints exist in the saved hosts list. */
  readonly internal: boolean;
}

export interface MobileEnvironmentMapModel {
  readonly hosts: ReadonlyArray<MobileMapHostNode>;
  readonly offered: ReadonlyArray<MobileMapOfferedHost>;
  readonly peerEdges: ReadonlyArray<MobileMapPeerEdge>;
  readonly onlineCount: number;
  readonly peerLinkCount: number;
  readonly attentionCount: number;
}

function resolveRouteState(input: {
  readonly phase: EnvironmentConnectionPhase;
  readonly enabled: boolean;
  readonly routeId: string;
  readonly activeRouteId: string | null;
  readonly refusedRouteIds: ReadonlyArray<string>;
}): MobileMapRouteState {
  if (input.refusedRouteIds.includes(input.routeId)) return "refused";
  if (!input.enabled) return "idle";
  switch (input.phase) {
    case "connected":
      return input.routeId === input.activeRouteId ? "in-use" : "standby";
    case "connecting":
      return "trying";
    case "unsupported":
    case "available":
      return "idle";
    case "reconnecting":
    case "error":
    case "offline":
      return "down";
  }
}

export function peerAccessMeterLevel(
  access: AuthMcpClientAccess | null | undefined,
): 1 | 2 | 3 | 4 | 5 {
  switch (access) {
    case "full-access":
      return 5;
    case "auto":
      return 4;
    case "auto-accept-edits":
      return 3;
    case "approval-required":
      return 2;
    case "read-only":
    default:
      return 1;
  }
}

function healthTroubleRank(health: PeerLinkHealth): number {
  switch (health.kind) {
    case "expired":
      return 0;
    case "failing":
      return 1;
    case "unreachable":
      return 2;
    case "reachable":
      return health.expiresInDays !== null ? 3 : 4;
  }
}

export function peerHealthNeedsAttention(health: PeerLinkHealth): boolean {
  return health.kind !== "reachable" || health.expiresInDays !== null;
}

function worseHealth(a: PeerLinkHealth, b: PeerLinkHealth): PeerLinkHealth {
  return healthTroubleRank(a) <= healthTroubleRank(b) ? a : b;
}

function strongerAccess(
  a: AuthMcpClientAccess | null,
  b: AuthMcpClientAccess | null,
): AuthMcpClientAccess | null {
  return peerAccessMeterLevel(a) >= peerAccessMeterLevel(b) ? a : b;
}

/** Assigns non-overlapping lane indices to intervals over vertical/horizontal host indices. */
function assignPeerLanes(
  edges: ReadonlyArray<Omit<MobileMapPeerEdge, "laneIndex">>,
  hostIndexById: ReadonlyMap<EnvironmentId, number>,
): ReadonlyArray<MobileMapPeerEdge> {
  const internalSpans = edges
    .map((edge, idx) => {
      const a = hostIndexById.get(edge.fromId);
      const b = hostIndexById.get(edge.toId);
      if (a === undefined || b === undefined) {
        return { idx, min: -1, max: -1, span: Number.POSITIVE_INFINITY };
      }
      const min = Math.min(a, b);
      const max = Math.max(a, b);
      return { idx, min, max, span: max - min };
    })
    .sort((left, right) => left.span - right.span || left.min - right.min);

  const laneIntervals: Array<Array<readonly [number, number]>> = [];
  const laneByEdgeIdx = new Map<number, number>();

  for (const item of internalSpans) {
    if (item.min < 0) {
      laneByEdgeIdx.set(item.idx, 0);
      continue;
    }
    let chosenLane = 0;
    while (chosenLane < laneIntervals.length) {
      const occupied = laneIntervals[chosenLane]!;
      const collides = occupied.some(([s, e]) => item.min < e && s < item.max);
      if (!collides) break;
      chosenLane += 1;
    }
    if (chosenLane === laneIntervals.length) {
      laneIntervals.push([]);
    }
    laneIntervals[chosenLane]!.push([item.min, item.max]);
    laneByEdgeIdx.set(item.idx, chosenLane);
  }

  return edges.map((edge, idx) => ({
    ...edge,
    laneIndex: laneByEdgeIdx.get(idx) ?? 0,
  }));
}

export function buildMobileEnvironmentMapModel(input: {
  readonly hosts: ReadonlyArray<MobileMapHostInput>;
  readonly offered: ReadonlyArray<MobileMapOfferedHost>;
  readonly now: DateTime.Utc;
}): MobileEnvironmentMapModel {
  const hostById = new Map(input.hosts.map((host) => [host.environmentId, host]));

  // Collapse reciprocal peer links (A -> B and B -> A) into one bidirectional edge.
  const directedEdges: Array<{
    readonly fromId: EnvironmentId;
    readonly toId: EnvironmentId;
    readonly toLabel: string;
    readonly health: PeerLinkHealth;
    readonly access: AuthMcpClientAccess | null;
  }> = [];

  for (const host of input.hosts) {
    for (const link of host.outgoingLinks) {
      if (link.environmentId === host.environmentId) continue;
      directedEdges.push({
        fromId: host.environmentId,
        toId: link.environmentId,
        toLabel: hostById.get(link.environmentId)?.label ?? link.label,
        health: peerLinkHealth(link, input.now),
        access: link.access ?? null,
      });
    }
  }

  const pairLookup = new Map<string, (typeof directedEdges)[number]>();
  for (const edge of directedEdges) {
    pairLookup.set(`${edge.fromId}->${edge.toId}`, edge);
  }

  const consumed = new Set<string>();
  const mergedEdges: Array<Omit<MobileMapPeerEdge, "laneIndex">> = [];

  for (const edge of directedEdges) {
    const forwardKey = `${edge.fromId}->${edge.toId}`;
    if (consumed.has(forwardKey)) continue;
    consumed.add(forwardKey);

    const reverseKey = `${edge.toId}->${edge.fromId}`;
    const reverse = pairLookup.get(reverseKey);
    if (reverse !== undefined && !consumed.has(reverseKey)) {
      consumed.add(reverseKey);
      const health = worseHealth(edge.health, reverse.health);
      const access = strongerAccess(edge.access, reverse.access);
      mergedEdges.push({
        id: `pair:${edge.fromId}<->${edge.toId}`,
        fromId: edge.fromId,
        toId: edge.toId,
        fromLabel: hostById.get(edge.fromId)?.label ?? edge.fromId,
        toLabel: edge.toLabel,
        bidirectional: true,
        health,
        needsAttention: peerHealthNeedsAttention(health),
        accessLevel: peerAccessMeterLevel(access),
        access,
        internal: hostById.has(edge.fromId) && hostById.has(edge.toId),
      });
    } else {
      mergedEdges.push({
        id: `link:${edge.fromId}->${edge.toId}`,
        fromId: edge.fromId,
        toId: edge.toId,
        fromLabel: hostById.get(edge.fromId)?.label ?? edge.fromId,
        toLabel: edge.toLabel,
        bidirectional: false,
        health: edge.health,
        needsAttention: peerHealthNeedsAttention(edge.health),
        accessLevel: peerAccessMeterLevel(edge.access),
        access: edge.access,
        internal: hostById.has(edge.fromId) && hostById.has(edge.toId),
      });
    }
  }

  const peerCountByHost = new Map<EnvironmentId, number>();
  const attentionByHost = new Map<EnvironmentId, boolean>();
  for (const edge of mergedEdges) {
    peerCountByHost.set(edge.fromId, (peerCountByHost.get(edge.fromId) ?? 0) + 1);
    if (edge.needsAttention) attentionByHost.set(edge.fromId, true);
    if (hostById.has(edge.toId)) {
      peerCountByHost.set(edge.toId, (peerCountByHost.get(edge.toId) ?? 0) + 1);
      if (edge.needsAttention) attentionByHost.set(edge.toId, true);
    }
  }

  const hosts: MobileMapHostNode[] = input.hosts.map((host) => {
    const routes: MobileMapRoute[] = host.routes.map((route) => ({
      ...route,
      state: resolveRouteState({
        phase: host.phase,
        enabled: host.enabled,
        routeId: route.id,
        activeRouteId: host.activeRouteId,
        refusedRouteIds: host.refusedRouteIds,
      }),
    }));
    const primaryRoute =
      routes.find((route) => route.state === "in-use") ??
      routes.find((route) => route.state === "trying") ??
      routes[0] ??
      null;
    return {
      environmentId: host.environmentId,
      label: host.label,
      systemLabel: host.systemLabel,
      machine: host.machine,
      phase: host.phase,
      enabled: host.enabled,
      isRelayManaged: host.isRelayManaged,
      serverVersion: host.serverVersion,
      routes,
      primaryRoute,
      canLink: host.canLink,
      peerCount: peerCountByHost.get(host.environmentId) ?? 0,
      hasAttentionPeer: attentionByHost.get(host.environmentId) === true,
    };
  });

  const hostIndexById = new Map(hosts.map((host, index) => [host.environmentId, index]));
  const peerEdges = assignPeerLanes(mergedEdges, hostIndexById);

  return {
    hosts,
    offered: input.offered,
    peerEdges,
    onlineCount: hosts.filter((host) => host.enabled && host.phase === "connected").length,
    peerLinkCount: peerEdges.length,
    attentionCount: peerEdges.filter((edge) => edge.needsAttention).length,
  };
}

export function peerEdgesForHost(
  edges: ReadonlyArray<MobileMapPeerEdge>,
  environmentId: EnvironmentId,
): ReadonlyArray<MobileMapPeerEdge> {
  return edges.filter((edge) => edge.fromId === environmentId || edge.toId === environmentId);
}
