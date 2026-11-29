// @effect-diagnostics nodeBuiltinImport:off - Dedicated peer-link pinned-TLS server uses node:https, node:crypto, node:fs, and node:path directly.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import type * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import type * as NodeNet from "node:net";
import * as NodePath from "node:path";

import * as Clock from "effect/Clock";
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
export function generateEphemeralTailnetTlsIdentity(nowMs?: number): EphemeralTailnetTlsIdentity {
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
  // @effect-diagnostics-next-line globalDate:off -- Synchronous fallback for direct unit calls.
  const now = nowMs ?? Date.now();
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
    /** Advances monotonically whenever this server's advertised tailnet route changes, or null if persistence failed. */
    readonly epochForRouteKey: (routeKey: string | null) => number | null;
  }
>()("t3/peer/PeerTailnetTlsEndpoint") {}

const monotonicRouteEpochByDir = new Map<string, number>();

type PersistedEpochRead =
  | { readonly kind: "missing" }
  | { readonly kind: "ok"; readonly epoch: number }
  | { readonly kind: "error"; readonly cause: unknown };

const UNSUPPORTED_DIR_FSYNC_ERROR_CODES = new Set([
  "EINVAL",
  "ENOTSUP",
  "EOPNOTSUPP",
  "EISDIR",
  "ENOSYS",
]);

export interface TailnetEpochPersistOps {
  readonly fsyncDirectory?: (dirPath: string) => void;
}

const readPersistedEpoch = (stateDir: string): PersistedEpochRead => {
  const targetPath = NodePath.join(stateDir, EPOCH_FILE_NAME);
  try {
    const raw = NodeFS.readFileSync(targetPath, "utf8").trim();
    if (!/^\d{1,15}$/u.test(raw)) {
      return {
        kind: "error",
        cause: new Error(`Corrupted tailnet route epoch file at ${targetPath}.`),
      };
    }
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed > 0
      ? { kind: "ok", epoch: parsed }
      : {
          kind: "error",
          cause: new Error(`Out-of-range tailnet route epoch at ${targetPath}.`),
        };
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException | null)?.code === "ENOENT") {
      return { kind: "missing" };
    }
    return { kind: "error", cause };
  }
};

const defaultFsyncDirectory = (dirPath: string): void => {
  // Windows does not support opening a directory with openSync("r") for fsync.
  if (NodePath.sep === "\\") return;
  const dirFd = NodeFS.openSync(dirPath, "r");
  try {
    NodeFS.fsyncSync(dirFd);
  } finally {
    NodeFS.closeSync(dirFd);
  }
};

const syncDirectoryBestSupported = (stateDir: string, ops?: TailnetEpochPersistOps): void => {
  try {
    (ops?.fsyncDirectory ?? defaultFsyncDirectory)(stateDir);
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException | null)?.code;
    if (code !== undefined && UNSUPPORTED_DIR_FSYNC_ERROR_CODES.has(code)) {
      return;
    }
    throw cause;
  }
};

const writePersistedEpochAtomic = (
  stateDir: string,
  epoch: number,
  ops?: TailnetEpochPersistOps,
): void => {
  NodeFS.mkdirSync(stateDir, { recursive: true });
  const targetPath = NodePath.join(stateDir, EPOCH_FILE_NAME);
  const tmpPath = NodePath.join(
    stateDir,
    `${EPOCH_FILE_NAME}.${process.pid}.${NodeCrypto.randomBytes(6).toString("hex")}.tmp`,
  );
  let fd: number | undefined;
  let renamed = false;
  try {
    fd = NodeFS.openSync(tmpPath, "wx", 0o600);
    NodeFS.writeFileSync(fd, `${epoch}\n`, "utf8");
    NodeFS.fsyncSync(fd);
    NodeFS.closeSync(fd);
    fd = undefined;
    NodeFS.renameSync(tmpPath, targetPath);
    renamed = true;
    syncDirectoryBestSupported(stateDir, ops);
  } catch (cause) {
    if (fd !== undefined) {
      try {
        NodeFS.closeSync(fd);
      } catch {
        // Ignore secondary close errors during rollback.
      }
    }
    if (!renamed) {
      try {
        NodeFS.rmSync(tmpPath, { force: true });
      } catch {
        // Ignore secondary temp cleanup errors during rollback.
      }
    }
    throw new Error(`Could not durably persist tailnet route epoch at ${targetPath}.`, { cause });
  }
};

/**
 * Strictly monotonic epoch persisted atomically (write + fsync + rename + dir fsync) under
 * `stateDir` before publishing so restarts supersede prior bindings even across NTP rollbacks.
 * Throws without advancing the floor when `stateDir` is unreadable/corrupted or persistence fails.
 */
export const nextPeerTailnetRouteEpoch = (
  stateDir?: string,
  ops?: TailnetEpochPersistOps,
): number => {
  const floorKey = stateDir ?? "";
  const inMemoryFloor = monotonicRouteEpochByDir.get(floorKey) ?? 0;
  let persisted = 0;
  if (stateDir !== undefined) {
    const read = readPersistedEpoch(stateDir);
    if (read.kind === "error") {
      throw new Error(
        `Could not read persisted tailnet route epoch at ${NodePath.join(stateDir, EPOCH_FILE_NAME)}.`,
        { cause: read.cause },
      );
    }
    persisted = read.kind === "ok" ? read.epoch : 0;
  }
  const next = Math.max(inMemoryFloor + 1, persisted + 1, Date.now());
  if (stateDir !== undefined) {
    writePersistedEpochAtomic(stateDir, next, ops);
  }
  monotonicRouteEpochByDir.set(floorKey, next);
  return next;
};

/** Best-effort wrapper returning `null` instead of throwing when durable persistence fails. */
export const tryNextPeerTailnetRouteEpoch = (
  stateDir?: string,
  ops?: TailnetEpochPersistOps,
): number | null => {
  try {
    return nextPeerTailnetRouteEpoch(stateDir, ops);
  } catch {
    return null;
  }
};

export function makePeerTailnetTlsEndpoint(input: {
  readonly port: number;
  readonly certSha256: string;
  readonly stateDir?: string;
  readonly initialEpoch?: number | null;
}): PeerTailnetTlsEndpoint["Service"] {
  let epoch =
    input.initialEpoch !== undefined
      ? input.initialEpoch
      : tryNextPeerTailnetRouteEpoch(input.stateDir);
  let lastKey: string | null | undefined = undefined;
  return PeerTailnetTlsEndpoint.of({
    port: input.port,
    certSha256: input.certSha256,
    epochForRouteKey: (routeKey) => {
      if (epoch === null) {
        epoch = tryNextPeerTailnetRouteEpoch(input.stateDir);
        if (epoch !== null) {
          lastKey = routeKey;
        }
        return epoch;
      }
      if (lastKey === undefined) {
        lastKey = routeKey;
        return epoch;
      }
      if (lastKey !== routeKey) {
        const next = tryNextPeerTailnetRouteEpoch(input.stateDir);
        if (next === null) return null;
        lastKey = routeKey;
        epoch = next;
      }
      return epoch;
    },
  });
}

/**
 * Starts the dedicated certificate-pinned TLS listener for authenticated peer links.
 * Rejects non-tailnet TCP sockets before TLS handshake, tracks all open TCP sockets so shutdown
 * never hangs on pre-handshake connections, and marks forwarded requests for `/mcp` auth.
 */
export const startPeerTailnetTlsServer = Effect.fn("peer.startPeerTailnetTlsServer")(
  function* (input: {
    readonly bindHost?: string;
    readonly port?: number;
    readonly stateDir?: string;
    readonly acceptsConnection: (socket: NodeNet.Socket) => boolean;
    readonly onRequest: (req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) => void;
  }) {
    // Persist the initial epoch before binding so we never publish unpersisted epochs.
    const initialEpoch = yield* Effect.try({
      try: () => nextPeerTailnetRouteEpoch(input.stateDir),
      catch: (cause) =>
        cause instanceof Error ? cause : new Error("Could not persist tailnet route epoch."),
    });
    const nowMs = yield* Clock.currentTimeMillis;
    const identity = generateEphemeralTailnetTlsIdentity(nowMs);
    const openSockets = new Set<NodeNet.Socket>();
    const server = NodeHttps.createServer(
      {
        key: identity.keyPem,
        cert: identity.certPem,
        minVersion: "TLSv1.2",
        handshakeTimeout: 10_000,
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
        return;
      }
      openSockets.add(socket);
      socket.once("close", () => {
        openSockets.delete(socket);
      });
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
          // Destroy pre-handshake TCP sockets too; closeAllConnections only covers HTTP-upgraded ones.
          for (const socket of Array.from(openSockets)) {
            socket.destroy();
          }
          openSockets.clear();
        }),
    );

    return makePeerTailnetTlsEndpoint({
      port: listenPort,
      certSha256: identity.certSha256,
      initialEpoch,
      ...(input.stateDir === undefined ? {} : { stateDir: input.stateDir }),
    });
  },
);
