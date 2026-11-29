import * as NodeOS from "node:os";

import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import type { PeerLinkTailnetRoute, PeerLinkTransport } from "@t3tools/contracts";
import {
  isLocalLoopbackHost,
  isTailnetHost,
  isWildcardHost,
} from "@t3tools/shared/hostClassification";
import {
  isTailscaleIpv4Address,
  type TailscalePeer,
  type TailscaleStatus,
} from "@t3tools/tailscale";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpServer from "effect/http/HttpServer";

import type * as ServerConfig from "../config.ts";
import { isLoopbackHost, tailscaleInterfaceIpv4Addresses } from "../startupAccess.ts";
import type * as TailscaleHost from "../tailscale/TailscaleHost.ts";

type NetworkInterfacesMap = ReturnType<typeof NodeOS.networkInterfaces>;

const IPV4_ADDRESS = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u;
const TAILNET_NODE_ID = /^\S{1,128}$/u;
const MAX_CACHED_TAILNET_AGENTS = 4;

/**
 * An RFC 1918 address, as a home or office LAN hands out. Not the shared
 * 100.64.0.0/10 space carrier-grade NAT uses, nor test ranges: plain http to
 * those can cross networks the user doesn't control.
 */
export const isRfc1918LanAddress = (host: string): boolean => {
  const octets = IPV4_ADDRESS.exec(host)?.slice(1).map(Number);
  if (octets === undefined || octets.some((octet) => octet > 255)) return false;
  const [first, second] = octets as [number, number];
  return (
    first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168)
  );
};

/**
 * Parses a plain `http://100.x.x.x[:port]` origin in Tailscale's 100.64.0.0/10 range.
 * Rejects userinfo, paths, queries, fragments, and non-IPv4 hosts so stored and advertised
 * tailnet routes stay normalized origins.
 */
export const parseTailnetIpv4Origin = (
  raw: string,
): { readonly origin: string; readonly ip: string } | null => {
  const trimmed = raw.trim();
  const parsed = URL.parse(trimmed);
  if (
    parsed === null ||
    parsed.protocol !== "http:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    (parsed.pathname !== "/" && parsed.pathname !== "") ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    !isTailscaleIpv4Address(parsed.hostname)
  ) {
    return null;
  }
  return { origin: parsed.origin, ip: parsed.hostname };
};

export const isTailnetIpv4Origin = (raw: string): boolean => parseTailnetIpv4Origin(raw) !== null;

export const formatTailnetRouteHeader = (route: PeerLinkTailnetRoute | null): string =>
  route === null ? "none" : `${route.nodeId} ${route.url}`;

export type ParsedTailnetRouteHeader =
  | { readonly kind: "clear" }
  | { readonly kind: "route"; readonly route: PeerLinkTailnetRoute };

export const parseTailnetRouteHeader = (
  header: string | undefined,
): ParsedTailnetRouteHeader | null => {
  if (header === undefined) return null;
  const trimmed = header.trim();
  if (trimmed === "none") return { kind: "clear" };
  const spaceIndex = trimmed.indexOf(" ");
  if (spaceIndex <= 0) return null;
  const nodeId = trimmed.slice(0, spaceIndex).trim();
  const rawUrl = trimmed.slice(spaceIndex + 1).trim();
  if (!TAILNET_NODE_ID.test(nodeId)) return null;
  const parsed = parseTailnetIpv4Origin(rawUrl);
  if (parsed === null) return null;
  return { kind: "route", route: { nodeId, url: parsed.origin } };
};

export interface VerifiedOutboundTailnetRoute {
  readonly origin: string;
  readonly targetIp: string;
  readonly localIpv4: string;
  readonly peer: TailscalePeer;
}

/**
 * Fail-closed send-time check for plain `http://100.x:<port>` peer links: requires a Running
 * tailnet, a non-shared peer owning that IP (matching `expectedNodeId` unless pairing), and
 * an active local Tailscale interface IP so credentials cannot leak onto a default route.
 */
export const verifyOutboundTailnetRoute = (input: {
  readonly url: string;
  readonly expectedNodeId?: string | null;
  readonly allowUnboundPeer?: boolean;
  readonly status: TailscaleStatus | null;
  readonly interfaces: NetworkInterfacesMap;
}): VerifiedOutboundTailnetRoute | null => {
  const parsed = parseTailnetIpv4Origin(input.url);
  if (parsed === null) return null;
  const { status } = input;
  if (status === null || status.backendState !== "Running") return null;

  const expectedNodeId = input.expectedNodeId?.trim() ?? "";
  if (expectedNodeId === "" && input.allowUnboundPeer !== true) return null;

  const peer = status.peers.find(
    (candidate) =>
      !candidate.sharedIn &&
      candidate.tailnetIpv4Addresses.includes(parsed.ip) &&
      (expectedNodeId === "" || candidate.stableNodeId === expectedNodeId),
  );
  if (peer === undefined) return null;

  const statusLocalIps = new Set(status.tailnetIpv4Addresses);
  const activeLocalIps = tailscaleInterfaceIpv4Addresses(input.interfaces, statusLocalIps);
  const localIpv4 = status.tailnetIpv4Addresses.find((ip) => activeLocalIps.has(ip));
  if (localIpv4 === undefined) return null;

  return {
    origin: parsed.origin,
    targetIp: parsed.ip,
    localIpv4,
    peer,
  };
};

const normalizedHostname = (raw: string): string | null => {
  const parsed = URL.parse(raw);
  if (parsed === null || parsed.hostname === "") return null;
  return parsed.hostname
    .replace(/^\[(.*)\]$/u, "$1")
    .replace(/\.+$/u, "")
    .toLowerCase();
};

const matchesRelayTunnelHost = (hostname: string, relayUrl: string): boolean => {
  const relayHost = normalizedHostname(relayUrl);
  if (relayHost === null) return false;
  if (hostname === relayHost || hostname.endsWith(`.${relayHost}`)) return true;
  const relayParts = relayHost.split(".");
  if (relayParts.length < 3) return false;
  const parentDomain = relayParts.slice(1).join(".");
  if (!hostname.endsWith(`.${parentDomain}`)) return false;
  const prefix = hostname.slice(0, hostname.length - parentDomain.length - 1);
  if (prefix.includes(".")) return false;
  return /^(t3|t4)-[a-f0-9]{6,}$/u.test(prefix) || /^(connect|relay)\./u.test(relayHost);
};

export const classifyPeerLinkTransport = (input: {
  readonly url: string;
  readonly tailscaleStatus: TailscaleStatus | null;
  readonly relayUrls?: ReadonlyArray<string>;
}): PeerLinkTransport => {
  const hostname = normalizedHostname(input.url);
  if (hostname === null) return "public";
  if (isLocalLoopbackHost(hostname)) return "loopback";

  if (isTailscaleIpv4Address(hostname) || isTailnetHost(hostname)) {
    const peer = input.tailscaleStatus?.peers.find(
      (candidate) =>
        candidate.tailnetIpv4Addresses.includes(hostname) ||
        candidate.tailnetIpv6Addresses.some((ipv6) => ipv6.toLowerCase() === hostname) ||
        candidate.magicDnsName?.replace(/\.+$/u, "").toLowerCase() === hostname,
    );
    if (peer?.active === true && peer.curAddr !== null) return "tailscale-direct";
    if (peer?.active === true && (peer.relay !== null || peer.peerRelay !== null)) {
      return "tailscale-relay";
    }
    return "tailscale";
  }

  if (isRfc1918LanAddress(hostname)) return "lan";
  if (
    hostname.endsWith(".trycloudflare.com") ||
    (input.relayUrls ?? []).some((relayUrl) => matchesRelayTunnelHost(hostname, relayUrl))
  ) {
    return "cloudflare-tunnel";
  }
  return "public";
};

/** Network interface snapshot reader; overridden in tests without mutating `node:os`. */
export const PeerNetworkInterfaces = Context.Reference<() => NetworkInterfacesMap>(
  "t3/peer/PeerNetworkInterfaces",
  { defaultValue: () => NodeOS.networkInterfaces },
);

/**
 * Resolves this server's own Tailscale IPv4 route for authenticated peer-link headers.
 * `Option.some(null)` means definitely unavailable; `Option.none()` means snapshot is still cold.
 */
export const resolveSelfPeerTailnetRoute = Effect.fn("peer.resolveSelfPeerTailnetRoute")(
  function* (input: {
    readonly config: Pick<ServerConfig.ServerConfigShape, "host" | "port">;
    readonly tailscaleHost: Option.Option<TailscaleHost.TailscaleHost["Service"]>;
    readonly httpServer?: Option.Option<Pick<HttpServer.HttpServer, "address">> | undefined;
    readonly allowStatusRead?: boolean;
    readonly readInterfaces?: () => NetworkInterfacesMap;
  }): Effect.fn.Return<Option.Option<PeerLinkTailnetRoute | null>> {
    if (isLoopbackHost(input.config.host)) return Option.some(null);
    let port = input.config.port;
    if (port <= 0) {
      const httpServer = input.httpServer ?? (yield* Effect.serviceOption(HttpServer.HttpServer));
      if (Option.isSome(httpServer) && httpServer.value.address._tag === "TcpAddress") {
        port = httpServer.value.address.port;
      }
    }
    if (port <= 0) return Option.some(null);
    if (Option.isNone(input.tailscaleHost)) return Option.none();
    const host = input.tailscaleHost.value;
    let status = yield* host.snapshot;
    if (status === null) {
      const active = yield* host.inUse;
      if (!active) return Option.some(null);
      if (input.allowStatusRead !== true) return Option.none();
      status = yield* host.status.pipe(Effect.orElseSucceed(() => null));
      if (status === null) return Option.some(null);
    }
    if (status.backendState !== "Running" || status.selfNodeId === null) {
      return Option.some(null);
    }
    const statusLocalIps = new Set(status.tailnetIpv4Addresses);
    const readInterfaces = input.readInterfaces ?? (yield* PeerNetworkInterfaces);
    const interfaces = readInterfaces();
    const activeLocalIps = tailscaleInterfaceIpv4Addresses(interfaces, statusLocalIps);
    const boundHost =
      input.config.host !== undefined && !isWildcardHost(input.config.host)
        ? input.config.host.replace(/^\[(.*)\]$/u, "$1")
        : null;
    const localIpv4 = status.tailnetIpv4Addresses.find(
      (ip) => activeLocalIps.has(ip) && (boundHost === null || boundHost === ip),
    );
    if (localIpv4 === undefined) return Option.some(null);
    return Option.some({
      nodeId: status.selfNodeId,
      url: `http://${localIpv4}:${port}`,
    });
  },
);

/** Wraps an Effect `HttpClient` so `fetch` never silently forwards credentials across redirects. */
export const noRedirectHttpClient = (client: HttpClient.HttpClient): HttpClient.HttpClient =>
  HttpClient.transform(client, (response) =>
    Effect.provideService(response, FetchHttpClient.RequestInit, { redirect: "manual" }),
  );

/**
 * Produces an `HttpClient` whose outbound TCP sockets bind `localAddress` to this host's
 * active Tailscale IPv4. Overridden in tests that assert the bound source IP against a mock server.
 */
export class PeerTailnetHttpClientFactory extends Context.Service<
  PeerTailnetHttpClientFactory,
  {
    readonly clientForLocalAddress: (localAddress: string) => Effect.Effect<HttpClient.HttpClient>;
  }
>()("t3/peer/PeerTailnetHttpClientFactory") {}

/**
 * Live factory backed by `@effect/platform-node/NodeHttpClient` (`node:http`).
 * Binding `localAddress` enforces kernel-level Tailscale egress (`EADDRNOTAVAIL` if the
 * Tailscale interface drops), avoids redirecting bearer tokens, and works in single-executable builds.
 */
export const makeLiveTailnetHttpClientFactory = Effect.gen(function* () {
  const parentScope = yield* Effect.scope;
  const cached = new Map<
    string,
    { readonly client: HttpClient.HttpClient; readonly scope: Scope.Closeable }
  >();

  const clientForLocalAddress = Effect.fn("PeerTailnetHttpClientFactory.clientForLocalAddress")(
    function* (localAddress: string) {
      const existing = cached.get(localAddress);
      if (existing !== undefined) return existing.client;

      const entryScope = yield* Scope.fork(parentScope);
      const agent = yield* NodeHttpClient.makeAgent({ localAddress, keepAlive: true }).pipe(
        Effect.provideService(Scope.Scope, entryScope),
      );
      const client = yield* NodeHttpClient.makeNodeHttp.pipe(
        Effect.provideService(NodeHttpClient.HttpAgent, agent),
      );

      if (cached.size >= MAX_CACHED_TAILNET_AGENTS) {
        const oldestKey = cached.keys().next().value;
        if (oldestKey !== undefined) {
          const oldest = cached.get(oldestKey);
          cached.delete(oldestKey);
          if (oldest !== undefined) {
            yield* Scope.close(oldest.scope, Exit.void).pipe(Effect.ignore);
          }
        }
      }

      cached.set(localAddress, { client, scope: entryScope });
      return client;
    },
  );

  return PeerTailnetHttpClientFactory.of({ clientForLocalAddress });
});
