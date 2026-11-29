// @effect-diagnostics nodeBuiltinImport:off - Dedicated peer-link pinned-TLS server uses node:https, node:crypto, node:fs, and node:path directly.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import type * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import type * as NodeNet from "node:net";
import * as NodePath from "node:path";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import { ATTACHMENT_UPLOAD_ROUTE_PREFIX } from "../assets/AttachmentUpload.ts";

const EPOCH_FILE_NAME = "tailnet-route-epoch";
const peerTailnetTlsRequests = new WeakSet<object>();

/** Marks an incoming Node request as originating from the peer-only Tailscale TLS listener. */
export const markPeerTailnetTlsRequest = (req: NodeHttp.IncomingMessage): void => {
  peerTailnetTlsRequests.add(req);
};

/** Unforgeable in-process check for whether an Effect HTTP request arrived on the peer-only TLS port. */
export const isPeerTailnetTlsRequest = (request: { readonly source?: unknown }): boolean =>
  request.source !== null &&
  request.source !== undefined &&
  typeof request.source === "object" &&
  peerTailnetTlsRequests.has(request.source);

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
 * Rejects any path where WHATWG normalization differs from the raw path (or contains `;` / `..` /
 * backslashes / encoded traversal) so the allowlist and FindMyWay router always see the same path.
 */
export function isAllowedPeerTailnetTlsRequest(
  method: string | undefined,
  rawUrl: string | undefined,
): boolean {
  if (method === undefined || rawUrl === undefined || !rawUrl.startsWith("/")) return false;
  if (
    rawUrl.startsWith("//") ||
    rawUrl.includes("\\") ||
    rawUrl.includes("#") ||
    rawUrl.includes(";")
  ) {
    return false;
  }
  const queryIndex = rawUrl.indexOf("?");
  const rawPath = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
  if (rawPath.includes("..") || /%2e|%2f|%5c|%3b/iu.test(rawPath)) return false;
  const parsed = URL.parse(rawUrl, "https://peer.local");
  if (parsed === null || parsed.pathname !== rawPath) return false;
  const upperMethod = method.toUpperCase();
  const allowedMethods = ALLOWED_EXACT_ROUTES[rawPath];
  if (allowedMethods !== undefined) return allowedMethods.has(upperMethod);
  if (upperMethod === "POST" && rawPath.startsWith(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`)) {
    const tokenPart = rawPath.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
    return /^[A-Za-z0-9._-]+$/u.test(tokenPart);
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

const monotonicRouteEpochByDir = new Map<string, number>();

const readPersistedEpoch = (stateDir: string): number => {
  try {
    const raw = NodeFS.readFileSync(NodePath.join(stateDir, EPOCH_FILE_NAME), "utf8").trim();
    if (!/^\d{1,15}$/u.test(raw)) return 0;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
  } catch {
    return 0;
  }
};

const writePersistedEpoch = (stateDir: string, epoch: number): void => {
  try {
    NodeFS.mkdirSync(stateDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(stateDir, EPOCH_FILE_NAME), `${epoch}\n`, "utf8");
  } catch {
    // Best effort on read-only filesystems; in-memory monotonic floor still applies.
  }
};

/**
 * Strictly monotonic epoch persisted under `stateDir` when provided so peer restarts
 * supersede prior bindings even across NTP backward clock jumps.
 */
export const nextPeerTailnetRouteEpoch = (stateDir?: string): number => {
  const floorKey = stateDir ?? "";
  const inMemoryFloor = monotonicRouteEpochByDir.get(floorKey) ?? 0;
  const persisted = stateDir === undefined ? 0 : readPersistedEpoch(stateDir);
  const next = Math.max(inMemoryFloor + 1, persisted + 1, Date.now());
  monotonicRouteEpochByDir.set(floorKey, next);
  if (stateDir !== undefined) {
    writePersistedEpoch(stateDir, next);
  }
  return next;
};

export function makePeerTailnetTlsEndpoint(input: {
  readonly port: number;
  readonly certSha256: string;
  readonly stateDir?: string;
}): PeerTailnetTlsEndpoint["Service"] {
  let epoch = nextPeerTailnetRouteEpoch(input.stateDir);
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
        epoch = nextPeerTailnetRouteEpoch(input.stateDir);
      }
      return epoch;
    },
  });
}

/**
 * Starts the dedicated certificate-pinned TLS listener for authenticated peer links.
 * Rejects non-tailnet TCP sockets before TLS handshake, enforces the strict peer-link route
 * allowlist, and marks forwarded requests so `/mcp` only admits peer-link sessions.
 */
export const startPeerTailnetTlsServer = Effect.fn("peer.startPeerTailnetTlsServer")(
  function* (input: {
    readonly bindHost?: string;
    readonly port?: number;
    readonly stateDir?: string;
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
        markPeerTailnetTlsRequest(req);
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

    return makePeerTailnetTlsEndpoint({
      port: listenPort,
      certSha256: identity.certSha256,
      ...(input.stateDir === undefined ? {} : { stateDir: input.stateDir }),
    });
  },
);
