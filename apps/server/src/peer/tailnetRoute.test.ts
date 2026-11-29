// @effect-diagnostics-next-line nodeBuiltinImport:off - Verifies raw socket localAddress binding against a local listener.
import * as NodeHttp from "node:http";
import type * as NodeOS from "node:os";

import { describe, expect, it } from "@effect/vitest";
import { parseTailscaleStatus } from "@t3tools/tailscale";
import * as Effect from "effect/Effect";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import {
  classifyPeerLinkTransport,
  formatTailnetRouteHeader,
  makeLiveTailnetHttpClientFactory,
  parseTailnetIpv4Origin,
  parseTailnetRouteHeader,
  verifyOutboundTailnetRoute,
} from "./tailnetRoute.ts";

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
  it("parses strict http 100.64/10 origins and rejects malformed or non-tailnet URLs", () => {
    expect(parseTailnetIpv4Origin("http://100.64.0.20:3773")).toEqual({
      origin: "http://100.64.0.20:3773",
      ip: "100.64.0.20",
    });
    expect(parseTailnetIpv4Origin("http://100.64.0.20:3773/")).toEqual({
      origin: "http://100.64.0.20:3773",
      ip: "100.64.0.20",
    });
    expect(parseTailnetIpv4Origin("https://100.64.0.20:3773")).toBeNull();
    expect(parseTailnetIpv4Origin("http://100.64.0.20:3773/mcp")).toBeNull();
    expect(parseTailnetIpv4Origin("http://user:pass@100.64.0.20:3773")).toBeNull();
    expect(parseTailnetIpv4Origin("http://192.168.1.20:3773")).toBeNull();
    expect(parseTailnetIpv4Origin("http://box.tailnet.ts.net:3773")).toBeNull();
  });

  it("formats and parses authenticated tailnet route headers", () => {
    const header = formatTailnetRouteHeader({
      nodeId: "nHome",
      url: "http://100.64.0.20:3773",
    });
    expect(header).toBe("nHome http://100.64.0.20:3773");
    expect(parseTailnetRouteHeader(header)).toEqual({
      kind: "route",
      route: { nodeId: "nHome", url: "http://100.64.0.20:3773" },
    });
    expect(parseTailnetRouteHeader(formatTailnetRouteHeader(null))).toEqual({ kind: "clear" });
    expect(parseTailnetRouteHeader("nHome http://192.168.1.20:3773")).toBeNull();
    expect(parseTailnetRouteHeader("invalid")).toBeNull();
  });

  it.effect("enforces fail-closed send-time verification for outbound 100.x routes", () =>
    Effect.gen(function* () {
      const status = yield* makeStatus();
      const interfaces = ipv4OnlyUtunInterfaces("100.64.0.10");

      // Passes when Running + non-shared peer + matching stableNodeId + local interface present (even IPv4-only utun).
      const verified = verifyOutboundTailnetRoute({
        url: "http://100.64.0.20:3773",
        expectedNodeId: "nHome",
        status,
        interfaces,
      });
      expect(verified).not.toBeNull();
      expect(verified?.localIpv4).toBe("100.64.0.10");
      expect(verified?.peer.stableNodeId).toBe("nHome");

      // Refuses when local interface dropped the tailnet IP (even if cached status still says Running).
      expect(
        verifyOutboundTailnetRoute({
          url: "http://100.64.0.20:3773",
          expectedNodeId: "nHome",
          status,
          interfaces: {},
        }),
      ).toBeNull();

      // Refuses unauthenticated / unbound candidate with no expectedNodeId.
      expect(
        verifyOutboundTailnetRoute({
          url: "http://100.64.0.20:3773",
          expectedNodeId: null,
          status,
          interfaces,
        }),
      ).toBeNull();

      // Refuses after switching tailnets when stableNodeId no longer matches.
      expect(
        verifyOutboundTailnetRoute({
          url: "http://100.64.0.20:3773",
          expectedNodeId: "nDifferentAccountNode",
          status,
          interfaces,
        }),
      ).toBeNull();

      // Refuses shared-in peer from another tailnet.
      expect(
        verifyOutboundTailnetRoute({
          url: "http://100.64.0.40:3773",
          expectedNodeId: "nShared",
          status,
          interfaces,
        }),
      ).toBeNull();

      // Refuses when Tailscale backend is Stopped.
      expect(
        verifyOutboundTailnetRoute({
          url: "http://100.64.0.20:3773",
          expectedNodeId: "nHome",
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
            url: "http://100.64.0.20:3773",
            tailscaleStatus: status,
          }),
        ).toBe("tailscale-direct");
        expect(
          classifyPeerLinkTransport({
            url: "http://100.64.0.30:3773",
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
    "pins outbound TCP source localAddress via NodeHttpClient and never follows redirects",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let hitCount = 0;
          const server = NodeHttp.createServer((req, res) => {
            hitCount += 1;
            if (req.url === "/redirect") {
              res.writeHead(302, { location: "/target" });
              res.end();
              return;
            }
            res.end(`ok:${req.socket.remoteAddress}`);
          });
          yield* Effect.acquireRelease(
            Effect.callback<void>((resume) => {
              server.listen(0, "127.0.0.1", () => resume(Effect.void));
            }),
            () =>
              Effect.callback<void>((resume) => {
                server.close(() => resume(Effect.void));
              }),
          );
          const address = server.address();
          if (address === null || typeof address === "string") {
            throw new Error("Expected TCP server address");
          }
          const factory = yield* makeLiveTailnetHttpClientFactory;

          const okClient = yield* factory.clientForLocalAddress("127.0.0.1");
          const okRes = yield* okClient.execute(
            HttpClientRequest.get(`http://127.0.0.1:${address.port}/`),
          );
          expect(okRes.status).toBe(200);
          expect(yield* okRes.text).toBe("ok:127.0.0.1");

          const redirRes = yield* okClient.execute(
            HttpClientRequest.get(`http://127.0.0.1:${address.port}/redirect`),
          );
          expect(redirRes.status).toBe(302);

          const hitsBeforeBadBind = hitCount;
          const badClient = yield* factory.clientForLocalAddress("100.64.250.251");
          const badResult = yield* badClient
            .execute(HttpClientRequest.get(`http://127.0.0.1:${address.port}/`))
            .pipe(Effect.flip);
          expect(badResult._tag).toBe("HttpClientError");
          expect(hitCount).toBe(hitsBeforeBadBind);
        }),
      ),
  );
});
