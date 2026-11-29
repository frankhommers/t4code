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
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import {
  generateEphemeralTailnetTlsIdentity,
  isAllowedPeerTailnetTlsRequest,
  makePeerTailnetTlsEndpoint,
  nextPeerTailnetRouteEpoch,
  startPeerTailnetTlsServer,
  tryNextPeerTailnetRouteEpoch,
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
const makeAbortController = () => new AbortController();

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

  it("persists monotonic tailnet route epochs atomically and refuses to publish on read/write failures", () => {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t4-tailnet-epoch-"));
    try {
      // Corrupted epoch file fails closed instead of silently resetting to 0.
      NodeFS.writeFileSync(NodePath.join(tempDir, "tailnet-route-epoch"), "corrupted\n", "utf8");
      expect(() => nextPeerTailnetRouteEpoch(tempDir)).toThrow();
      expect(tryNextPeerTailnetRouteEpoch(tempDir)).toBeNull();
      const brokenEndpoint = makePeerTailnetTlsEndpoint({
        port: 0,
        certSha256: "",
        stateDir: tempDir,
      });
      expect(brokenEndpoint.epochForRouteKey(null)).toBeNull();

      // Unwritable stateDir (a regular file path) also refuses to publish an unpersisted epoch.
      const blockingFile = NodePath.join(tempDir, "not-a-dir");
      NodeFS.writeFileSync(blockingFile, "x", "utf8");
      expect(() => nextPeerTailnetRouteEpoch(blockingFile)).toThrow();
      expect(tryNextPeerTailnetRouteEpoch(blockingFile)).toBeNull();

      // Valid persisted future epoch advances strictly monotonically with atomic temp cleanup.
      const futureEpoch = 4_000_000_000_000;
      const epochPath = NodePath.join(tempDir, "tailnet-route-epoch");
      NodeFS.writeFileSync(epochPath, `${futureEpoch}\n`, "utf8");
      const first = nextPeerTailnetRouteEpoch(tempDir);
      expect(first).toBeGreaterThan(futureEpoch);

      // Rename succeeds, directory fsync throws real EIO: fails closed without publishing/advancing.
      expect(() =>
        nextPeerTailnetRouteEpoch(tempDir, {
          fsyncDirectory: () => {
            throw Object.assign(new Error("simulated directory fsync EIO"), { code: "EIO" });
          },
        }),
      ).toThrow();
      expect(
        tryNextPeerTailnetRouteEpoch(tempDir, {
          fsyncDirectory: () => {
            throw Object.assign(new Error("simulated directory fsync EIO"), { code: "EIO" });
          },
        }),
      ).toBeNull();

      // Platform-unsupported directory fsync (ENOTSUP) is ignored cleanly and publishes next epoch.
      const second = nextPeerTailnetRouteEpoch(tempDir, {
        fsyncDirectory: () => {
          throw Object.assign(new Error("directory fsync unsupported"), { code: "ENOTSUP" });
        },
      });
      expect(second).toBeGreaterThan(first);
      expect(Number(NodeFS.readFileSync(epochPath, "utf8").trim())).toBe(second);
      expect(NodeFS.readdirSync(tempDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);

      // Write-phase failure (readable epoch file inside a read-only directory) refuses to publish.
      if (NodePath.sep === "/" && process.getuid?.() !== 0) {
        const roDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t4-tailnet-epoch-ro-"));
        try {
          NodeFS.writeFileSync(NodePath.join(roDir, "tailnet-route-epoch"), `${second}\n`, "utf8");
          NodeFS.chmodSync(roDir, 0o555);
          expect(() => nextPeerTailnetRouteEpoch(roDir)).toThrow();
          expect(tryNextPeerTailnetRouteEpoch(roDir)).toBeNull();
        } finally {
          NodeFS.chmodSync(roDir, 0o700);
          NodeFS.rmSync(roDir, { recursive: true, force: true });
        }
      }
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
          expect(timeoutError.code).toBe("ERR_T4_TAILNET_HANDSHAKE_TIMEOUT");
          expect(timeoutAgent.pendingHandshakeCount).toBe(0);
          timeoutAgent.destroy();

          // 2. Abort cancels a stalled pending handshake immediately and caps concurrent pending sockets.
          const cappedAgent = new PinnedTailnetHttpsAgent(CERT_SHA_A, "127.0.0.1", {
            handshakeTimeoutMs: 30_000,
          });
          const controllers: Array<AbortController> = [];
          const pendingErrors: Array<Promise<Error>> = [];
          for (let index = 0; index < MAX_SOCKETS_PER_AGENT; index += 1) {
            const controller = makeAbortController();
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

  it.live(
    "destroys pre-handshake TCP sockets on PeerTailnetTlsServer shutdown without hanging",
    () =>
      Effect.gen(function* () {
        let clientSocket: NodeNet.Socket | undefined;
        let clientClosed = false;
        const connected = Promise.withResolvers<void>();
        const closeDone = Promise.withResolvers<void>();

        const shutdownFinished = yield* Effect.scoped(
          Effect.gen(function* () {
            const endpoint = yield* startPeerTailnetTlsServer({
              bindHost: "127.0.0.1",
              acceptsConnection: () => true,
              onRequest: (_req, res) => {
                res.writeHead(200);
                res.end("ok");
              },
            });
            // Open a raw TCP socket and intentionally send zero TLS ClientHello bytes.
            clientSocket = NodeNet.connect({ host: "127.0.0.1", port: endpoint.port }, () => {
              connected.resolve();
            });
            clientSocket.once("close", () => {
              clientClosed = true;
              closeDone.resolve();
            });
            clientSocket.on("error", () => undefined);
            yield* Effect.promise(() => connected.promise);
          }),
        ).pipe(Effect.timeoutOption(Duration.seconds(1)));

        expect(shutdownFinished._tag).toBe("Some");
        yield* Effect.promise(() => closeDone.promise).pipe(
          Effect.timeoutOption(Duration.seconds(1)),
        );
        expect(clientClosed).toBe(true);
        clientSocket?.destroy();
      }),
  );

  it.live(
    "drains retired agent after active verified request finishes and serves queued requests when a full pool frees a slot",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const identity = generateEphemeralTailnetTlsIdentity();
          const heldResponses: Array<() => void> = [];
          let arrivals = 0;
          const waitForArrivals = (target: number) =>
            Effect.callback<void>((resume) => {
              const check = () => {
                if (arrivals >= target) {
                  resume(Effect.void);
                } else {
                  arrivalWaiters.push({ target, resolve: () => resume(Effect.void) });
                }
              };
              check();
            });
          const arrivalWaiters: Array<{ readonly target: number; readonly resolve: () => void }> =
            [];

          const server = NodeHttps.createServer(
            { key: identity.keyPem, cert: identity.certPem, minVersion: "TLSv1.2" },
            (req, res) => {
              if (req.url === "/hold") {
                res.writeHead(200, { "content-type": "text/plain" });
                res.flushHeaders();
                heldResponses.push(() => {
                  if (!res.writableEnded) res.end("released");
                });
              } else {
                res.writeHead(200, { "content-type": "text/plain" });
                res.end("ok");
              }
              arrivals += 1;
              for (let index = arrivalWaiters.length - 1; index >= 0; index -= 1) {
                const waiter = arrivalWaiters[index]!;
                if (arrivals >= waiter.target) {
                  arrivalWaiters.splice(index, 1);
                  waiter.resolve();
                }
              }
            },
          );
          yield* Effect.acquireRelease(
            Effect.callback<void>((resume) => {
              server.listen(0, "127.0.0.1", () => resume(Effect.void));
            }),
            () =>
              Effect.callback<void>((resume) => {
                for (const release of heldResponses) release();
                server.closeAllConnections?.();
                server.close(() => resume(Effect.void));
              }),
          );
          const addr = server.address();
          if (addr === null || typeof addr === "string") {
            throw new Error("Expected TCP server address");
          }

          const runHttps = (
            agent: PinnedTailnetHttpsAgent,
            path: string,
            signal?: AbortSignal,
          ): Promise<{ readonly status: number; readonly body: string }> =>
            new Promise((resolve, reject) => {
              const req = NodeHttps.request(
                `https://127.0.0.1:${addr.port}${path}`,
                { agent, ...(signal === undefined ? {} : { signal }) },
                (res) => {
                  const chunks: Array<Buffer> = [];
                  res.on("data", (chunk: Buffer) => chunks.push(chunk));
                  res.on("error", reject);
                  res.on("close", () => {
                    if (!res.complete) reject(new Error("aborted"));
                  });
                  res.on("end", () =>
                    resolve({
                      status: res.statusCode ?? 0,
                      body: Buffer.concat(chunks).toString("utf8"),
                    }),
                  );
                },
              );
              req.on("error", reject);
              req.on("close", () => reject(new Error("request closed")));
              req.end();
            });

          // 1. Retiring while a verified request is active waits for response completion, then drains.
          const retireAgent = new PinnedTailnetHttpsAgent(identity.certSha256, "127.0.0.1");
          const drainedSignal = Promise.withResolvers<void>();
          let drained = false;
          const activePromise = runHttps(retireAgent, "/hold");
          yield* waitForArrivals(1);
          retireAgent.retire(() => {
            drained = true;
            drainedSignal.resolve();
          });
          expect(drained).toBe(false);
          heldResponses.shift()?.();
          expect(yield* Effect.promise(() => activePromise)).toEqual({
            status: 200,
            body: "released",
          });
          const drainResult = yield* Effect.promise(() => drainedSignal.promise).pipe(
            Effect.timeoutOption(Duration.seconds(1)),
          );
          expect(drainResult._tag).toBe("Some");
          expect(drained).toBe(true);

          // 2. Full pool (16 active sockets) + 17th queued request: aborting socket #1 lets #17 succeed.
          const poolAgent = new PinnedTailnetHttpsAgent(identity.certSha256, "127.0.0.1");
          const baselineArrivals = arrivals;
          const abortFirst = makeAbortController();
          const activeRequests: Array<Promise<unknown>> = [];
          for (let index = 0; index < MAX_SOCKETS_PER_AGENT; index += 1) {
            const p = runHttps(
              poolAgent,
              "/hold",
              index === 0 ? abortFirst.signal : undefined,
            ).catch((error: unknown) => error);
            activeRequests.push(p);
          }
          yield* waitForArrivals(baselineArrivals + MAX_SOCKETS_PER_AGENT);

          // Queue 17th request while all 16 sockets are occupied, then destroy request #1.
          const queued17 = runHttps(poolAgent, "/fast");
          abortFirst.abort();
          expect(yield* Effect.promise(() => queued17)).toEqual({ status: 200, body: "ok" });

          // Release the remaining 15 active responses and verify clean retire/drain.
          while (heldResponses.length > 0) {
            heldResponses.shift()?.();
          }
          yield* Effect.promise(() => Promise.all(activeRequests));
          const poolDrained = Promise.withResolvers<void>();
          poolAgent.retire(() => {
            poolDrained.resolve();
          });
          expect(
            (yield* Effect.promise(() => poolDrained.promise).pipe(
              Effect.timeoutOption(Duration.seconds(1)),
            ))._tag,
          ).toBe("Some");
        }),
      ),
  );

  it.live(
    "fences queued requests already claimed by a freed socket from replacement timeout and prunes cancelled/failed queues on retire",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const identity = generateEphemeralTailnetTlsIdentity();
          const heldByKey = new Map<string, () => void>();
          const r17Held: Array<() => void> = [];
          let arrivals = 0;
          let r17Arrivals = 0;
          const arrivalWaiters: Array<{ readonly target: number; readonly resolve: () => void }> =
            [];
          const r17Waiter = Promise.withResolvers<void>();
          const waitForArrivals = (target: number) =>
            Effect.callback<void>((resume) => {
              if (arrivals >= target) {
                resume(Effect.void);
              } else {
                arrivalWaiters.push({ target, resolve: () => resume(Effect.void) });
              }
            });

          const tlsServer = NodeHttps.createServer(
            { key: identity.keyPem, cert: identity.certPem, minVersion: "TLSv1.2" },
            (req, res) => {
              if (req.url?.startsWith("/hold?")) {
                const key = req.url;
                res.writeHead(200, { "content-type": "text/plain" });
                res.flushHeaders();
                heldByKey.set(key, () => {
                  if (!res.writableEnded) res.end("released");
                });
              } else if (req.url === "/hold-r17") {
                r17Arrivals += 1;
                res.writeHead(200, { "content-type": "text/plain" });
                res.flushHeaders();
                r17Held.push(() => {
                  if (!res.writableEnded) res.end("r17-ok");
                });
                r17Waiter.resolve();
              } else {
                res.writeHead(200, { "content-type": "text/plain" });
                res.end("ok");
              }
              arrivals += 1;
              for (let index = arrivalWaiters.length - 1; index >= 0; index -= 1) {
                const waiter = arrivalWaiters[index]!;
                if (arrivals >= waiter.target) {
                  arrivalWaiters.splice(index, 1);
                  waiter.resolve();
                }
              }
            },
          );
          yield* Effect.acquireRelease(
            Effect.callback<void>((resume) => {
              tlsServer.listen(0, "127.0.0.1", () => resume(Effect.void));
            }),
            () =>
              Effect.callback<void>((resume) => {
                for (const release of heldByKey.values()) release();
                for (const release of r17Held) release();
                tlsServer.closeAllConnections?.();
                tlsServer.close(() => resume(Effect.void));
              }),
          );
          const tlsAddr = tlsServer.address();
          if (tlsAddr === null || typeof tlsAddr === "string") {
            throw new Error("Expected TLS server address");
          }

          // Transparent TCP proxy that stalls TLS handshakes on demand so replacement handshakes time out.
          let stallNextConnections = 0;
          const proxySockets = new Set<NodeNet.Socket>();
          let onStalledStarted: (() => void) | undefined;
          let onStalledClosed: (() => void) | undefined;
          const proxyServer = NodeNet.createServer((clientSock) => {
            proxySockets.add(clientSock);
            clientSock.on("close", () => {
              proxySockets.delete(clientSock);
            });
            clientSock.on("error", () => undefined);
            if (stallNextConnections > 0) {
              stallNextConnections -= 1;
              // Drain incoming ClientHello bytes without replying so FIN emits "close" immediately.
              clientSock.resume();
              onStalledStarted?.();
              clientSock.once("close", () => {
                onStalledClosed?.();
              });
              return;
            }
            const upstream = NodeNet.connect({ host: "127.0.0.1", port: tlsAddr.port });
            proxySockets.add(upstream);
            upstream.on("close", () => {
              proxySockets.delete(upstream);
            });
            upstream.on("error", () => clientSock.destroy());
            clientSock.on("error", () => upstream.destroy());
            clientSock.pipe(upstream);
            upstream.pipe(clientSock);
          });
          yield* Effect.acquireRelease(
            Effect.callback<void>((resume) => {
              proxyServer.listen(0, "127.0.0.1", () => resume(Effect.void));
            }),
            () =>
              Effect.callback<void>((resume) => {
                for (const sock of Array.from(proxySockets)) sock.destroy();
                proxyServer.close(() => resume(Effect.void));
              }),
          );
          const proxyAddr = proxyServer.address();
          if (proxyAddr === null || typeof proxyAddr === "string") {
            throw new Error("Expected proxy server address");
          }

          const runHttps = (
            agent: PinnedTailnetHttpsAgent,
            path: string,
            signal?: AbortSignal,
          ): Promise<{ readonly status: number; readonly body: string }> =>
            new Promise((resolve, reject) => {
              const req = NodeHttps.request(
                `https://127.0.0.1:${proxyAddr.port}${path}`,
                { agent, ...(signal === undefined ? {} : { signal }) },
                (res) => {
                  const chunks: Array<Buffer> = [];
                  res.on("data", (chunk: Buffer) => chunks.push(chunk));
                  res.on("error", reject);
                  res.on("close", () => {
                    if (!res.complete) reject(new Error("aborted"));
                  });
                  res.on("end", () =>
                    resolve({
                      status: res.statusCode ?? 0,
                      body: Buffer.concat(chunks).toString("utf8"),
                    }),
                  );
                },
              );
              req.on("error", reject);
              req.on("close", () => reject(new Error("request closed")));
              req.end();
            });

          // Scenario A: Full pool + R17 queued. Socket #1 aborts -> stalled replacement handshake for R17.
          // Socket #2 frees -> claims & sends R17. Replacement closes/times out -> MUST NOT fail R17!
          const agentA = new PinnedTailnetHttpsAgent(identity.certSha256, "127.0.0.1", {
            handshakeTimeoutMs: 80,
          });
          const abortA1 = makeAbortController();
          const activeA: Array<Promise<unknown>> = [];
          for (let index = 0; index < MAX_SOCKETS_PER_AGENT; index += 1) {
            activeA.push(
              runHttps(agentA, `/hold?a=${index}`, index === 0 ? abortA1.signal : undefined).catch(
                (error: unknown) => error,
              ),
            );
          }
          yield* waitForArrivals(MAX_SOCKETS_PER_AGENT);

          const stalledStarted = Promise.withResolvers<void>();
          const stalledClosed = Promise.withResolvers<void>();
          onStalledStarted = () => stalledStarted.resolve();
          onStalledClosed = () => stalledClosed.resolve();
          stallNextConnections = 1;
          const req17Promise = runHttps(agentA, "/hold-r17");
          // Also queue R17b behind R17 so the stalled replacement socket runs all the way to its real
          // 80ms ERR_T4_TAILNET_HANDSHAKE_TIMEOUT while R17 is waiting for headers on socket #2.
          const req17bPromise = runHttps(agentA, "/fast");
          abortA1.abort();
          // Ensure replacement handshake for R17 is actually in flight before socket #2 frees.
          expect(
            (yield* Effect.promise(() => stalledStarted.promise).pipe(
              Effect.timeoutOption(Duration.seconds(1)),
            ))._tag,
          ).toBe("Some");
          // Explicitly release non-aborted socket #1 so its freed socket immediately claims R17.
          heldByKey.get("/hold?a=1")?.();
          heldByKey.delete("/hold?a=1");
          yield* Effect.promise(() => r17Waiter.promise);
          expect(
            (yield* Effect.promise(() => stalledClosed.promise).pipe(
              Effect.timeoutOption(Duration.seconds(1)),
            ))._tag,
          ).toBe("Some");
          r17Held.shift()?.();
          expect(yield* Effect.promise(() => req17Promise)).toEqual({
            status: 200,
            body: "r17-ok",
          });
          expect(yield* Effect.promise(() => req17bPromise)).toEqual({
            status: 200,
            body: "ok",
          });
          expect(r17Arrivals).toBe(1);
          for (const release of heldByKey.values()) release();
          heldByKey.clear();
          yield* Effect.promise(() => Promise.all(activeA));
          agentA.destroy();

          // Scenario B: Aborted queued head #18 does not block live queued #19 behind it, and retire drains.
          const agentB = new PinnedTailnetHttpsAgent(identity.certSha256, "127.0.0.1");
          const baseB = arrivals;
          const abortB1 = makeAbortController();
          const abortB18 = makeAbortController();
          const activeB: Array<Promise<unknown>> = [];
          for (let index = 0; index < MAX_SOCKETS_PER_AGENT; index += 1) {
            activeB.push(
              runHttps(agentB, `/hold?b=${index}`, index === 0 ? abortB1.signal : undefined).catch(
                (error: unknown) => error,
              ),
            );
          }
          yield* waitForArrivals(baseB + MAX_SOCKETS_PER_AGENT);
          const req18 = runHttps(agentB, "/fast", abortB18.signal).catch((error: unknown) => error);
          const req19 = runHttps(agentB, "/fast");
          abortB18.abort();
          abortB1.abort();
          expect(yield* Effect.promise(() => req19)).toEqual({ status: 200, body: "ok" });
          yield* Effect.promise(() => req18);
          for (const release of heldByKey.values()) release();
          heldByKey.clear();
          yield* Effect.promise(() => Promise.all(activeB));
          const drainedB = Promise.withResolvers<void>();
          agentB.retire(() => drainedB.resolve());
          expect(
            (yield* Effect.promise(() => drainedB.promise).pipe(
              Effect.timeoutOption(Duration.seconds(1)),
            ))._tag,
          ).toBe("Some");

          // Scenario C: Replacement handshakes time out for queued #20 and follow-up #21 dispatched via
          // dispatchNextQueued -> both emit ERR_T4_TAILNET_HANDSHAKE_TIMEOUT and retire drains cleanly.
          const agentC = new PinnedTailnetHttpsAgent(identity.certSha256, "127.0.0.1", {
            handshakeTimeoutMs: 60,
          });
          const baseC = arrivals;
          const abortC1 = makeAbortController();
          const activeC: Array<Promise<unknown>> = [];
          for (let index = 0; index < MAX_SOCKETS_PER_AGENT; index += 1) {
            activeC.push(
              runHttps(agentC, `/hold?c=${index}`, index === 0 ? abortC1.signal : undefined).catch(
                (error: unknown) => error,
              ),
            );
          }
          yield* waitForArrivals(baseC + MAX_SOCKETS_PER_AGENT);
          stallNextConnections = 2;
          const req20Error = runHttps(agentC, "/fast").catch((error: unknown) => error);
          const req21Error = runHttps(agentC, "/fast").catch((error: unknown) => error);
          abortC1.abort();
          const err20 = (yield* Effect.promise(() => req20Error)) as Error & {
            readonly code?: string;
          };
          const err21 = (yield* Effect.promise(() => req21Error)) as Error & {
            readonly code?: string;
          };
          expect(err20.code).toBe("ERR_T4_TAILNET_HANDSHAKE_TIMEOUT");
          expect(err21.code).toBe("ERR_T4_TAILNET_HANDSHAKE_TIMEOUT");
          const drainedC = Promise.withResolvers<void>();
          agentC.retire(() => drainedC.resolve());
          for (const release of heldByKey.values()) release();
          heldByKey.clear();
          yield* Effect.promise(() => Promise.all(activeC));
          expect(
            (yield* Effect.promise(() => drainedC.promise).pipe(
              Effect.timeoutOption(Duration.seconds(1)),
            ))._tag,
          ).toBe("Some");
        }),
      ),
  );

  it.live(
    "settles pre-aborted, queued-aborted, and hard-destroyed requests exactly once without leaking handshake listeners",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const identity = generateEphemeralTailnetTlsIdentity();
          const heldResponses: Array<() => void> = [];
          let arrivals = 0;
          const arrivalWaiters: Array<{ readonly target: number; readonly resolve: () => void }> =
            [];

          const tlsServer = NodeHttps.createServer(
            { cert: identity.certPem, key: identity.keyPem },
            (req, res) => {
              arrivals += 1;
              if (req.url?.startsWith("/hold")) {
                heldResponses.push(() => {
                  res.writeHead(200, { "content-type": "text/plain" });
                  res.end("held");
                });
              } else {
                res.writeHead(200, { "content-type": "text/plain" });
                res.end("ok");
              }
              for (let index = arrivalWaiters.length - 1; index >= 0; index -= 1) {
                const waiter = arrivalWaiters[index];
                if (waiter !== undefined && arrivals >= waiter.target) {
                  arrivalWaiters.splice(index, 1);
                  waiter.resolve();
                }
              }
            },
          );
          yield* Effect.acquireRelease(
            Effect.promise(
              () => new Promise<void>((resolve) => tlsServer.listen(0, "127.0.0.1", resolve)),
            ),
            () =>
              Effect.promise(
                () =>
                  new Promise<void>((resolve) => {
                    for (const release of heldResponses.splice(0)) release();
                    tlsServer.closeAllConnections();
                    tlsServer.close(() => resolve());
                  }),
              ),
          );
          const addr = tlsServer.address() as NodeNet.AddressInfo;

          const waitForArrivals = (target: number) =>
            Effect.promise(
              () =>
                new Promise<void>((resolve) => {
                  if (arrivals >= target) {
                    resolve();
                    return;
                  }
                  arrivalWaiters.push({ target, resolve });
                }),
            );

          const trackRequest = (
            agent: PinnedTailnetHttpsAgent,
            path: string,
            signal?: AbortSignal,
          ) => {
            const settled = Promise.withResolvers<{
              readonly errors: Array<Error & { readonly code?: string }>;
              readonly closeCount: number;
              readonly status: number | null;
            }>();
            const errors: Array<Error & { readonly code?: string }> = [];
            let closeCount = 0;
            let status: number | null = null;
            const req = NodeHttps.request(
              `https://127.0.0.1:${addr.port}${path}`,
              { agent, ...(signal === undefined ? {} : { signal }) },
              (res) => {
                status = res.statusCode ?? null;
                res.resume();
              },
            );
            req.on("error", (error: Error & { readonly code?: string }) => {
              errors.push(error);
            });
            req.on("close", () => {
              closeCount += 1;
              // Allow any accidental synchronous duplicate emissions on the same tick to show up.
              queueMicrotask(() => settled.resolve({ errors, closeCount, status }));
            });
            req.end();
            return { req, settled: settled.promise };
          };

          // 1. Pre-aborted signal on an empty pool must emit AbortError + close exactly once.
          const emptyAgent = new PinnedTailnetHttpsAgent(identity.certSha256, "127.0.0.1");
          const preAborted = makeAbortController();
          preAborted.abort();
          const preAbortedRun = trackRequest(emptyAgent, "/fast", preAborted.signal);
          const preAbortedOutcome = yield* Effect.promise(() => preAbortedRun.settled).pipe(
            Effect.timeoutOption(Duration.seconds(1)),
          );
          expect(preAbortedOutcome._tag).toBe("Some");
          if (preAbortedOutcome._tag === "Some") {
            expect(preAbortedOutcome.value.errors).toHaveLength(1);
            expect(preAbortedOutcome.value.errors[0]?.code).toBe("ABORT_ERR");
            expect(preAbortedOutcome.value.closeCount).toBe(1);
          }

          // Verify a healthy keep-alive socket does not retain our handshake error/close listeners.
          const warmRun = trackRequest(emptyAgent, "/fast");
          const warmOutcome = yield* Effect.promise(() => warmRun.settled);
          expect(warmOutcome.status).toBe(200);
          const pooledFreeSockets = Object.values(emptyAgent.freeSockets).flatMap(
            (list) => list ?? [],
          );
          expect(pooledFreeSockets.length).toBeGreaterThan(0);
          for (const sock of pooledFreeSockets) {
            expect(sock.listenerCount("secureConnect")).toBe(0);
            expect(sock.listenerCount("error")).toBeLessThanOrEqual(1);
            expect(sock.listeners("error").map((fn) => fn.name)).not.toContain("onHandshakeError");
            expect(sock.listeners("close").map((fn) => fn.name)).not.toContain("onHandshakeClose");
          }
          emptyAgent.destroy();

          // 2. Full pool (16 active sockets stay held): cancelling queued #17 settles immediately
          //    with AbortError + close once without waiting for any active socket to close.
          const fullAgent = new PinnedTailnetHttpsAgent(identity.certSha256, "127.0.0.1");
          const base = arrivals;
          const activeRuns = Array.from({ length: MAX_SOCKETS_PER_AGENT }, (_, index) =>
            trackRequest(fullAgent, `/hold?i=${index}`),
          );
          yield* waitForArrivals(base + MAX_SOCKETS_PER_AGENT);
          const queuedAbort = makeAbortController();
          const queued17 = trackRequest(fullAgent, "/fast", queuedAbort.signal);
          queuedAbort.abort();
          const queued17Outcome = yield* Effect.promise(() => queued17.settled).pipe(
            Effect.timeoutOption(Duration.seconds(1)),
          );
          expect(queued17Outcome._tag).toBe("Some");
          if (queued17Outcome._tag === "Some") {
            expect(queued17Outcome.value.errors).toHaveLength(1);
            expect(queued17Outcome.value.errors[0]?.code).toBe("ABORT_ERR");
            expect(queued17Outcome.value.closeCount).toBe(1);
          }

          // 3. Hard destroy() with 16 active sockets + 17 queued requests (> active count) must
          //    fail every single queued request once with ERR_T4_TAILNET_AGENT_CLOSED (no hang).
          const queuedOverflow = Array.from({ length: MAX_SOCKETS_PER_AGENT + 1 }, (_, index) =>
            trackRequest(fullAgent, `/fast?q=${index}`),
          );
          fullAgent.destroy();
          const overflowOutcomes = yield* Effect.promise(() =>
            Promise.all(queuedOverflow.map((entry) => entry.settled)),
          ).pipe(Effect.timeoutOption(Duration.seconds(1)));
          expect(overflowOutcomes._tag).toBe("Some");
          if (overflowOutcomes._tag === "Some") {
            expect(overflowOutcomes.value).toHaveLength(MAX_SOCKETS_PER_AGENT + 1);
            for (const outcome of overflowOutcomes.value) {
              expect(outcome.errors).toHaveLength(1);
              expect(outcome.errors[0]?.code).toBe("ERR_T4_TAILNET_AGENT_CLOSED");
              expect(outcome.closeCount).toBe(1);
            }
          }
          for (const release of heldResponses.splice(0)) release();
          yield* Effect.promise(() => Promise.all(activeRuns.map((entry) => entry.settled)));
        }),
      ),
  );
});
