// @effect-diagnostics nodeBuiltinImport:off - Pinned-TLS tailnet egress uses node:crypto, node:http, node:https, node:os, and node:tls directly.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodeTls from "node:tls";

import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import type { PeerLinkTailnetRoute, PeerLinkTransport } from "@t3tools/contracts";
import { isLocalLoopbackHost, isTailnetHost } from "@t3tools/shared/hostClassification";
import {
  isTailscaleIpv4Address,
  type TailscalePeer,
  type TailscaleStatus,
} from "@t3tools/tailscale";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import { tailscaleInterfaceIpv4Addresses } from "../startupAccess.ts";
import type * as TailscaleHost from "../tailscale/TailscaleHost.ts";
import type { PeerTailnetTlsEndpoint } from "./PeerTailnetTlsServer.ts";

type NetworkInterfacesMap = ReturnType<typeof NodeOS.networkInterfaces>;

const IPV4_ADDRESS = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u;
const TAILNET_NODE_ID = /^\S{1,128}$/u;
const CERT_SHA256_HEX = /^[a-f0-9]{64}$/u;
const ROUTE_EPOCH = /^\d{1,15}$/u;
const MAX_CACHED_TAILNET_AGENTS = 32;
const TAILNET_AGENT_CACHE_TTL_MS = 30 * 60_000;
export const MAX_SOCKETS_PER_AGENT = 16;
const TLS_HANDSHAKE_TIMEOUT_MS = 10_000;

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

export const isValidCertSha256 = (value: string): boolean => CERT_SHA256_HEX.test(value);

/**
 * Parses a pinned-TLS `https://100.x.x.x:<port>` origin in Tailscale's 100.64.0.0/10 range.
 * Rejects plain HTTP, userinfo, paths, queries, fragments, and non-IPv4 hosts.
 */
export const parseTailnetTlsOrigin = (
  raw: string,
): { readonly origin: string; readonly ip: string } | null => {
  const trimmed = raw.trim();
  const parsed = URL.parse(trimmed);
  if (
    parsed === null ||
    parsed.protocol !== "https:" ||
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

export const isTailnetTlsOrigin = (raw: string): boolean => parseTailnetTlsOrigin(raw) !== null;

/**
 * Only the link's own encrypted non-100.x HTTPS origin (or loopback in tests) may establish
 * or rotate a peer's pinned-TLS tailnet route. Plain LAN HTTP is never a trusted sync source.
 */
export const isTrustedTailnetSyncSource = (raw: string): boolean => {
  const parsed = URL.parse(raw);
  if (parsed === null) return false;
  if (isLocalLoopbackHost(parsed.hostname)) return true;
  return parsed.protocol === "https:" && !isTailscaleIpv4Address(parsed.hostname);
};

export const formatTailnetRouteHeader = (input: {
  readonly route: PeerLinkTailnetRoute | null;
  readonly epoch: number;
}): string => {
  const epoch = Math.max(0, Math.floor(input.epoch));
  return input.route === null
    ? `${epoch} none`
    : `${epoch} ${input.route.nodeId} ${input.route.url} ${input.route.certSha256}`;
};

export type ParsedTailnetRouteHeader =
  | { readonly kind: "clear"; readonly epoch: number }
  | { readonly kind: "route"; readonly epoch: number; readonly route: PeerLinkTailnetRoute };

export const parseTailnetRouteHeader = (
  header: string | undefined,
): ParsedTailnetRouteHeader | null => {
  if (header === undefined) return null;
  const parts = header.trim().split(/\s+/u);
  const rawEpoch = parts[0];
  if (rawEpoch === undefined || !ROUTE_EPOCH.test(rawEpoch)) return null;
  const epoch = Number(rawEpoch);
  if (!Number.isSafeInteger(epoch)) return null;
  if (parts.length === 2 && parts[1] === "none") {
    return { kind: "clear", epoch };
  }
  if (parts.length !== 4) return null;
  const [, nodeId, rawUrl, rawSha] = parts as [string, string, string, string];
  const certSha256 = rawSha.toLowerCase();
  if (!TAILNET_NODE_ID.test(nodeId) || !isValidCertSha256(certSha256)) return null;
  const parsed = parseTailnetTlsOrigin(rawUrl);
  if (parsed === null) return null;
  return {
    kind: "route",
    epoch,
    route: { nodeId, url: parsed.origin, certSha256, epoch },
  };
};

export interface VerifiedOutboundTailnetRoute {
  readonly origin: string;
  readonly targetIp: string;
  readonly localIpv4: string;
  readonly certSha256: string;
  readonly peer: TailscalePeer;
}

/**
 * Fail-closed send-time check for pinned-TLS `https://100.x:<port>` peer links: requires a
 * Running tailnet, bound `stableNodeId` + `certSha256`, non-shared peer, and local Tailscale IP.
 */
export const verifyOutboundTailnetRoute = (input: {
  readonly url: string;
  readonly expectedNodeId: string | null | undefined;
  readonly expectedCertSha256: string | null | undefined;
  readonly status: TailscaleStatus | null;
  readonly interfaces: NetworkInterfacesMap;
}): VerifiedOutboundTailnetRoute | null => {
  const parsed = parseTailnetTlsOrigin(input.url);
  if (parsed === null) return null;
  const certSha256 = input.expectedCertSha256?.trim().toLowerCase() ?? "";
  if (!isValidCertSha256(certSha256)) return null;
  const { status } = input;
  if (status === null || status.backendState !== "Running") return null;

  const expectedNodeId = input.expectedNodeId?.trim() ?? "";
  if (expectedNodeId === "") return null;

  const peer = status.peers.find(
    (candidate) =>
      !candidate.sharedIn &&
      candidate.tailnetIpv4Addresses.includes(parsed.ip) &&
      candidate.stableNodeId === expectedNodeId,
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
    certSha256,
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

export interface SelfPeerTailnetRouteState {
  readonly route: PeerLinkTailnetRoute | null;
  readonly epoch: number;
}

/**
 * Resolves this server's pinned-TLS Tailscale route for authenticated peer-link headers.
 * `Option.some({ route: null })` means definitely unavailable; `Option.none()` means cold snapshot.
 */
export const resolveSelfPeerTailnetRoute = Effect.fn("peer.resolveSelfPeerTailnetRoute")(
  function* (input: {
    readonly tlsEndpoint: Option.Option<PeerTailnetTlsEndpoint["Service"]>;
    readonly tailscaleHost: Option.Option<TailscaleHost.TailscaleHost["Service"]>;
    readonly allowStatusRead?: boolean;
    readonly disabledEpoch?: number | null;
    readonly readInterfaces?: () => NetworkInterfacesMap;
  }): Effect.fn.Return<Option.Option<SelfPeerTailnetRouteState>> {
    const clearWithEpoch = (epoch: number | null) =>
      epoch === null ? Option.none() : Option.some({ route: null, epoch });
    if (Option.isNone(input.tlsEndpoint)) {
      return clearWithEpoch(input.disabledEpoch ?? null);
    }
    const endpoint = input.tlsEndpoint.value;
    if (endpoint.port <= 0 || !isValidCertSha256(endpoint.certSha256)) {
      return clearWithEpoch(endpoint.epochForRouteKey(null));
    }
    if (Option.isNone(input.tailscaleHost)) return Option.none();
    const host = input.tailscaleHost.value;
    let status = yield* host.snapshot;
    if (status === null) {
      const active = yield* host.inUse;
      if (!active) {
        return clearWithEpoch(endpoint.epochForRouteKey(null));
      }
      if (input.allowStatusRead !== true) return Option.none();
      status = yield* host.status.pipe(Effect.orElseSucceed(() => null));
      if (status === null) return Option.none();
    }
    if (status.backendState !== "Running" || status.selfNodeId === null) {
      return clearWithEpoch(endpoint.epochForRouteKey(null));
    }
    const statusLocalIps = new Set(status.tailnetIpv4Addresses);
    const readInterfaces = input.readInterfaces ?? (yield* PeerNetworkInterfaces);
    const interfaces = readInterfaces();
    const activeLocalIps = tailscaleInterfaceIpv4Addresses(interfaces, statusLocalIps);
    const localIpv4 = status.tailnetIpv4Addresses.find((ip) => activeLocalIps.has(ip));
    if (localIpv4 === undefined) {
      return clearWithEpoch(endpoint.epochForRouteKey(null));
    }
    const url = `https://${localIpv4}:${endpoint.port}`;
    const routeKey = `${status.selfNodeId} ${url} ${endpoint.certSha256}`;
    const epoch = endpoint.epochForRouteKey(routeKey);
    if (epoch === null) return Option.none();
    return Option.some({
      epoch,
      route: {
        nodeId: status.selfNodeId,
        url,
        certSha256: endpoint.certSha256,
        epoch,
      },
    });
  },
);

/** Wraps an Effect `HttpClient` so `fetch` never silently forwards credentials across redirects. */
export const noRedirectHttpClient = (client: HttpClient.HttpClient): HttpClient.HttpClient =>
  HttpClient.transform(client, (response) =>
    Effect.provideService(response, FetchHttpClient.RequestInit, { redirect: "manual" }),
  );

/**
 * Produces an `HttpClient` pinned to the peer's exact TLS certificate SHA-256 and bound to
 * this host's active Tailscale IPv4 source address. Overridden in tests that rewrite target host.
 */
export class PeerTailnetHttpClientFactory extends Context.Service<
  PeerTailnetHttpClientFactory,
  {
    readonly clientForPinnedTailnet: (input: {
      readonly localAddress: string;
      readonly certSha256: string;
    }) => Effect.Effect<HttpClient.HttpClient>;
  }
>()("t3/peer/PeerTailnetHttpClientFactory") {}

class RefusingPlainHttpAgent extends NodeHttp.Agent {
  override createConnection(
    _options: NodeHttp.ClientRequestArgs,
    callback?: (err: Error | null, socket?: NodeTls.TLSSocket) => void,
  ): NodeTls.TLSSocket | undefined {
    const error = Object.assign(
      new Error("Pinned Tailscale peer-link client refuses plain HTTP."),
      { code: "ERR_T4_TAILNET_HTTPS_REQUIRED" },
    );
    if (callback !== undefined) {
      callback(error);
      return undefined;
    }
    throw error;
  }
}

const DIAL_OPTION_KEYS = [
  "host",
  "hostname",
  "port",
  "localAddress",
  "localPort",
  "family",
  "servername",
  "socketPath",
  "timeout",
  "lookup",
  "ca",
  "cert",
  "clientCertEngine",
  "ciphers",
  "key",
  "pfx",
  "rejectUnauthorized",
  "minVersion",
  "maxVersion",
  "secureProtocol",
  "crl",
  "honorCipherOrder",
  "ecdhCurve",
  "dhparam",
  "secureOptions",
  "sessionIdContext",
  "sigalgs",
  "privateKeyIdentifier",
  "privateKeyEngine",
] as const;

const extractDialOptions = (options: NodeHttps.RequestOptions): NodeHttps.RequestOptions => {
  const source = options as Record<string, unknown>;
  const clean: Record<string, unknown> = Object.create(null);
  for (const key of DIAL_OPTION_KEYS) {
    if (source[key] !== undefined) {
      clean[key] = source[key];
    }
  }
  return clean as NodeHttps.RequestOptions;
};

const ignoreSocketError = (): void => {};

interface PendingRequestBinding {
  readonly req: NodeHttp.ClientRequest;
  readonly onAssignedOtherSocket: (listener: () => void) => void;
  readonly clearAssignedListeners: () => void;
}

export class PinnedTailnetHttpsAgent extends NodeHttps.Agent {
  private readonly expectedSha256: Buffer;
  private readonly pendingSockets = new Set<NodeTls.TLSSocket>();
  private readonly pendingHandshakeRequests = new WeakSet<NodeHttp.ClientRequest>();
  private readonly assignedRequests = new WeakSet<NodeHttp.ClientRequest>();
  private readonly notifiedFailedRequests = new WeakSet<NodeHttp.ClientRequest>();
  private readonly queuedCancelDetach = new WeakMap<NodeHttp.ClientRequest, () => void>();
  private readonly handshakeTimeoutMs: number;
  private activeHandshakeBinding: PendingRequestBinding | undefined;
  private isDestroyed = false;
  private isRetired = false;
  private onDrainedCallback: (() => void) | undefined;

  constructor(
    expectedCertSha256: string,
    localAddress: string,
    options?: { readonly handshakeTimeoutMs?: number },
  ) {
    super({
      localAddress,
      keepAlive: true,
      maxSockets: MAX_SOCKETS_PER_AGENT,
      maxFreeSockets: 4,
      keepAliveMsecs: 15_000,
    });
    this.expectedSha256 = Buffer.from(expectedCertSha256, "hex");
    this.handshakeTimeoutMs = options?.handshakeTimeoutMs ?? TLS_HANDSHAKE_TIMEOUT_MS;
  }

  /** Number of TLS sockets currently awaiting certificate pin verification. */
  get pendingHandshakeCount(): number {
    return this.pendingSockets.size;
  }

  private activeSocketCount(): number {
    let count = 0;
    for (const sockets of Object.values(this.sockets)) {
      count += sockets?.length ?? 0;
    }
    return count;
  }

  private isRequestLiveInQueue(req: NodeHttp.ClientRequest): boolean {
    return !req.destroyed && req.socket === null && !this.assignedRequests.has(req);
  }

  private isQueuedInRequests(target: NodeHttp.ClientRequest): boolean {
    const queueMap = this.requests as Record<string, Array<NodeHttp.ClientRequest> | undefined>;
    for (const queue of Object.values(queueMap)) {
      if (queue !== undefined && queue.includes(target)) {
        return true;
      }
    }
    return false;
  }

  private queuedRequestCount(): number {
    let count = 0;
    for (const requests of Object.values(this.requests)) {
      if (requests === undefined) continue;
      for (const req of requests) {
        if (this.isRequestLiveInQueue(req)) count += 1;
      }
    }
    return count;
  }

  private removeQueuedRequest(target: NodeHttp.ClientRequest): boolean {
    let removed = false;
    const queueMap = this.requests as Record<string, Array<NodeHttp.ClientRequest> | undefined>;
    for (const [key, queue] of Object.entries(queueMap)) {
      if (queue === undefined) continue;
      const index = queue.indexOf(target);
      if (index === -1) continue;
      queue.splice(index, 1);
      removed = true;
      if (queue.length === 0) {
        delete queueMap[key];
      }
    }
    return removed;
  }

  private notifyFailedOnce(req: NodeHttp.ClientRequest, deliver: () => void): void {
    if (
      this.notifiedFailedRequests.has(req) ||
      this.assignedRequests.has(req) ||
      req.socket !== null ||
      req.closed
    ) {
      return;
    }
    this.notifiedFailedRequests.add(req);
    this.queuedCancelDetach.get(req)?.();
    deliver();
  }

  private flushDestroyedUnassignedRequest(req: NodeHttp.ClientRequest): void {
    if (!req.destroyed) return;
    this.notifyFailedOnce(req, () => {
      (req.onSocket as unknown as (socket: null) => void)(null);
    });
  }

  private failQueuedRequest(req: NodeHttp.ClientRequest, err: Error): void {
    this.notifyFailedOnce(req, () => {
      (req.onSocket as unknown as (socket: null, error?: Error) => void)(null, err);
    });
  }

  private watchQueuedRequestCancel(req: NodeHttp.ClientRequest): void {
    if (this.queuedCancelDetach.has(req)) return;
    const origDestroy = req.destroy;
    let detached = false;
    const detach = () => {
      if (detached) return;
      detached = true;
      if (req.destroy === wrappedDestroy) {
        req.destroy = origDestroy;
      }
      this.queuedCancelDetach.delete(req);
    };
    const agent = this;
    const wrappedDestroy: NodeHttp.ClientRequest["destroy"] = function (
      ...args: Parameters<NodeHttp.ClientRequest["destroy"]>
    ) {
      detach();
      const result = origDestroy.apply(this, args);
      if (
        !agent.assignedRequests.has(req) &&
        !agent.pendingHandshakeRequests.has(req) &&
        agent.removeQueuedRequest(req)
      ) {
        agent.flushDestroyedUnassignedRequest(req);
        agent.checkDrained();
      }
      return result;
    };
    req.destroy = wrappedDestroy;
    this.queuedCancelDetach.set(req, detach);
  }

  private pruneRequests(): void {
    const queueMap = this.requests as Record<string, Array<NodeHttp.ClientRequest> | undefined>;
    for (const [key, queue] of Object.entries(queueMap)) {
      if (queue === undefined) continue;
      for (let index = queue.length - 1; index >= 0; index -= 1) {
        const req = queue[index];
        if (req === undefined || !this.isRequestLiveInQueue(req)) {
          queue.splice(index, 1);
          // Node defers emitting AbortError/close on a queued destroyed ClientRequest until onSocket.
          if (req !== undefined && req.destroyed) {
            this.flushDestroyedUnassignedRequest(req);
          }
        }
      }
      if (queue.length === 0) {
        delete queueMap[key];
      }
    }
  }

  private findNextUnclaimedQueuedRequest(
    options: NodeHttps.RequestOptions,
  ): NodeHttp.ClientRequest | undefined {
    const name = this.getName(options);
    const queue = (this.requests as Record<string, Array<NodeHttp.ClientRequest> | undefined>)[
      name
    ];
    if (queue === undefined) return undefined;
    return queue.find(
      (candidate) =>
        this.isRequestLiveInQueue(candidate) && !this.pendingHandshakeRequests.has(candidate),
    );
  }

  private dispatchNextQueued(options: NodeHttps.RequestOptions): void {
    if (this.isDestroyed) return;
    if (this.activeSocketCount() + this.pendingSockets.size >= MAX_SOCKETS_PER_AGENT) return;
    const dialOptions = extractDialOptions(options);
    const nextReq = this.findNextUnclaimedQueuedRequest(dialOptions);
    if (nextReq === undefined) return;
    this.createSocket(nextReq, dialOptions, (err, socket) => {
      if (err !== null) {
        (nextReq.onSocket as unknown as (socket: null, error?: Error) => void)(null, err);
        return;
      }
      socket?.emit("free");
    });
  }

  private checkDrained(): void {
    if (!this.isRetired || this.isDestroyed) return;
    if (
      this.pendingSockets.size === 0 &&
      this.activeSocketCount() === 0 &&
      this.queuedRequestCount() === 0
    ) {
      this.destroy();
      const cb = this.onDrainedCallback;
      this.onDrainedCallback = undefined;
      cb?.();
    }
  }

  /**
   * Stops reusing idle sockets while allowing active/queued requests to finish, then destroys the
   * agent and invokes `onDrained` once all pending handshakes, active sockets, and queues drain.
   */
  retire(onDrained: () => void): void {
    if (this.isDestroyed) {
      onDrained();
      return;
    }
    this.isRetired = true;
    this.onDrainedCallback = onDrained;
    (this as unknown as { keepAlive: boolean }).keepAlive = false;
    for (const sockets of Object.values(this.freeSockets)) {
      if (sockets === undefined) continue;
      for (const socket of Array.from(sockets)) {
        socket.destroy();
      }
    }
    this.pruneRequests();
    this.checkDrained();
  }

  override destroy(): void {
    this.isDestroyed = true;
    const closedError = Object.assign(new Error("Peer Tailscale TLS agent is closed."), {
      code: "ERR_T4_TAILNET_AGENT_CLOSED",
    });
    const queuedToFail: Array<NodeHttp.ClientRequest> = [];
    const queueMap = this.requests as Record<string, Array<NodeHttp.ClientRequest> | undefined>;
    for (const [key, queue] of Object.entries(queueMap)) {
      if (queue === undefined) continue;
      for (const req of queue) {
        queuedToFail.push(req);
      }
      delete queueMap[key];
    }
    for (const socket of Array.from(this.pendingSockets)) {
      socket.destroy(closedError);
    }
    this.pendingSockets.clear();
    super.destroy();
    for (const req of queuedToFail) {
      if (req.destroyed) {
        this.flushDestroyedUnassignedRequest(req);
      } else {
        this.failQueuedRequest(req, closedError);
      }
    }
  }

  addRequest(
    req: NodeHttp.ClientRequest,
    options: NodeHttps.RequestOptions | string,
    port?: number,
    localAddress?: string,
  ): void {
    if (this.isDestroyed) {
      this.failQueuedRequest(
        req,
        Object.assign(new Error("Peer Tailscale TLS agent is closed."), {
          code: "ERR_T4_TAILNET_AGENT_CLOSED",
        }),
      );
      return;
    }
    if (req.destroyed) {
      this.flushDestroyedUnassignedRequest(req);
      return;
    }
    const parentAddRequest = (
      NodeHttps.Agent.prototype as unknown as {
        readonly addRequest: (
          request: NodeHttp.ClientRequest,
          requestOptions: NodeHttps.RequestOptions | string,
          requestPort?: number,
          requestLocalAddress?: string,
        ) => void;
      }
    ).addRequest;
    parentAddRequest.call(this, req, options, port, localAddress);
    if (this.isQueuedInRequests(req) && !this.pendingHandshakeRequests.has(req)) {
      if (req.destroyed) {
        this.removeQueuedRequest(req);
        this.flushDestroyedUnassignedRequest(req);
        this.checkDrained();
      } else {
        this.watchQueuedRequestCancel(req);
      }
    }
  }

  /**
   * Single-owner queued-request dispatch: prevents duplicate handshakes for one queued request,
   * tracks synchronous `onSocket` assignment so a failing replacement handshake never delivers an
   * error to a request already sent over another socket, and prunes failed/aborted queue heads.
   */
  createSocket(
    req: NodeHttp.ClientRequest,
    options: NodeHttps.RequestOptions,
    cb: (err: Error | null, socket?: NodeTls.TLSSocket) => void,
  ): void {
    const dialOptions = extractDialOptions(options);
    let targetReq = req;
    if (!this.isRequestLiveInQueue(targetReq) || this.pendingHandshakeRequests.has(targetReq)) {
      this.pruneRequests();
      if (targetReq.destroyed) {
        this.flushDestroyedUnassignedRequest(targetReq);
      }
      const replacement = this.findNextUnclaimedQueuedRequest(dialOptions);
      if (replacement === undefined) {
        this.checkDrained();
        return;
      }
      targetReq = replacement;
      const target = targetReq;
      cb = (err, socket) => {
        if (err !== null) {
          (target.onSocket as unknown as (socket: null, error?: Error) => void)(null, err);
          return;
        }
        socket?.emit("free");
      };
    }

    const parentCreateSocket = (
      NodeHttps.Agent.prototype as unknown as {
        readonly createSocket: (
          request: NodeHttp.ClientRequest,
          requestOptions: NodeHttps.RequestOptions,
          callback: (err: Error | null, socket?: NodeTls.TLSSocket) => void,
        ) => void;
      }
    ).createSocket;

    this.queuedCancelDetach.get(targetReq)?.();
    this.pendingHandshakeRequests.add(targetReq);
    const assignedRequests = this.assignedRequests;
    const origOnSocket = targetReq.onSocket;
    let onSocketRestored = false;
    const restoreOnSocket = () => {
      if (onSocketRestored) return;
      onSocketRestored = true;
      targetReq.onSocket = origOnSocket;
    };
    const assignedListeners: Array<() => void> = [];
    // Intercept `onSocket` synchronously (Node emits `"socket"` only on nextTick) so `free` taking
    // ownership of `targetReq` immediately fences out any error from this replacement handshake.
    targetReq.onSocket = function (
      socket: NodeNet.Socket,
      err?: Error,
    ): ReturnType<NodeHttp.ClientRequest["onSocket"]> {
      if (socket !== null && socket !== undefined && err === undefined) {
        assignedRequests.add(targetReq);
        for (const notify of assignedListeners.splice(0)) {
          notify();
        }
      }
      return (
        origOnSocket as unknown as (
          this: NodeHttp.ClientRequest,
          s: NodeNet.Socket,
          e?: Error,
        ) => ReturnType<NodeHttp.ClientRequest["onSocket"]>
      ).call(this, socket, err);
    };

    const guardedCb = (err: Error | null, socket?: NodeTls.TLSSocket) => {
      this.pendingHandshakeRequests.delete(targetReq);
      assignedListeners.length = 0;
      restoreOnSocket();
      if (err !== null) {
        if (assignedRequests.has(targetReq) || targetReq.socket !== null) {
          this.pruneRequests();
          this.dispatchNextQueued(dialOptions);
          this.checkDrained();
          return;
        }
        this.removeQueuedRequest(targetReq);
        if (targetReq.destroyed) {
          this.flushDestroyedUnassignedRequest(targetReq);
        } else {
          this.notifyFailedOnce(targetReq, () => {
            cb(err);
          });
        }
        this.pruneRequests();
        this.dispatchNextQueued(dialOptions);
        this.checkDrained();
        return;
      }
      this.pruneRequests();
      cb(null, socket);
      this.checkDrained();
    };

    this.activeHandshakeBinding = {
      req: targetReq,
      onAssignedOtherSocket: (listener: () => void) => {
        assignedListeners.push(listener);
      },
      clearAssignedListeners: () => {
        assignedListeners.length = 0;
      },
    };
    try {
      parentCreateSocket.call(this, targetReq, dialOptions, guardedCb);
    } finally {
      this.activeHandshakeBinding = undefined;
    }
  }

  /** Node's internal Agent hook: prunes dead queue heads first, then checks drain after removal. */
  removeSocket(s: NodeNet.Socket, options: NodeHttps.RequestOptions): void {
    this.pruneRequests();
    const parentRemoveSocket = (
      NodeHttps.Agent.prototype as unknown as {
        readonly removeSocket: (
          socket: NodeNet.Socket,
          requestOptions: NodeHttps.RequestOptions,
        ) => void;
      }
    ).removeSocket;
    parentRemoveSocket.call(this, s, options);
    this.pruneRequests();
    this.checkDrained();
  }

  override createConnection(
    options: NodeHttps.RequestOptions,
    callback?: (err: Error | null, socket?: NodeTls.TLSSocket) => void,
  ): NodeTls.TLSSocket | undefined {
    const pendingBinding = this.activeHandshakeBinding;
    this.activeHandshakeBinding = undefined;
    const failImmediate = (error: Error) => {
      pendingBinding?.clearAssignedListeners();
      if (callback !== undefined) {
        callback(error);
        return undefined;
      }
      throw error;
    };
    const req = pendingBinding?.req;
    if (this.isDestroyed) {
      return failImmediate(
        Object.assign(new Error("Peer Tailscale TLS agent is closed."), {
          code: "ERR_T4_TAILNET_AGENT_CLOSED",
        }),
      );
    }
    if (req !== undefined && (req.destroyed || this.assignedRequests.has(req))) {
      return failImmediate(
        Object.assign(new Error("Peer Tailscale TLS request was cancelled before connect."), {
          code: "ERR_T4_TAILNET_ABORTED",
        }),
      );
    }
    if (this.activeSocketCount() + this.pendingSockets.size >= MAX_SOCKETS_PER_AGENT) {
      return failImmediate(
        Object.assign(new Error("Peer Tailscale TLS pending handshake limit exceeded."), {
          code: "ERR_T4_TAILNET_HANDSHAKE_LIMIT",
        }),
      );
    }

    const expectedSha256 = this.expectedSha256;
    const socket = NodeTls.connect({
      ...options,
      // Certificate trust is enforced via exact SHA-256 leaf pinning below, never system CAs.
      rejectUnauthorized: false,
      checkServerIdentity: () => undefined,
      minVersion: "TLSv1.2",
    });
    this.pendingSockets.add(socket);

    let settled = false;
    let reqDetached = false;
    const origDestroy = req?.destroy;
    const detachRequest = () => {
      if (req === undefined || reqDetached) return;
      reqDetached = true;
      req.off("close", onReqClose);
      if (origDestroy !== undefined) {
        req.destroy = origDestroy;
      }
    };
    const onReqClose = () => {
      if (settled || reqDetached) return;
      const error = Object.assign(
        new Error("Peer Tailscale TLS request cancelled during handshake."),
        {
          code: "ERR_T4_TAILNET_ABORTED",
        },
      );
      socket.destroy(error);
      finish(error);
    };
    const handshakeTimer = setTimeout(() => {
      if (settled) return;
      const error = Object.assign(new Error("Peer Tailscale TLS handshake timed out."), {
        code: "ERR_T4_TAILNET_HANDSHAKE_TIMEOUT",
      });
      socket.destroy(error);
      finish(error);
    }, this.handshakeTimeoutMs);
    handshakeTimer.unref?.();

    const onSecureConnect = () => {
      if (
        this.isDestroyed ||
        (!reqDetached && req?.destroyed === true) ||
        (reqDetached && this.queuedRequestCount() === 0)
      ) {
        socket.destroy();
        finish(
          Object.assign(new Error("Peer Tailscale TLS handshake aborted."), {
            code: "ERR_T4_TAILNET_ABORTED",
          }),
        );
        return;
      }
      const peerCert = socket.getPeerCertificate(false);
      const raw = peerCert !== undefined && Buffer.isBuffer(peerCert.raw) ? peerCert.raw : null;
      const actual = raw === null ? null : NodeCrypto.createHash("sha256").update(raw).digest();
      if (
        actual === null ||
        actual.length !== expectedSha256.length ||
        !NodeCrypto.timingSafeEqual(actual, expectedSha256)
      ) {
        const error = Object.assign(new Error("Peer Tailscale TLS certificate pin mismatch."), {
          code: "ERR_T4_TLS_PIN_MISMATCH",
        });
        socket.destroy(error);
        finish(error);
        return;
      }
      finish(null, socket);
    };
    const onHandshakeError = (error: Error) => finish(error);
    const onHandshakeClose = () =>
      finish(
        Object.assign(new Error("Peer Tailscale TLS socket closed before pin verification."), {
          code: "ECONNRESET",
        }),
      );

    const finish = (error: Error | null, verified?: NodeTls.TLSSocket) => {
      if (settled) return;
      settled = true;
      clearTimeout(handshakeTimer);
      socket.off("secureConnect", onSecureConnect);
      socket.off("error", onHandshakeError);
      socket.off("close", onHandshakeClose);
      if (error !== null) {
        // Keep a closure-free error sink on destroyed pending sockets so async TCP/destroy errors
        // never surface as uncaught exceptions while releasing all handshake closures.
        socket.on("error", ignoreSocketError);
      }
      this.pendingSockets.delete(socket);
      detachRequest();
      pendingBinding?.clearAssignedListeners();
      callback?.(error, verified);
      this.checkDrained();
    };

    pendingBinding?.onAssignedOtherSocket(() => {
      detachRequest();
      // If nobody else is waiting in queue, tear down this redundant replacement handshake now.
      if (!settled && this.queuedRequestCount() === 0) {
        const error = Object.assign(
          new Error("Peer Tailscale TLS replacement handshake superseded."),
          { code: "ERR_T4_TAILNET_ABORTED" },
        );
        socket.destroy(error);
        finish(error);
      }
    });

    if (req !== undefined) {
      req.once("close", onReqClose);
      if (origDestroy !== undefined) {
        req.destroy = function (...args: Parameters<NodeHttp.ClientRequest["destroy"]>) {
          const result = origDestroy.apply(this, args);
          onReqClose();
          return result;
        };
      }
    }

    // Defer passing `socket` to `http.ClientRequest` until pin verification succeeds so zero
    // HTTP bytes (including Bearer tokens) can be written on a mismatched or MITM certificate.
    socket.once("secureConnect", onSecureConnect);
    socket.once("error", onHandshakeError);
    socket.once("close", onHandshakeClose);
    return undefined;
  }
}

/**
 * Live factory backed by `node:https` (`@effect/platform-node/NodeHttpClient`).
 * Pins source IP to local Tailscale IPv4 and verifies the peer's exact TLS certificate SHA-256
 * before writing any HTTP bytes, so even a hijacked `100.64/10` TUN cannot read credentials.
 */
export const makeLiveTailnetHttpClientFactory = Effect.gen(function* () {
  interface CachedAgentEntry {
    readonly agent: PinnedTailnetHttpsAgent;
    readonly client: HttpClient.HttpClient;
    readonly expiresAtMs: number;
  }

  const liveAgents = new Set<PinnedTailnetHttpsAgent>();
  const cache = new Map<string, CachedAgentEntry>();
  const refusingHttp = new RefusingPlainHttpAgent();

  const retireEntry = (entry: CachedAgentEntry) => {
    entry.agent.retire(() => {
      liveAgents.delete(entry.agent);
    });
  };

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      refusingHttp.destroy();
      cache.clear();
      for (const agent of liveAgents) {
        agent.destroy();
      }
      liveAgents.clear();
    }),
  );

  const clientForPinnedTailnet = Effect.fn("PeerTailnetHttpClientFactory.clientForPinnedTailnet")(
    function* (input: { readonly localAddress: string; readonly certSha256: string }) {
      const key = `${input.localAddress}|${input.certSha256.toLowerCase()}`;
      const nowMs = yield* Clock.currentTimeMillis;
      const existing = cache.get(key);
      if (existing !== undefined) {
        if (nowMs < existing.expiresAtMs) {
          // Refresh LRU order.
          cache.delete(key);
          cache.set(key, existing);
          return existing.client;
        }
        cache.delete(key);
        retireEntry(existing);
      }

      while (cache.size >= MAX_CACHED_TAILNET_AGENTS) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = cache.get(oldestKey);
        cache.delete(oldestKey);
        if (oldest !== undefined) retireEntry(oldest);
      }

      const httpsAgent = new PinnedTailnetHttpsAgent(
        input.certSha256.toLowerCase(),
        input.localAddress,
      );
      liveAgents.add(httpsAgent);
      const agentService = {
        [NodeHttpClient.HttpAgentTypeId]: NodeHttpClient.HttpAgentTypeId,
        http: refusingHttp,
        https: httpsAgent,
      } satisfies NodeHttpClient.HttpAgent["Service"];
      const client = yield* NodeHttpClient.makeNodeHttp.pipe(
        Effect.provideService(NodeHttpClient.HttpAgent, agentService),
      );
      cache.set(key, {
        agent: httpsAgent,
        client,
        expiresAtMs: nowMs + TAILNET_AGENT_CACHE_TTL_MS,
      });
      return client;
    },
  );

  return PeerTailnetHttpClientFactory.of({ clientForPinnedTailnet });
});
