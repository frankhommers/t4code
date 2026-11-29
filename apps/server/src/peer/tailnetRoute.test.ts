// @effect-diagnostics nodeBuiltinImport:off - Verifies pinned-TLS handshake, zero-byte pin mismatch, stalled-socket abort/cap, and persisted epochs against local listeners.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTls from "node:tls";

import { describe, expect, it } from "@effect/vitest";
import { PeerLinkSummary } from "@t3tools/contracts";
import { parseTailscaleStatus } from "@t3tools/tailscale";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import {
  generateEphemeralTailnetTlsIdentity,
  isAllowedPeerTailnetTlsRequest,
  nextPeerTailnetRouteEpoch,
} from "./PeerTailnetTlsServer.ts";
import {
  classifyPeerLinkTransport,
  formatTailnetRouteHeader,
  isTrustedTailnetSyncSource,
  makeLiveTailnetHttpClientFactory,
  MAX_SOCKETS_PER_AGENT,
  parseTailnetRouteHeader,
  parseTailnetTlsOrigin,
  PinnedTailnetHttpsAgent,
  verifyOutboundTailnetRoute,
} from "./tailnetRoute.ts";

const CERT_SHA_A = "a".repeat(64);
const CERT_SHA_B = "b".repeat(64);
const decodePeerLinkSummaryJson = Schema.decodeUnknownSync(Schema.toCodecJson(PeerLinkSummary));

const makeStatus = (overrides?: Record<string, unknown>) =>
  parseTailscaleStatus(
    JSON.stringify({
      Version: "1.102.2",
      BackendState: "Running",
      TUN: true,
      Self: {
        ID: "nLocal",
        UserID: 7,
        TailscaleIPs: ["100.64.0.10"],
      },
      Peer: {
        peer1: {
          ID: "nHome",
          UserID: 7,
          TailscaleIPs: ["100.64.0.20"],
          Online: true,
          Active: true,
          CurAddr: "192.168.1.50:41641",
        },
        peerRelay: {
          ID: "nUs4",
          UserID: 7,
          TailscaleIPs: ["100.64.0.30"],
          Online: true,
          Active: true,
          Relay: "lax",
        },
        peerShared: {
          ID: "nShared",
          UserID: 99,
          ShareeNode: true,
          TailscaleIPs: ["100.64.0.40"],
          Online: true,
        },
      },
      ...overrides,
    }),
  );

const ipv4OnlyUtunInterfaces = (
  ip = "100.64.0.10",
): ReturnType<typeof NodeOS.networkInterfaces> => ({
  utun4: [
    {
      address: ip,
      netmask: "255.192.0.0",
      family: "IPv4",
      mac: "00:00:00:00:00:00",
      internal: false,
      cidr: `${ip}/10`,
    },
  ],
});

describe("tailnetRoute", () => {
  it("generates a valid ephemeral ECDSA P-256 certificate with matching SHA-256 fingerprint", () => {
    const identity = generateEphemeralTailnetTlsIdentity();
    const x509 = new NodeCrypto.X509Certificate(identity.certPem);
    const actualSha = NodeCrypto.createHash("sha256").update(x509.raw).digest("hex");
    expect(identity.certSha256).toBe(actualSha);
    expect(identity.certSha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(x509.subject).toContain("t4-peer-tailnet");
  });

  it("enforces the strict peer-link HTTP route allowlist on the dedicated TLS listener", () => {
    expect(isAllowedPeerTailnetTlsRequest("GET", "/.well-known/t3/environment")).toBe(true);
    expect(isAllowedPeerTailnetTlsRequest("POST", "/mcp")).toBe(true);
    expect(isAllowedPeerTailnetTlsRequest("GET", "/api/peer-link/routes")).toBe(true);
    expect(isAllowedPeerTailnetTlsRequest("POST", "/api/peer-link/client-pairing")).toBe(true);
    expect(isAllowedPeerTailnetTlsRequest("GET", "/api/links/thread/stream?thread=t1")).toBe(true);
    expect(isAllowedPeerTailnetTlsRequest("GET", "/api/links/thread/history?thread=t1")).toBe(true);
    expect(isAllowedPeerTailnetTlsRequest("GET", "/api/links/thread/item?thread=t1")).toBe(true);
    expect(isAllowedPeerTailnetTlsRequest("POST", "/oauth/mcp/revoke")).toBe(true);
    expect(isAllowedPeerTailnetTlsRequest("POST", "/api/attachments/upload/tok_abc123")).toBe(true);
    expect(isAllowedPeerTailnetTlsRequest("POST", "/api/attachments/upload/payload.sig_1-2")).toBe(
      true,
    );

    // Browser UI, WS, auth, and arbitrary paths are rejected on the peer-only TLS listener.
    expect(isAllowedPeerTailnetTlsRequest("GET", "/")).toBe(false);
    expect(isAllowedPeerTailnetTlsRequest("GET", "/ws")).toBe(false);
    expect(isAllowedPeerTailnetTlsRequest("POST", "/api/auth/bootstrap")).toBe(false);
    expect(isAllowedPeerTailnetTlsRequest("POST", "/oauth/mcp/token")).toBe(false);
    expect(isAllowedPeerTailnetTlsRequest("GET", "/api/attachments/upload/tok_abc123")).toBe(false);
    expect(isAllowedPeerTailnetTlsRequest("POST", "/api/attachments/upload/a/b")).toBe(false);
    expect(isAllowedPeerTailnetTlsRequest("POST", "/api/attachments/upload/")).toBe(false);

    // FindMyWay vs WHATWG parser-differential traversal, matrix `;`, backslashes, and encoded tricks are rejected.
    expect(isAllowedPeerTailnetTlsRequest("POST", "/api/auth/session;/../../../mcp")).toBe(false);
    expect(isAllowedPeerTailnetTlsRequest("POST", "/oauth/mcp/register;/../../../mcp")).toBe(false);
    expect(isAllowedPeerTailnetTlsRequest("POST", "/x/../mcp")).toBe(false);
    expect(isAllowedPeerTailnetTlsRequest("POST", "//evil/mcp")).toBe(false);
    expect(isAllowedPeerTailnetTlsRequest("POST", "/%2e%2e/mcp")).toBe(false);
    expect(isAllowedPeerTailnetTlsRequest("POST", "/mcp%3bfoo=bar")).toBe(false);
    expect(isAllowedPeerTailnetTlsRequest("POST", "/mcp;foo=bar")).toBe(false);
    expect(isAllowedPeerTailnetTlsRequest("POST", "/mcp#frag")).toBe(false);
    expect(isAllowedPeerTailnetTlsRequest("POST", "/\\mcp")).toBe(false);
    expect(isAllowedPeerTailnetTlsRequest("POST", "/api/attachments/upload/bad%2fseg")).toBe(false);
    expect(isAllowedPeerTailnetTlsRequest("POST", "/api/attachments/upload/a;b")).toBe(false);
  });

  it("persists monotonic tailnet route epochs across restarts even if wall clock moves backward", () => {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t4-tailnet-epoch-"));
    try {
      const futureEpoch = 4_000_000_000_000;
      NodeFS.writeFileSync(
        NodePath.join(tempDir, "tailnet-route-epoch"),
        `${futureEpoch}\n`,
        "utf8",
      );
      const first = nextPeerTailnetRouteEpoch(tempDir);
      expect(first).toBeGreaterThan(futureEpoch);
      const second = nextPeerTailnetRouteEpoch(tempDir);
      expect(second).toBeGreaterThan(first);
      expect(
        Number(NodeFS.readFileSync(NodePath.join(tempDir, "tailnet-route-epoch"), "utf8").trim()),
      ).toBe(second);
    } finally {
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("decodes unknown future activeTransport literals in PeerLinkSummary as null", () => {
    const decoded = decodePeerLinkSummaryJson({
      environmentId: "environment-box",
      label: "Box",
      urls: ["https://box.example.test"],
      access: "auto",
      linkedAt: "2026-11-29T00:00:00.000Z",
      expiresAt: "2026-12-29T00:00:00.000Z",
      lastReachedAt: null,
      lastError: null,
      status: "reachable",
      latencyMs: 12,
      activeUrl: "https://box.example.test",
      activeTransport: "future-mesh-v2",
    });
    expect(decoded.activeTransport).toBeNull();
  });

  it("parses strict https 100.64/10 origins and rejects plain http or malformed URLs", () => {
    expect(parseTailnetTlsOrigin("https://100.64.0.20:54321")).toEqual({
      origin: "https://100.64.0.20:54321",
      ip: "100.64.0.20",
    });
    expect(parseTailnetTlsOrigin("https://100.64.0.20:54321/")).toEqual({
      origin: "https://100.64.0.20:54321",
      ip: "100.64.0.20",
    });
    expect(parseTailnetTlsOrigin("http://100.64.0.20:3773")).toBeNull();
    expect(parseTailnetTlsOrigin("https://100.64.0.20:54321/mcp")).toBeNull();
    expect(parseTailnetTlsOrigin("https://user:pass@100.64.0.20:54321")).toBeNull();
    expect(parseTailnetTlsOrigin("https://192.168.1.20:54321")).toBeNull();
    expect(parseTailnetTlsOrigin("https://box.tailnet.ts.net:54321")).toBeNull();
  });

  it("restricts trusted tailnet sync sources to non-100.x HTTPS (or loopback in tests)", () => {
    expect(isTrustedTailnetSyncSource("https://t4-home.relay.example")).toBe(true);
    expect(isTrustedTailnetSyncSource("https://box.tailnet.ts.net")).toBe(true);
    expect(isTrustedTailnetSyncSource("http://127.0.0.1:3773")).toBe(true);
    expect(isTrustedTailnetSyncSource("http://192.168.1.20:3773")).toBe(false);
    expect(isTrustedTailnetSyncSource("http://10.0.0.5:3773")).toBe(false);
    expect(isTrustedTailnetSyncSource("https://100.64.0.20:54321")).toBe(false);
    expect(isTrustedTailnetSyncSource("http://100.64.0.20:3773")).toBe(false);
  });

  it("formats and parses authenticated pinned-TLS tailnet route headers with epochs", () => {
    const header = formatTailnetRouteHeader({
      epoch: 42,
      route: {
        nodeId: "nHome",
        url: "https://100.64.0.20:54321",
        certSha256: CERT_SHA_A,
      },
    });
    expect(header).toBe(`42 nHome https://100.64.0.20:54321 ${CERT_SHA_A}`);
    expect(parseTailnetRouteHeader(header)).toEqual({
      kind: "route",
      epoch: 42,
      route: {
        nodeId: "nHome",
        url: "https://100.64.0.20:54321",
        certSha256: CERT_SHA_A,
        epoch: 42,
      },
    });
    expect(parseTailnetRouteHeader(formatTailnetRouteHeader({ epoch: 43, route: null }))).toEqual({
      kind: "clear",
      epoch: 43,
    });
    expect(parseTailnetRouteHeader(`42 nHome http://100.64.0.20:3773 ${CERT_SHA_A}`)).toBeNull();
    expect(parseTailnetRouteHeader(`42 nHome https://192.168.1.20:54321 ${CERT_SHA_A}`)).toBeNull();
    expect(parseTailnetRouteHeader("42 nHome https://100.64.0.20:54321 nothex")).toBeNull();
    expect(parseTailnetRouteHeader("nHome https://100.64.0.20:54321")).toBeNull();
    expect(parseTailnetRouteHeader("invalid")).toBeNull();
  });

  it.effect(
    "enforces fail-closed send-time verification for outbound pinned-TLS 100.x routes",
    () =>
      Effect.gen(function* () {
        const status = yield* makeStatus();
        const interfaces = ipv4OnlyUtunInterfaces("100.64.0.10");

        // Passes when Running + non-shared peer + matching stableNodeId + valid certSha256 + active local IP.
        const verified = verifyOutboundTailnetRoute({
          url: "https://100.64.0.20:54321",
          expectedNodeId: "nHome",
          expectedCertSha256: CERT_SHA_A,
          status,
          interfaces,
        });
        expect(verified).not.toBeNull();
        expect(verified?.localIpv4).toBe("100.64.0.10");
        expect(verified?.peer.stableNodeId).toBe("nHome");
        expect(verified?.certSha256).toBe(CERT_SHA_A);

        // Refuses plain http even with matching nodeId and certSha256.
        expect(
          verifyOutboundTailnetRoute({
            url: "http://100.64.0.20:3773",
            expectedNodeId: "nHome",
            expectedCertSha256: CERT_SHA_A,
            status,
            interfaces,
          }),
        ).toBeNull();

        // Refuses missing or malformed certSha256 pin.
        expect(
          verifyOutboundTailnetRoute({
            url: "https://100.64.0.20:54321",
            expectedNodeId: "nHome",
            expectedCertSha256: null,
            status,
            interfaces,
          }),
        ).toBeNull();
        expect(
          verifyOutboundTailnetRoute({
            url: "https://100.64.0.20:54321",
            expectedNodeId: "nHome",
            expectedCertSha256: "short",
            status,
            interfaces,
          }),
        ).toBeNull();

        // Refuses when local interface dropped the tailnet IP.
        expect(
          verifyOutboundTailnetRoute({
            url: "https://100.64.0.20:54321",
            expectedNodeId: "nHome",
            expectedCertSha256: CERT_SHA_A,
            status,
            interfaces: {},
          }),
        ).toBeNull();

        // Refuses unbound candidate with no expectedNodeId.
        expect(
          verifyOutboundTailnetRoute({
            url: "https://100.64.0.20:54321",
            expectedNodeId: null,
            expectedCertSha256: CERT_SHA_A,
            status,
            interfaces,
          }),
        ).toBeNull();

        // Refuses after switching tailnets when stableNodeId no longer matches.
        expect(
          verifyOutboundTailnetRoute({
            url: "https://100.64.0.20:54321",
            expectedNodeId: "nDifferentAccountNode",
            expectedCertSha256: CERT_SHA_A,
            status,
            interfaces,
          }),
        ).toBeNull();

        // Refuses shared-in peer from another tailnet.
        expect(
          verifyOutboundTailnetRoute({
            url: "https://100.64.0.40:54321",
            expectedNodeId: "nShared",
            expectedCertSha256: CERT_SHA_A,
            status,
            interfaces,
          }),
        ).toBeNull();

        // Refuses when Tailscale backend is Stopped.
        expect(
          verifyOutboundTailnetRoute({
            url: "https://100.64.0.20:54321",
            expectedNodeId: "nHome",
            expectedCertSha256: CERT_SHA_A,
            status: yield* makeStatus({ BackendState: "Stopped" }),
            interfaces,
          }),
        ).toBeNull();
      }),
  );

  it.effect(
    "classifies peer link transport from server-side Tailscale and runtime relay config",
    () =>
      Effect.gen(function* () {
        const status = yield* makeStatus();
        expect(
          classifyPeerLinkTransport({
            url: "https://100.64.0.20:54321",
            tailscaleStatus: status,
          }),
        ).toBe("tailscale-direct");
        expect(
          classifyPeerLinkTransport({
            url: "https://100.64.0.30:54321",
            tailscaleStatus: status,
          }),
        ).toBe("tailscale-relay");
        expect(
          classifyPeerLinkTransport({
            url: "https://t4-49027d04f156e6e5.relay-domain.example",
            tailscaleStatus: status,
            relayUrls: ["https://connect.relay-domain.example"],
          }),
        ).toBe("cloudflare-tunnel");
        expect(
          classifyPeerLinkTransport({
            url: "https://demo.trycloudflare.com",
            tailscaleStatus: null,
          }),
        ).toBe("cloudflare-tunnel");
        expect(
          classifyPeerLinkTransport({
            url: "https://git.other-domain.example",
            tailscaleStatus: status,
            relayUrls: ["https://connect.relay-domain.example"],
          }),
        ).toBe("public");
        expect(
          classifyPeerLinkTransport({
            url: "http://192.168.1.20:3773",
            tailscaleStatus: null,
          }),
        ).toBe("lan");
      }),
  );

  it.effect(
    "verifies exact TLS certificate pin before writing any HTTP/Bearer bytes and refuses plain HTTP or bad localAddress",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const identity = generateEphemeralTailnetTlsIdentity();
          let hitCount = 0;
          const server = NodeHttps.createServer(
            { key: identity.keyPem, cert: identity.certPem, minVersion: "TLSv1.2" },
            (req, res) => {
              hitCount += 1;
              if (req.url === "/redirect") {
                res.writeHead(302, { location: "/target" });
                res.end();
                return;
              }
              res.end(`ok:${req.socket.remoteAddress}`);
            },
          );
          yield* Effect.acquireRelease(
            Effect.callback<void>((resume) => {
              server.listen(0, "127.0.0.1", () => resume(Effect.void));
            }),
            () =>
              Effect.callback<void>((resume) => {
                server.close(() => resume(Effect.void));
                server.closeAllConnections?.();
              }),
          );
          const address = server.address();
          if (address === null || typeof address === "string") {
            throw new Error("Expected TCP server address");
          }

          // Separate raw TLS listener to verify literally 0 decrypted application bytes arrive on pin mismatch.
          let rawMitmAppBytes = 0;
          const mitmIdentity = generateEphemeralTailnetTlsIdentity();
          const mitmServer = NodeTls.createServer(
            { key: mitmIdentity.keyPem, cert: mitmIdentity.certPem, minVersion: "TLSv1.2" },
            (socket) => {
              socket.on("data", (chunk) => {
                rawMitmAppBytes += chunk.length;
              });
            },
          );
          yield* Effect.acquireRelease(
            Effect.callback<void>((resume) => {
              mitmServer.listen(0, "127.0.0.1", () => resume(Effect.void));
            }),
            () =>
              Effect.callback<void>((resume) => {
                mitmServer.close(() => resume(Effect.void));
              }),
          );
          const mitmAddress = mitmServer.address();
          if (mitmAddress === null || typeof mitmAddress === "string") {
            throw new Error("Expected MITM TCP address");
          }

          const factory = yield* makeLiveTailnetHttpClientFactory;

          // Matching pin succeeds and does not follow 302 redirects.
          const okClient = yield* factory.clientForPinnedTailnet({
            localAddress: "127.0.0.1",
            certSha256: identity.certSha256,
          });
          const okRes = yield* okClient.execute(
            HttpClientRequest.get(`https://127.0.0.1:${address.port}/`),
          );
          expect(okRes.status).toBe(200);
          expect(yield* okRes.text).toBe("ok:127.0.0.1");

          const redirRes = yield* okClient.execute(
            HttpClientRequest.get(`https://127.0.0.1:${address.port}/redirect`),
          );
          expect(redirRes.status).toBe(302);
          yield* redirRes.text.pipe(Effect.ignore);

          // Pin mismatch aborts TLS before writing any HTTP request line or Bearer token.
          const mismatchResult = yield* okClient
            .execute(
              HttpClientRequest.get(`https://127.0.0.1:${mitmAddress.port}/mcp`).pipe(
                HttpClientRequest.setHeader("authorization", "Bearer top-secret-token"),
              ),
            )
            .pipe(Effect.flip);
          expect(mismatchResult._tag).toBe("HttpClientError");
          expect(mismatchResult.reason._tag).toBe("TransportError");
          expect(
            (mismatchResult.reason.cause as { readonly code?: string } | undefined)?.code,
          ).toBe("ERR_T4_TLS_PIN_MISMATCH");
          expect(rawMitmAppBytes).toBe(0);

          // Plain HTTP URL is refused before dialing.
          const plainHttpResult = yield* okClient
            .execute(HttpClientRequest.get(`http://127.0.0.1:${address.port}/`))
            .pipe(Effect.flip);
          expect(plainHttpResult._tag).toBe("HttpClientError");

          // Unowned localAddress fails before reaching the server.
          const hitsBeforeBadBind = hitCount;
          const badBindClient = yield* factory.clientForPinnedTailnet({
            localAddress: "100.64.250.251",
            certSha256: CERT_SHA_B,
          });
          const badBindResult = yield* badBindClient
            .execute(HttpClientRequest.get(`https://127.0.0.1:${address.port}/`))
            .pipe(Effect.flip);
          expect(badBindResult._tag).toBe("HttpClientError");
          expect(hitCount).toBe(hitsBeforeBadBind);
        }),
      ),
  );

  it.live(
    "bounds pending TLS handshakes, aborts stalled sockets immediately, times out, and drains on retire",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          // Raw TCP server that accepts connections and intentionally never speaks TLS.
          const serverSockets = new Set<NodeNet.Socket>();
          const stalledServer = NodeNet.createServer((socket) => {
            serverSockets.add(socket);
            socket.on("close", () => {
              serverSockets.delete(socket);
            });
          });
          yield* Effect.acquireRelease(
            Effect.callback<void>((resume) => {
              stalledServer.listen(0, "127.0.0.1", () => resume(Effect.void));
            }),
            () =>
              Effect.callback<void>((resume) => {
                for (const socket of Array.from(serverSockets)) {
                  socket.destroy();
                }
                stalledServer.close(() => resume(Effect.void));
              }),
          );
          const addr = stalledServer.address();
          if (addr === null || typeof addr === "string") {
            throw new Error("Expected TCP server address");
          }

          const sendRequest = (
            agent: PinnedTailnetHttpsAgent,
            signal?: AbortSignal,
          ): Promise<Error> =>
            new Promise((resolve, reject) => {
              const req = NodeHttps.request(
                `https://127.0.0.1:${addr.port}/mcp`,
                { agent, ...(signal === undefined ? {} : { signal }) },
                () => reject(new Error("Expected stalled TLS handshake not to answer")),
              );
              req.on("error", (error) => resolve(error));
              req.end();
            });

          // 1. Short handshake timeout rejects cleanly and frees the pending slot.
          const timeoutAgent = new PinnedTailnetHttpsAgent(CERT_SHA_A, "127.0.0.1", {
            handshakeTimeoutMs: 60,
          });
          const timeoutError = (yield* Effect.promise(() => sendRequest(timeoutAgent))) as Error & {
            readonly code?: string;
          };
          expect(timeoutError.code).toBe("ETIMEDOUT");
          expect(timeoutAgent.pendingHandshakeCount).toBe(0);
          timeoutAgent.destroy();

          // 2. Abort cancels a stalled pending handshake immediately and caps concurrent pending sockets.
          const cappedAgent = new PinnedTailnetHttpsAgent(CERT_SHA_A, "127.0.0.1", {
            handshakeTimeoutMs: 30_000,
          });
          const controllers: Array<AbortController> = [];
          const pendingErrors: Array<Promise<Error>> = [];
          for (let index = 0; index < MAX_SOCKETS_PER_AGENT; index += 1) {
            const controller = new AbortController();
            controllers.push(controller);
            pendingErrors.push(sendRequest(cappedAgent, controller.signal));
          }
          expect(cappedAgent.pendingHandshakeCount).toBe(MAX_SOCKETS_PER_AGENT);

          // The (MAX_SOCKETS_PER_AGENT + 1)th request fails immediately with ERR_T4_TAILNET_HANDSHAKE_LIMIT.
          const overflowError = (yield* Effect.promise(() => sendRequest(cappedAgent))) as Error & {
            readonly code?: string;
          };
          expect(overflowError.code).toBe("ERR_T4_TAILNET_HANDSHAKE_LIMIT");

          // Retiring drains cleanly as soon as the stalled requests abort.
          let drained = false;
          cappedAgent.retire(() => {
            drained = true;
          });
          expect(drained).toBe(false);

          for (const controller of controllers) {
            controller.abort();
          }
          yield* Effect.promise(() => Promise.all(pendingErrors));
          expect(cappedAgent.pendingHandshakeCount).toBe(0);
          expect(drained).toBe(true);
        }),
      ),
  );
});
