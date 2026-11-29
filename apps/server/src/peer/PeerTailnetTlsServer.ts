// @effect-diagnostics nodeBuiltinImport:off - Dedicated peer-link pinned-TLS server uses node:https and node:crypto directly.
import * as NodeCrypto from "node:crypto";
import type * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import type * as NodeNet from "node:net";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import { ATTACHMENT_UPLOAD_ROUTE_PREFIX } from "../assets/AttachmentUpload.ts";

export interface EphemeralTailnetTlsIdentity {
  readonly keyPem: string;
  readonly certPem: string;
  readonly certSha256: string;
}

const derLength = (length: number): Buffer => {
  if (length < 0x80) return Buffer.from([length]);
  if (length < 0x100) return Buffer.from([0x81, length]);
  return Buffer.from([0x82, (length >> 8) & 0xff, length & 0xff]);
};

const derTag = (tag: number, body: Buffer): Buffer =>
  Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);

const derSequence = (...items: ReadonlyArray<Buffer>): Buffer => derTag(0x30, Buffer.concat(items));
const derSet = (...items: ReadonlyArray<Buffer>): Buffer => derTag(0x31, Buffer.concat(items));

const derInteger = (bytes: Buffer): Buffer => {
  let offset = 0;
  while (offset < bytes.length - 1 && bytes[offset] === 0) offset += 1;
  let value = bytes.subarray(offset);
  if ((value[0] ?? 0) & 0x80) value = Buffer.concat([Buffer.from([0]), value]);
  return derTag(0x02, value);
};

const derBitString = (bytes: Buffer): Buffer =>
  derTag(0x03, Buffer.concat([Buffer.from([0]), bytes]));
const derOid = (bytes: ReadonlyArray<number>): Buffer => derTag(0x06, Buffer.from(bytes));
const derUtf8 = (value: string): Buffer => derTag(0x0c, Buffer.from(value, "utf8"));
const derContextTag = (index: number, body: Buffer): Buffer => derTag(0xa0 | index, body);

const derUtcTime = (date: Date): Buffer => {
  const pad = (value: number) => String(value).padStart(2, "0");
  const formatted =
    `${pad(date.getUTCFullYear() % 100)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return derTag(0x17, Buffer.from(formatted, "ascii"));
};

/** Generates an in-memory self-signed ECDSA P-256 certificate for pinned peer-link TLS. */
export function generateEphemeralTailnetTlsIdentity(): EphemeralTailnetTlsIdentity {
  const { publicKey, privateKey } = NodeCrypto.generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const spki = publicKey.export({ type: "spki", format: "der" });
  const keyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const serial = NodeCrypto.randomBytes(16);
  serial[0] = ((serial[0] ?? 0) & 0x7f) | 0x01;
  // ecdsa-with-SHA256 (1.2.840.10045.4.3.2)
  const signatureAlgorithm = derSequence(derOid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]));
  // CN=t4-peer-tailnet (2.5.4.3)
  const commonName = derSequence(
    derSet(derSequence(derOid([0x55, 0x04, 0x03]), derUtf8("t4-peer-tailnet"))),
  );
  const now = Date.now();
  const notBefore = new Date(now - 60_000);
  const notAfter = new Date(now + 365 * 24 * 60 * 60 * 1_000);
  const tbsCertificate = derSequence(
    derContextTag(0, derInteger(Buffer.from([2]))),
    derInteger(serial),
    signatureAlgorithm,
    commonName,
    derSequence(derUtcTime(notBefore), derUtcTime(notAfter)),
    commonName,
    spki,
  );
  const signature = NodeCrypto.sign("sha256", tbsCertificate, privateKey);
  const certDer = derSequence(tbsCertificate, signatureAlgorithm, derBitString(signature));
  const parsedCert = new NodeCrypto.X509Certificate(certDer);
  const certSha256 = NodeCrypto.createHash("sha256").update(parsedCert.raw).digest("hex");
  const base64Lines = certDer.toString("base64").match(/.{1,64}/gu) ?? [];
  const certPem = `-----BEGIN CERTIFICATE-----\n${base64Lines.join("\n")}\n-----END CERTIFICATE-----\n`;
  return { keyPem, certPem, certSha256 };
}

const ALLOWED_EXACT_ROUTES: Readonly<Record<string, ReadonlySet<string>>> = {
  "/.well-known/t3/environment": new Set(["GET"]),
  "/mcp": new Set(["GET", "POST", "DELETE"]),
  "/api/peer-link/client-pairing": new Set(["POST"]),
  "/api/peer-link/routes": new Set(["GET"]),
  "/api/links/thread/stream": new Set(["GET"]),
  "/api/links/thread/history": new Set(["GET"]),
  "/api/links/thread/item": new Set(["GET"]),
  "/oauth/mcp/revoke": new Set(["POST"]),
};

/**
 * Only authenticated peer-link endpoints and HMAC-signed handoff uploads are reachable
 * on the direct TLS port; browser APIs, WebSockets, and local-only desktop routes stay closed.
 */
export function isAllowedPeerTailnetTlsRequest(
  method: string | undefined,
  rawUrl: string | undefined,
): boolean {
  if (method === undefined || rawUrl === undefined || !rawUrl.startsWith("/")) return false;
  const parsed = URL.parse(rawUrl, "https://peer.local");
  if (parsed === null || parsed.pathname.includes("..")) return false;
  const upperMethod = method.toUpperCase();
  const allowedMethods = ALLOWED_EXACT_ROUTES[parsed.pathname];
  if (allowedMethods !== undefined) return allowedMethods.has(upperMethod);
  if (upperMethod === "POST" && parsed.pathname.startsWith(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`)) {
    const tokenPart = parsed.pathname.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
    return tokenPart.length > 0 && !tokenPart.includes("/");
  }
  return false;
}

/** Running peer-link pinned-TLS endpoint metadata, exposed to route header & `/routes` handlers. */
export class PeerTailnetTlsEndpoint extends Context.Service<
  PeerTailnetTlsEndpoint,
  {
    readonly port: number;
    readonly certSha256: string;
    /** Advances monotonically whenever this server's advertised tailnet route changes. */
    readonly epochForRouteKey: (routeKey: string | null) => number;
  }
>()("t3/peer/PeerTailnetTlsEndpoint") {}

let monotonicRouteEpochFloor = 0;

/** Strictly monotonic epoch seeded from wall clock so restarts always supersede prior bindings. */
export const nextPeerTailnetRouteEpoch = (): number => {
  monotonicRouteEpochFloor = Math.max(monotonicRouteEpochFloor + 1, Date.now());
  return monotonicRouteEpochFloor;
};

export function makePeerTailnetTlsEndpoint(input: {
  readonly port: number;
  readonly certSha256: string;
}): PeerTailnetTlsEndpoint["Service"] {
  let epoch = nextPeerTailnetRouteEpoch();
  let lastKey: string | null | undefined = undefined;
  return PeerTailnetTlsEndpoint.of({
    port: input.port,
    certSha256: input.certSha256,
    epochForRouteKey: (routeKey) => {
      if (lastKey === undefined) {
        lastKey = routeKey;
        return epoch;
      }
      if (lastKey !== routeKey) {
        lastKey = routeKey;
        epoch = nextPeerTailnetRouteEpoch();
      }
      return epoch;
    },
  });
}

/**
 * Starts the dedicated certificate-pinned TLS listener for authenticated peer links.
 * Rejects non-tailnet TCP sockets before TLS handshake and enforces the peer-link route allowlist.
 */
export const startPeerTailnetTlsServer = Effect.fn("peer.startPeerTailnetTlsServer")(
  function* (input: {
    readonly bindHost?: string;
    readonly port?: number;
    readonly acceptsConnection: (socket: NodeNet.Socket) => boolean;
    readonly onRequest: (req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) => void;
  }) {
    const identity = generateEphemeralTailnetTlsIdentity();
    const server = NodeHttps.createServer(
      {
        key: identity.keyPem,
        cert: identity.certPem,
        minVersion: "TLSv1.2",
      },
      (req, res) => {
        if (!isAllowedPeerTailnetTlsRequest(req.method, req.url)) {
          res.writeHead(404, { "cache-control": "no-store", "content-type": "application/json" });
          res.end('{"error":"not_found"}');
          return;
        }
        input.onRequest(req, res);
      },
    );
    server.on("connection", (socket) => {
      if (!input.acceptsConnection(socket)) {
        socket.destroy();
      }
    });

    const listenPort = yield* Effect.acquireRelease(
      Effect.callback<number, Error>((resume) => {
        const onError = (error: Error) => {
          server.off("listening", onListening);
          resume(Effect.fail(error));
        };
        const onListening = () => {
          server.off("error", onError);
          const address = server.address();
          if (address === null || typeof address === "string") {
            resume(
              Effect.fail(new Error("Expected TCP listening address for peer tailnet TLS server.")),
            );
            return;
          }
          resume(Effect.succeed(address.port));
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(input.port ?? 0, input.bindHost ?? "0.0.0.0");
      }),
      () =>
        Effect.callback<void>((resume) => {
          server.close(() => resume(Effect.void));
          server.closeAllConnections?.();
        }),
    );

    return makePeerTailnetTlsEndpoint({ port: listenPort, certSha256: identity.certSha256 });
  },
);
