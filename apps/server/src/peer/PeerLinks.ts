import {
  AuthMcpClientAccess,
  AuthMcpRegistrationError,
  AuthMcpTokenError,
  EnvironmentHttpApi,
  EnvironmentId,
  type ExecutionEnvironmentCapabilities,
  MCP_PEER_LINK_SOFTWARE_ID,
  type PeerLink,
  type PeerLinkCreateInput,
  PeerLinkError,
  type PeerLinkName,
  type PeerLinkSummary,
  type PeerLinkTailnetRoute,
  type PeerLinkTransport,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import { isLocalLoopbackHost, isTailnetHost } from "@t3tools/shared/hostClassification";
import type { TailscaleStatus } from "@t3tools/tailscale";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { RELAY_URL_SECRET } from "../cloud/config.ts";
import { relayUrlConfig } from "../cloud/publicConfig.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TailscaleHost from "../tailscale/TailscaleHost.ts";
import {
  classifyPeerLinkTransport,
  isRfc1918LanAddress,
  isTailnetIpv4Origin,
  makeLiveTailnetHttpClientFactory,
  noRedirectHttpClient,
  parseTailnetIpv4Origin,
  PeerNetworkInterfaces,
  PeerTailnetHttpClientFactory,
  verifyOutboundTailnetRoute,
} from "./tailnetRoute.ts";

const PeerHttpApi = HttpApi.make(EnvironmentHttpApi.identifier)
  .add(EnvironmentHttpApi.groups.metadata)
  .add(EnvironmentHttpApi.groups.mcpOAuth)
  .add(EnvironmentHttpApi.groups.peerLink)
  .annotateMerge(EnvironmentHttpApi.annotations);

/** Cooldown between best-effort authenticated tailnet route syncs per peer during listing. */
const TAILNET_ROUTE_SYNC_COOLDOWN_MS = 60_000;
const TAILNET_ROUTE_SYNC_TIMEOUT = Duration.seconds(2);
const TAILNET_REPROBE_TIMEOUT = Duration.millis(1_200);

/** The redirect registered for a link. Nothing ever listens there: the code comes back in the response. */
const LINK_REDIRECT_URI = "http://127.0.0.1/t3code-peer-link";
/**
 * How long a peer's descriptor or MCP handshake may take before a route counts
 * as unreachable. A tailnet or relayed route to a machine that is waking up takes longer.
 */
export const probeTimeout = (origin: string) =>
  isLocalLoopbackHost(new URL(origin).hostname) ? Duration.seconds(3) : Duration.seconds(10);
/** How long a listing waits on a link's addresses; a real call still gives a waking peer `probeTimeout`. */
const LIST_PROBE_TIMEOUT = Duration.seconds(3);

/** Node's TLS verification code in a failed request's cause chain, if any. */
export const certificateErrorCode = (error: unknown) => {
  let current = error;
  for (let depth = 0; depth < 6 && Predicate.isObject(current); depth++) {
    if (
      Predicate.hasProperty(current, "code") &&
      typeof current.code === "string" &&
      /CERT|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)|INVALID_(CA|PURPOSE)|PATH_LENGTH_EXCEEDED|HOSTNAME_MISMATCH/.test(
        current.code,
      )
    )
      return current.code;
    current = Predicate.hasProperty(current, "cause") ? current.cause : undefined;
  }
  return undefined;
};

/** A usable link: where to reach the peer and the token to send there. */
export interface ResolvedPeerLink {
  readonly link: PeerLink;
  /** The first address that answered as this peer. */
  readonly url: string;
  readonly token: string;
  /** What the peer said it can do when it answered. */
  readonly capabilities: ExecutionEnvironmentCapabilities;
  /** Transport of `url`, classified server-side. */
  readonly transport?: PeerLinkTransport;
  /**
   * HTTP client bound for `url` (no-redirect for HTTPS/LAN; OS `localAddress`-bound
   * `node:http` for verified Tailscale IPv4 origins).
   */
  readonly httpClient?: HttpClient.HttpClient;
  /** True when at least one other verified candidate URL exists for pre-dispatch fallback. */
  readonly hasAlternateUrls?: boolean;
}

export interface ResolvePeerLinkOptions {
  /** Candidate origins already known to have failed before request dispatch. */
  readonly excludeUrls?: ReadonlySet<string>;
}

/** What a link's session is called in the peer's Connections, before this environment's label. */
export const LINK_CLIENT_NAME_PREFIX = "T3 Code · ";

export const LINKED_ENVIRONMENTS_OFF =
  "Linked environments is off on this machine. Turn it on in Settings → Labs.";

/**
 * Links from this environment to others. Linking signs this environment in to
 * the peer's `/mcp` as an outside agent with a pairing code from the peer, the
 * same MCP OAuth flow an outside agent uses, without a browser. The peer's
 * session token is kept in the server secret store; the table keeps the rest.
 */
export class PeerLinks extends Context.Service<
  PeerLinks,
  {
    /** Whether the Linked environments beta (Settings → Labs) is on here. */
    readonly enabled: Effect.Effect<boolean>;
    readonly link: (input: PeerLinkCreateInput) => Effect.Effect<PeerLink, PeerLinkError>;
    /**
     * Links like `link`, except that a machine whose link has not expired is
     * left as it is, with its pairing code unused.
     */
    readonly linkUnlessLinked: (
      input: PeerLinkCreateInput,
    ) => Effect.Effect<{ readonly link: PeerLink; readonly alreadyLinked: boolean }, PeerLinkError>;
    readonly list: Effect.Effect<ReadonlyArray<PeerLinkSummary>, PeerLinkError>;
    /** The unexpired links' names, from what is stored, without asking any peer. */
    readonly names: Effect.Effect<ReadonlyArray<PeerLinkName>, PeerLinkError>;
    /** The stored link, without asking the peer whether it answers. */
    readonly get: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<Option.Option<PeerLink>, PeerLinkError>;
    /** Forgets the link here, then asks the peer to end the link's session. */
    readonly unlink: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<{ readonly removed: boolean; readonly endedThere: boolean }, PeerLinkError>;
    /** An address that answers as the linked peer, with its token, ready to call. */
    readonly resolve: (
      environmentId: EnvironmentId,
      options?: ResolvePeerLinkOptions,
    ) => Effect.Effect<ResolvedPeerLink, PeerLinkError>;
    /** Records the outcome of a call, so listing shows whether the peer answered last time. */
    readonly recordOutcome: (
      environmentId: EnvironmentId,
      outcome: { readonly error: string | null },
    ) => Effect.Effect<void>;
    /** Records a later end the peer gives the link's session: using a link renews it there. */
    readonly recordExpiry: (
      environmentId: EnvironmentId,
      expiresAt: DateTime.Utc,
    ) => Effect.Effect<void>;
    /**
     * Persists or clears the authenticated peer's Tailscale IPv4 route + stable node ID
     * learned over a trusted peer-link response.
     */
    readonly recordTailnetRoute?: (
      environmentId: EnvironmentId,
      route: PeerLinkTailnetRoute | null,
    ) => Effect.Effect<void>;
  }
>()("t3/peer/PeerLinks") {}

interface PeerLinkRow {
  readonly environment_id: string;
  readonly secret_name: string;
  readonly label: string;
  readonly urls_json: string;
  readonly access: string;
  readonly linked_at: string;
  readonly expires_at: string;
  readonly last_reached_at: string | null;
  readonly last_error: string | null;
  readonly fenced: number;
}

interface PeerLinkTailnetRow {
  readonly environment_id: string;
  readonly tailnet_node_id: string;
  readonly tailnet_url: string;
}

const decodeUrls = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const encodeUrls = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeAccess = Schema.decodeUnknownEffect(AuthMcpClientAccess);

/** Fails with a fixed storage error that keeps its cause; the log gets the details. */
const failStorage = (cause: unknown) =>
  Effect.logWarning("Peer link storage failed", cause).pipe(
    Effect.andThen(
      Effect.fail(
        new PeerLinkError({
          reason: "storage",
          message:
            "Linked environments could not be read or saved here. The server log has details.",
          cause,
        }),
      ),
    ),
  );

/** Whether credentials sent to `url` cross the network unencrypted without tailnet verification. */
const sendsInClear = (url: string | URL) => {
  const { protocol, hostname } = new URL(url);
  return protocol === "http:" && !isLocalLoopbackHost(hostname) && !isTailnetHost(hostname);
};

/**
 * The base URL a peer is reached at, normalised to its origin. Plain http off this machine
 * and the tailnet is accepted only for RFC 1918 LAN addresses or 100.64/10 Tailscale IPv4
 * origins (which are stored as candidates and verified fail-closed against the local tailnet
 * before any probe or credential is ever sent).
 */
const peerOrigin = (url: string) => {
  const parsed = URL.parse(url);
  if (parsed === null || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) {
    return Effect.fail(
      new PeerLinkError({
        reason: "unreachable",
        // Never the address as given: it may hold a username, password or query.
        message: "That address is not an http or https address.",
      }),
    );
  }
  if (
    sendsInClear(parsed) &&
    !isRfc1918LanAddress(parsed.hostname) &&
    parseTailnetIpv4Origin(parsed.href) === null
  ) {
    return Effect.fail(
      new PeerLinkError({
        reason: "unreachable",
        message: `${parsed.origin} is plain http to an address outside the private LAN ranges (10.x, 172.16-31.x, 192.168.x), so the link's credentials could travel unencrypted across networks you don't control. Use its https address, its Tailscale name (.ts.net), or its address on your LAN.`,
      }),
    );
  }
  return Effect.succeed(parsed.origin);
};

/**
 * The origins a link made over `primary` keeps. A link made over https, loopback, or tailnet
 * never downgrades to unencrypted LAN http, while 100.64/10 Tailscale IPv4 origins stay
 * eligible for fail-closed verified WireGuard routing.
 */
const keptOrigins = (primary: string, origins: ReadonlyArray<string>) =>
  sendsInClear(primary) && !isTailnetIpv4Origin(primary)
    ? origins
    : origins.filter((origin) => !sendsInClear(origin) || isTailnetIpv4Origin(origin));

/** The system error under a failed connection, such as ECONNREFUSED or ENOTFOUND. */
const connectionCode = (cause: unknown) =>
  [cause, Predicate.hasProperty(cause, "cause") ? cause.cause : undefined]
    .map((error) => (Predicate.hasProperty(error, "code") ? error.code : undefined))
    .find(Predicate.isString);

/** Why `origin` did not answer as T3 Code, short enough for a toast. Never echoes a body. */
const probeFailure = (
  origin: string,
  error: HttpClientError.HttpClientError | Schema.SchemaError | Cause.TimeoutError,
  timeout: Duration.Duration,
) => {
  const unreachable = (message: string) => new PeerLinkError({ reason: "unreachable", message });
  const certificate = certificateErrorCode(error);
  if (certificate !== undefined) {
    return unreachable(`${origin} presented a certificate this machine rejected (${certificate}).`);
  }
  if (Cause.isTimeoutError(error)) {
    return unreachable(`${origin} did not answer within ${Duration.toSeconds(timeout)} seconds.`);
  }
  if (HttpClientError.isHttpClientError(error) && error.reason._tag === "TransportError") {
    const code = connectionCode(error.reason.cause);
    return unreachable(
      code === undefined ? `${origin} did not answer.` : `${origin} did not answer (${code}).`,
    );
  }
  return new PeerLinkError({
    reason: "not_a_t3_environment",
    message: `${origin} answered, but not as a T3 Code environment this version understands.`,
  });
};

/** Whether a host is this machine's own loopback. Tests serve their peers there, so they narrow it. */
export const LoopbackHost = Context.Reference<(host: string) => boolean>(
  "t3/peer/PeerLinks/LoopbackHost",
  { defaultValue: () => isLocalLoopbackHost },
);

/** Whether a peer holds a linked agent to its limits and keeps its work within its link. */
const linkLimitsHold = (peer: { readonly capabilities: ExecutionEnvironmentCapabilities }) =>
  peer.capabilities.mcpModeLimitHeader === true && peer.capabilities.linkFence === true;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const httpClient = yield* HttpClient.HttpClient;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const tailscaleHost = yield* Effect.serviceOption(TailscaleHost.TailscaleHost);
  const customTailnetClientFactory = yield* Effect.serviceOption(PeerTailnetHttpClientFactory);
  const tailnetClientFactory = Option.isSome(customTailnetClientFactory)
    ? customTailnetClientFactory.value
    : yield* makeLiveTailnetHttpClientFactory;
  const isOwnLoopback = yield* LoopbackHost;
  const readNetworkInterfaces = yield* PeerNetworkInterfaces;
  const enabled = serverSettings.getSettings.pipe(
    Effect.map((settings) => settings.linkedEnvironmentsEnabled),
    Effect.orElseSucceed(() => false),
  );

  // Kept outside upstream `effect_sql_migrations` so upstream migration IDs never diverge.
  yield* sql`
    CREATE TABLE IF NOT EXISTS t4_peer_link_tailnet (
      environment_id TEXT PRIMARY KEY,
      tailnet_node_id TEXT NOT NULL,
      tailnet_url TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `.pipe(Effect.ignoreCause({ log: true }));

  const routeSyncCooldownByEnv = new Map<string, number>();

  /** A fresh name for one link's token; the row records it. */
  const newSecretName = random.randomBytes(16).pipe(
    Effect.map((bytes) => `peer-link-${Hex.encode(bytes)}`),
    Effect.orDie,
  );

  // Only the origin `peerOrigin` checked may receive a pairing code or token:
  // a redirect could forward them anywhere, including plain http.
  const peerHttpClient = noRedirectHttpClient(httpClient);

  const clientFor = (origin: string, client: HttpClient.HttpClient = peerHttpClient) =>
    HttpApiClient.make(PeerHttpApi, { baseUrl: origin }).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
    );

  const readTailscaleSnapshot = (allowStatusRead = false): Effect.Effect<TailscaleStatus | null> =>
    Option.isNone(tailscaleHost)
      ? Effect.succeed(null)
      : Effect.gen(function* () {
          const snapshot = yield* tailscaleHost.value.snapshot;
          if (snapshot !== null || !allowStatusRead) return snapshot;
          if (!(yield* tailscaleHost.value.inUse)) return null;
          return yield* tailscaleHost.value.status.pipe(Effect.orElseSucceed(() => null));
        });

  const readRelayUrls: Effect.Effect<ReadonlyArray<string>> = Effect.gen(function* () {
    const urls = new Set<string>();
    const configured = yield* relayUrlConfig.pipe(Effect.option);
    if (Option.isSome(configured)) urls.add(configured.value);
    const stored = yield* secrets.get(RELAY_URL_SECRET).pipe(Effect.orElseSucceed(Option.none));
    if (Option.isSome(stored)) {
      const value = new TextDecoder().decode(stored.value).trim();
      if (value !== "") urls.add(value);
    }
    return [...urls];
  });

  const readTailnetBinding = (environmentId: EnvironmentId) =>
    sql<PeerLinkTailnetRow>`
      SELECT environment_id, tailnet_node_id, tailnet_url
      FROM t4_peer_link_tailnet
      WHERE environment_id = ${environmentId}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => Option.fromNullishOr(rows[0])),
      Effect.orElseSucceed(Option.none),
    );

  const readAllTailnetBindings = sql<PeerLinkTailnetRow>`
    SELECT environment_id, tailnet_node_id, tailnet_url
    FROM t4_peer_link_tailnet
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => new Map(rows.map((row) => [row.environment_id, row] as const))),
    Effect.orElseSucceed(() => new Map<string, PeerLinkTailnetRow>()),
  );

  const saveTailnetBinding = (environmentId: EnvironmentId, route: PeerLinkTailnetRoute | null) =>
    route === null
      ? sql`
          DELETE FROM t4_peer_link_tailnet WHERE environment_id = ${environmentId}
        `.pipe(Effect.asVoid, Effect.ignoreCause({ log: true }))
      : Effect.gen(function* () {
          const parsed = parseTailnetIpv4Origin(route.url);
          const nodeId = route.nodeId.trim();
          if (parsed === null || nodeId === "") return;
          const now = yield* DateTime.now;
          yield* sql`
            INSERT INTO t4_peer_link_tailnet (
              environment_id, tailnet_node_id, tailnet_url, updated_at
            ) VALUES (
              ${environmentId}, ${nodeId}, ${parsed.origin}, ${DateTime.formatIso(now)}
            )
            ON CONFLICT (environment_id) DO UPDATE SET
              tailnet_node_id = excluded.tailnet_node_id,
              tailnet_url = excluded.tailnet_url,
              updated_at = excluded.updated_at
          `;
        }).pipe(Effect.asVoid, Effect.ignoreCause({ log: true }));

  interface VerifiedCandidate {
    readonly url: string;
    readonly httpClient: HttpClient.HttpClient;
    readonly boundTailnetClient: HttpClient.HttpClient | undefined;
  }

  /**
   * Filters a link's candidate origins for outbound probes or credentialed calls.
   * Plain `http://100.x:<port>` origins are admitted only when fail-closed verification
   * confirms a running Tailscale peer matching the link's bound `stableNodeId` and an
   * active local Tailscale IPv4 to bind the socket's source address to.
   */
  const eligibleCandidatesFor = Effect.fn("PeerLinks.eligibleCandidatesFor")(function* (input: {
    readonly urls: ReadonlyArray<string>;
    readonly binding: PeerLinkTailnetRow | undefined;
    readonly status: TailscaleStatus | null;
    readonly excludeUrls?: ReadonlySet<string>;
  }): Effect.fn.Return<ReadonlyArray<VerifiedCandidate>> {
    const interfaces = readNetworkInterfaces();
    const rawUrls = [
      ...(input.binding === undefined ? [] : [input.binding.tailnet_url]),
      ...input.urls,
    ];
    const seen = new Set<string>();
    const candidates: Array<VerifiedCandidate> = [];
    for (const url of rawUrls) {
      if (seen.has(url) || input.excludeUrls?.has(url) === true) continue;
      seen.add(url);
      if (isTailnetIpv4Origin(url)) {
        const verified = verifyOutboundTailnetRoute({
          url,
          expectedNodeId: input.binding?.tailnet_node_id ?? null,
          status: input.status,
          interfaces,
        });
        if (verified === null) continue;
        const boundClient = yield* tailnetClientFactory
          .clientForLocalAddress(verified.localIpv4)
          .pipe(Effect.option);
        if (Option.isNone(boundClient)) continue;
        candidates.push({
          url: verified.origin,
          httpClient: boundClient.value,
          boundTailnetClient: boundClient.value,
        });
      } else {
        candidates.push({ url, httpClient: peerHttpClient, boundTailnetClient: undefined });
      }
    }
    return candidates;
  });

  const syncTailnetRouteOverLink = Effect.fn("PeerLinks.syncTailnetRouteOverLink")(function* (
    environmentId: EnvironmentId,
    origin: string,
    token: string,
    client: HttpClient.HttpClient = peerHttpClient,
  ): Effect.fn.Return<Option.Option<PeerLinkTailnetRoute | null>> {
    const fetched = yield* clientFor(origin, client).pipe(
      Effect.flatMap((api) =>
        api.peerLink.routes({ headers: { authorization: `Bearer ${token}` } }),
      ),
      Effect.timeout(TAILNET_ROUTE_SYNC_TIMEOUT),
      Effect.option,
    );
    if (Option.isNone(fetched)) return Option.none();
    const route = fetched.value.tailnet;
    yield* saveTailnetBinding(environmentId, route);
    return Option.some(route);
  });

  /** The environment answering at `origin`, or why nothing there answers as T3 Code. */
  const probe = (origin: string, client: HttpClient.HttpClient = peerHttpClient) => {
    const timeout = probeTimeout(origin);
    return clientFor(origin, client).pipe(
      Effect.flatMap((api) => api.metadata.descriptor()),
      // A brief network drop must not list a live peer as down; the timeout still bounds both tries.
      Effect.retry({
        times: 1,
        schedule: Schedule.spaced("1 second"),
        while: (error) => certificateErrorCode(error) === undefined,
      }),
      Effect.timeout(timeout),
      // No cause: a decode error can carry the response body to the client.
      Effect.mapError((error) => probeFailure(origin, error, timeout)),
    );
  };

  /** Whether `url` answers as `environmentId`, counting any failure as no. */
  const answersAs = Effect.fn("PeerLinks.answersAs")(function* (
    url: string,
    environmentId: EnvironmentId,
    client: HttpClient.HttpClient = peerHttpClient,
  ) {
    const found = yield* probe(url, client).pipe(Effect.option);
    return Option.filter(found, (peer) => peer.environmentId === environmentId);
  });

  const toLink = Effect.fn("PeerLinks.toLink")(function* (row: PeerLinkRow) {
    return {
      environmentId: EnvironmentId.make(row.environment_id),
      label: row.label,
      urls: yield* decodeUrls(row.urls_json),
      access: yield* decodeAccess(row.access),
      linkedAt: DateTime.makeUnsafe(row.linked_at),
      // Its token predates link fencing, so the peer would not fence its work:
      // like an expired link, only a new pairing code brings it back.
      expiresAt: DateTime.makeUnsafe(row.fenced === 1 ? row.expires_at : row.linked_at),
      lastReachedAt: row.last_reached_at === null ? null : DateTime.makeUnsafe(row.last_reached_at),
      lastError: row.last_error,
    } satisfies PeerLink;
  }, Effect.catch(failStorage));

  const readRows = sql<PeerLinkRow>`
    SELECT * FROM peer_environment_links ORDER BY label, environment_id
  `.pipe(NodeSqliteClient.readOnly, Effect.catch(failStorage));

  const readRow = (environmentId: EnvironmentId) =>
    sql<PeerLinkRow>`
      SELECT * FROM peer_environment_links WHERE environment_id = ${environmentId}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.catch(failStorage),
      Effect.map((rows) => Option.fromNullishOr(rows[0])),
    );

  /** Signs in to the peer's `/mcp` with a pairing code: register, decide, exchange. */
  const signIn = Effect.fn("PeerLinks.signIn")(
    function* (
      origin: string,
      input: PeerLinkCreateInput,
      clientName: string,
      client: HttpClient.HttpClient = peerHttpClient,
    ) {
      const api = yield* clientFor(origin, client);
      // Only the peer's own refusals are rejections. A dropped connection or
      // an answer this version cannot read is classified below.
      const registered = yield* api.mcpOAuth
        .register({
          payload: {
            client_name: clientName,
            redirect_uris: [LINK_REDIRECT_URI],
            software_id: MCP_PEER_LINK_SOFTWARE_ID,
          },
        })
        .pipe(
          // A plain Schema.Error has no tag to catch by.
          Effect.catchIf(Schema.is(AuthMcpRegistrationError), (error) =>
            Effect.fail(
              new PeerLinkError({
                reason: "pairing_rejected",
                message: `The peer refused to register this environment: ${error.message}`,
              }),
            ),
          ),
        );
      const verifier = Base64Url.encode(yield* random.randomBytes(32));
      const challenge = Base64Url.encode(
        yield* digest.digest(Digest.sha256, new TextEncoder().encode(verifier)).pipe(Effect.orDie),
      );
      const state = Base64Url.encode(yield* random.randomBytes(16));
      const resource = `${origin}/mcp`;
      const decided = yield* api.mcpOAuth
        .decision({
          headers: {},
          payload: {
            authorization: {
              response_type: "code",
              client_id: registered.client_id,
              redirect_uri: LINK_REDIRECT_URI,
              code_challenge: challenge,
              code_challenge_method: "S256",
              state: Redacted.make(state),
              resource,
            },
            decision: { _tag: "pairing-code", access: input.access, code: input.pairingCode },
          },
        })
        .pipe(
          Effect.catchTags({
            AuthMcpApprovalError: (error) =>
              Effect.fail(
                new PeerLinkError({ reason: "pairing_rejected", message: error.message }),
              ),
          }),
        );
      const redirect = URL.parse(decided.redirectTo);
      if (redirect === null) {
        return yield* new PeerLinkError({
          reason: "incompatible",
          message: `${origin} answered the sign-in with an address this version cannot read. Update both environments.`,
        });
      }
      const code = redirect.searchParams.get("code");
      if (code === null || redirect.searchParams.get("state") !== state) {
        return yield* new PeerLinkError({
          reason: "pairing_rejected",
          message:
            redirect.searchParams.get("error_description") ??
            "The peer did not approve the link. Check the pairing code and try again.",
        });
      }
      return yield* api.mcpOAuth
        .token({
          payload: {
            grant_type: "authorization_code",
            code: Redacted.make(code),
            redirect_uri: LINK_REDIRECT_URI,
            client_id: registered.client_id,
            code_verifier: Redacted.make(verifier),
            resource,
          },
        })
        .pipe(
          Effect.catchIf(Schema.is(AuthMcpTokenError), (error) =>
            Effect.fail(
              new PeerLinkError({
                reason: "pairing_rejected",
                message: `The peer refused the sign-in: ${error.message}`,
              }),
            ),
          ),
        );
    },
    (effect, origin) =>
      effect.pipe(
        // Endpoint errors are mapped above; what is left is the transport or an
        // answer this version cannot decode.
        Effect.catchTags({
          SchemaError: (cause) =>
            Effect.fail(
              new PeerLinkError({
                reason: "incompatible",
                message: `${origin} answered in a shape this version does not understand. Update both environments.`,
                cause,
              }),
            ),
          HttpClientError: (cause) =>
            Effect.fail(
              new PeerLinkError({
                reason: "unreachable",
                message: `${origin} stopped answering while linking.`,
                cause,
              }),
            ),
        }),
      ),
  );

  /**
   * Resolves the HTTP client and optional Tailscale node ID for probing or signing in to `origin`
   * during `link()`. Any `http://100.x:<port>` origin MUST match an owned peer on this machine's
   * running tailnet and bind its socket to the local Tailscale IPv4; unverified 100.64/10 origins
   * fail closed with a plain-http error.
   */
  const resolveLinkTarget = Effect.fn("PeerLinks.resolveLinkTarget")(function* (
    origin: string,
    status: TailscaleStatus | null,
  ) {
    if (!isTailnetIpv4Origin(origin)) {
      return {
        httpClient: peerHttpClient,
        tailnetRoute: null as PeerLinkTailnetRoute | null,
      };
    }
    const verified = verifyOutboundTailnetRoute({
      url: origin,
      allowUnboundPeer: true,
      status,
      interfaces: readNetworkInterfaces(),
    });
    if (verified === null) {
      return yield* new PeerLinkError({
        reason: "unreachable",
        message: `${origin} is plain http to a 100.64/10 address that is not a verified peer on this machine's running tailnet, so credentials will not be sent there. Use its https address, connect Tailscale, or use its address on your LAN.`,
      });
    }
    const boundClient = yield* tailnetClientFactory.clientForLocalAddress(verified.localIpv4);
    return {
      httpClient: boundClient,
      tailnetRoute: {
        nodeId: verified.peer.stableNodeId,
        url: verified.origin,
      } satisfies PeerLinkTailnetRoute,
    };
  });

  /**
   * The addresses that answer as `environmentId`, in the order given, with
   * the one to link through and what it answered. Addresses this environment
   * would not send credentials to are skipped; when none answers as it, the
   * failure says why for each.
   */
  const answeringAs = Effect.fn("PeerLinks.answeringAs")(function* (
    urls: ReadonlyArray<string>,
    environmentId: EnvironmentId,
    name: string,
  ) {
    const status = urls.some(isTailnetIpv4Origin) ? yield* readTailscaleSnapshot(true) : null;
    const checked = yield* Effect.forEach(
      urls,
      (url) =>
        Effect.gen(function* () {
          const origin = yield* peerOrigin(url);
          // Loopback is this machine, where anything may answer as the one picked.
          if (isOwnLoopback(new URL(origin).hostname)) {
            return yield* new PeerLinkError({
              reason: "unreachable",
              message: `${origin} is this machine, not ${name}.`,
            });
          }
          const target = yield* resolveLinkTarget(origin, status);
          const descriptor = yield* probe(origin, target.httpClient);
          if (descriptor.environmentId !== environmentId) {
            return yield* new PeerLinkError({
              reason: "unreachable",
              message: `${origin} answered as another environment, ${descriptor.label}.`,
              answeredAs: descriptor.label,
            });
          }
          return {
            origin,
            descriptor,
            httpClient: target.httpClient,
            tailnetRoute: target.tailnetRoute,
          };
        }).pipe(Effect.result),
      { concurrency: "unbounded" },
    );
    const matching = checked.flatMap((result) =>
      Result.isSuccess(result) ? [result.success] : [],
    );
    // Prefer an encrypted/https origin for initial pairing, then verified Tailscale IPv4, then LAN.
    const first =
      matching.find((found) => !sendsInClear(found.origin)) ??
      matching.find((found) => isTailnetIpv4Origin(found.origin)) ??
      matching[0];
    if (first === undefined) {
      const failures = checked.flatMap((result) =>
        Result.isFailure(result) ? [result.failure] : [],
      );
      const answeredAs = failures.find((failure) => failure.answeredAs !== undefined)?.answeredAs;
      return yield* new PeerLinkError({
        reason: "unreachable",
        message: `This environment could not reach ${name}: ${failures.map((failure) => failure.message).join(" ")}`,
        ...(answeredAs === undefined ? {} : { answeredAs }),
      });
    }
    const verifiedTailnetRoute =
      matching.find((found) => found.tailnetRoute !== null)?.tailnetRoute ?? null;
    // Each address is kept once, even when two spellings share an origin.
    const origins = keptOrigins(first.origin, [...new Set(matching.map((found) => found.origin))]);
    return {
      primary: first.origin,
      primaryClient: first.httpClient,
      peer: first.descriptor,
      origins,
      tailnetRoute: verifiedTailnetRoute,
    };
  });

  /** The peer at `url`, with every address checked for credentials first. */
  const answeringAt = Effect.fn("PeerLinks.answeringAt")(function* (urls: ReadonlyArray<string>) {
    const origins = yield* Effect.forEach(urls, peerOrigin);
    const primary = origins[0]!;
    const status = isTailnetIpv4Origin(primary) ? yield* readTailscaleSnapshot(true) : null;
    const primaryTarget = yield* resolveLinkTarget(primary, status);
    const peer = yield* probe(primary, primaryTarget.httpClient);
    if (sendsInClear(primary) && !isTailnetIpv4Origin(primary) && origins.length > 1) {
      return yield* answeringAs(origins, peer.environmentId, peer.label);
    }
    return {
      primary,
      primaryClient: primaryTarget.httpClient,
      peer,
      origins: keptOrigins(primary, [...new Set(origins)]),
      tailnetRoute: primaryTarget.tailnetRoute,
    };
  });

  const linkWith = Effect.fn("PeerLinks.link")(function* (
    input: PeerLinkCreateInput,
    keepLinked: boolean,
  ) {
    if (!(yield* enabled)) {
      return yield* new PeerLinkError({ reason: "disabled", message: LINKED_ENVIRONMENTS_OFF });
    }
    const urls = [input.url, ...(input.alternateUrls ?? [])];
    // The user picked a machine: link through the addresses that answer as
    // it, so one that now answers as another never receives the pairing code.
    const { primary, primaryClient, peer, origins, tailnetRoute } =
      input.expectedEnvironmentId === undefined
        ? yield* answeringAt(urls)
        : yield* answeringAs(
            urls,
            input.expectedEnvironmentId,
            input.expectedLabel ?? input.expectedEnvironmentId,
          );
    const row = yield* readRow(peer.environmentId);
    const stored = Option.isSome(row) ? yield* toLink(row.value) : undefined;
    const current =
      stored !== undefined && DateTime.isGreaterThan(stored.expiresAt, yield* DateTime.now)
        ? stored
        : undefined;
    if (keepLinked && current !== undefined) return { link: current, alreadyLinked: true };
    // Anything can answer as a linked machine, so an address alone renews its
    // link only where the link already reaches it, and never moves it.
    if (
      input.expectedEnvironmentId === undefined &&
      current !== undefined &&
      !current.urls.includes(primary)
    ) {
      return yield* new PeerLinkError({
        reason: "pairing_rejected",
        message: `${primary} answers as ${current.label}, which is already linked at another address. If ${current.label} moved, forget that link first.`,
      });
    }
    const self = yield* environment.getDescriptor;
    if (peer.environmentId === self.environmentId) {
      return yield* new PeerLinkError({
        reason: "self",
        message: "That address is this environment.",
      });
    }
    if (!linkLimitsHold(peer)) {
      return yield* new PeerLinkError({
        reason: "incompatible",
        message: `${peer.label} runs a T3 Code version that cannot keep a linked agent's limits. Update it, then link again.`,
      });
    }
    const issued = yield* signIn(
      primary,
      input,
      `${LINK_CLIENT_NAME_PREFIX}${self.label}`,
      primaryClient,
    );
    const now = yield* DateTime.now;
    const linked: PeerLink = {
      environmentId: peer.environmentId,
      label: peer.label,
      urls: origins,
      access: input.access,
      linkedAt: now,
      expiresAt: DateTime.add(now, { seconds: issued.expires_in }),
      lastReachedAt: now,
      lastError: null,
    };
    // The token goes under a name of its own before the row points at it,
    // so the row and its token are replaced together.
    const secretName = yield* newSecretName;
    yield* secrets
      .set(secretName, new TextEncoder().encode(issued.access_token))
      .pipe(Effect.catch(failStorage));
    // A token no row names could never be removed.
    const previous = yield* Effect.gen(function* () {
      const urlsJson = yield* encodeUrls(origins).pipe(Effect.catch(failStorage));
      const previous = yield* readRow(peer.environmentId);
      yield* sql`
        INSERT INTO peer_environment_links (
          environment_id, secret_name, label, urls_json, access, linked_at, expires_at,
          last_reached_at, last_error, fenced
        ) VALUES (
          ${linked.environmentId}, ${secretName}, ${linked.label}, ${urlsJson}, ${linked.access},
          ${DateTime.formatIso(linked.linkedAt)}, ${DateTime.formatIso(linked.expiresAt)},
          ${DateTime.formatIso(now)}, NULL, 1
        )
        ON CONFLICT (environment_id) DO UPDATE SET
          secret_name = excluded.secret_name,
          fenced = excluded.fenced,
          label = excluded.label,
          urls_json = excluded.urls_json,
          access = excluded.access,
          linked_at = excluded.linked_at,
          expires_at = excluded.expires_at,
          last_reached_at = excluded.last_reached_at,
          last_error = NULL
      `.pipe(Effect.catch(failStorage));
      return previous;
    }).pipe(Effect.onError(() => secrets.remove(secretName).pipe(Effect.ignore)));
    // Linking again replaces the old token. A racing link may leave its own
    // behind; it is unused either way.
    if (Option.isSome(previous) && previous.value.secret_name !== secretName) {
      yield* secrets.remove(previous.value.secret_name).pipe(Effect.ignore);
    }
    if (tailnetRoute !== null) {
      yield* saveTailnetBinding(peer.environmentId, tailnetRoute);
    } else {
      const localTailscale = yield* readTailscaleSnapshot(false);
      if (localTailscale?.backendState === "Running") {
        // Learn any authenticated Tailscale route right away over the trusted primary link.
        yield* syncTailnetRouteOverLink(
          peer.environmentId,
          primary,
          issued.access_token,
          primaryClient,
        );
      }
    }
    return { link: linked, alreadyLinked: false };
  });

  const link: PeerLinks["Service"]["link"] = (input) =>
    linkWith(input, false).pipe(Effect.map((result) => result.link));
  const linkUnlessLinked: PeerLinks["Service"]["linkUnlessLinked"] = (input) =>
    linkWith(input, true);

  /** A peer's label follows its machine name, so the link takes the one its own address answers with. */
  const withLabel = (link: PeerLink, label: string) =>
    label === link.label
      ? Effect.succeed(link)
      : sql`
          UPDATE peer_environment_links SET label = ${label}
          WHERE environment_id = ${link.environmentId}
        `.pipe(Effect.ignoreCause({ log: true }), Effect.as({ ...link, label }));

  const statusOf = Effect.fn("PeerLinks.statusOf")(function* (
    row: PeerLinkRow,
    link: PeerLink,
    now: DateTime.Utc,
    context: {
      readonly binding: PeerLinkTailnetRow | undefined;
      readonly tailscaleStatus: TailscaleStatus | null;
      readonly relayUrls: ReadonlyArray<string>;
    },
  ): Effect.fn.Return<PeerLinkSummary> {
    if (DateTime.isLessThanOrEqualTo(link.expiresAt, now)) {
      return {
        ...link,
        status: "expired",
        latencyMs: null,
        activeUrl: null,
        activeTransport: null,
      };
    }
    const candidates = yield* eligibleCandidatesFor({
      urls: link.urls,
      binding: context.binding,
      status: context.tailscaleStatus,
    });
    // A race over no addresses never settles.
    if (candidates.length === 0) {
      return {
        ...link,
        status: "unreachable",
        latencyMs: null,
        activeUrl: null,
        activeTransport: null,
      };
    }
    const answered = yield* Effect.raceAll(
      candidates.map(({ url, httpClient: candidateClient }) =>
        Effect.gen(function* () {
          const startedAt = performance.now();
          const peer = yield* answersAs(url, link.environmentId, candidateClient).pipe(
            Effect.flatMap(Effect.fromOption),
          );
          return {
            url,
            httpClient: candidateClient,
            peer,
            latencyMs: Math.max(0, Math.round(performance.now() - startedAt)),
          };
        }),
      ),
    ).pipe(Effect.timeoutOption(LIST_PROBE_TIMEOUT), Effect.orElseSucceed(Option.none));
    if (Option.isNone(answered)) {
      return {
        ...link,
        status: "unreachable",
        latencyMs: null,
        activeUrl: null,
        activeTransport: null,
      };
    }
    let winner = answered.value;
    // Existing links paired before Tailscale direct was enabled learn the peer's bound
    // Tailscale route over their already-trusted HTTPS link without manual re-pairing.
    if (!isTailnetIpv4Origin(winner.url) && context.tailscaleStatus?.backendState === "Running") {
      const nowMs = yield* Clock.currentTimeMillis;
      const lastSyncMs = routeSyncCooldownByEnv.get(link.environmentId);
      if (lastSyncMs === undefined || nowMs - lastSyncMs >= TAILNET_ROUTE_SYNC_COOLDOWN_MS) {
        routeSyncCooldownByEnv.set(link.environmentId, nowMs);
        const tokenBytes = yield* secrets
          .get(row.secret_name)
          .pipe(Effect.orElseSucceed(Option.none));
        if (Option.isSome(tokenBytes)) {
          const synced = yield* syncTailnetRouteOverLink(
            link.environmentId,
            winner.url,
            new TextDecoder().decode(tokenBytes.value),
            winner.httpClient,
          );
          if (Option.isSome(synced) && synced.value !== null) {
            const verified = verifyOutboundTailnetRoute({
              url: synced.value.url,
              expectedNodeId: synced.value.nodeId,
              status: context.tailscaleStatus,
              interfaces: readNetworkInterfaces(),
            });
            if (verified !== null) {
              const directClient = yield* tailnetClientFactory
                .clientForLocalAddress(verified.localIpv4)
                .pipe(Effect.option);
              if (Option.isSome(directClient)) {
                const directProbe = yield* Effect.gen(function* () {
                  const startedAt = performance.now();
                  const peer = yield* answersAs(
                    verified.origin,
                    link.environmentId,
                    directClient.value,
                  ).pipe(Effect.flatMap(Effect.fromOption));
                  return {
                    url: verified.origin,
                    httpClient: directClient.value,
                    peer,
                    latencyMs: Math.max(0, Math.round(performance.now() - startedAt)),
                  };
                }).pipe(
                  Effect.timeoutOption(TAILNET_REPROBE_TIMEOUT),
                  Effect.orElseSucceed(Option.none),
                );
                if (Option.isSome(directProbe)) {
                  winner = directProbe.value;
                }
              }
            }
          }
        }
      }
    }
    const activeTransport = classifyPeerLinkTransport({
      url: winner.url,
      tailscaleStatus: context.tailscaleStatus,
      relayUrls: context.relayUrls,
    });
    return {
      ...(yield* withLabel(link, winner.peer.label)),
      status: "reachable",
      latencyMs: winner.latencyMs,
      activeUrl: winner.url,
      activeTransport,
    };
  });

  const list: PeerLinks["Service"]["list"] = Effect.gen(function* () {
    const rows = yield* readRows;
    const links = yield* Effect.forEach(rows, toLink);
    const [now, bindings, tailscaleStatus, relayUrls] = yield* Effect.all([
      DateTime.now,
      readAllTailnetBindings,
      readTailscaleSnapshot(false),
      readRelayUrls,
    ]);
    return yield* Effect.forEach(
      rows.map((row, index) => ({ row, link: links[index]! })),
      ({ row, link }) =>
        statusOf(row, link, now, {
          binding: bindings.get(row.environment_id),
          tailscaleStatus,
          relayUrls,
        }),
      { concurrency: "unbounded" },
    );
  });

  const names: PeerLinks["Service"]["names"] = Effect.gen(function* () {
    const links = yield* Effect.forEach(yield* readRows, toLink);
    const now = yield* DateTime.now;
    return links.flatMap((link) =>
      DateTime.isGreaterThan(link.expiresAt, now)
        ? [{ environmentId: link.environmentId, label: link.label }]
        : [],
    );
  });

  const get: PeerLinks["Service"]["get"] = (environmentId) =>
    readRow(environmentId).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeedNone,
          onSome: (row) => Effect.asSome(toLink(row)),
        }),
      ),
    );

  /** Best effort: a peer that is gone or too old to revoke lets its session expire instead. */
  const revokeAtPeer = Effect.fn("PeerLinks.revokeAtPeer")(
    function* (
      environmentId: EnvironmentId,
      urlsJson: string,
      token: string,
      binding: PeerLinkTailnetRow | undefined,
    ) {
      const urls = yield* decodeUrls(urlsJson);
      const tailscaleStatus = yield* readTailscaleSnapshot(false);
      const candidates = yield* eligibleCandidatesFor({
        urls,
        binding,
        status: tailscaleStatus,
      });
      // A race over no addresses never settles.
      if (candidates.length === 0) return false;
      yield* Effect.raceAll(
        candidates.map(({ url, httpClient: candidateClient }) =>
          // An address can change hands after linking; only the linked peer may see the token.
          answersAs(url, environmentId, candidateClient).pipe(
            Effect.flatMap(Effect.fromOption),
            Effect.andThen(clientFor(url, candidateClient)),
            Effect.flatMap((client) =>
              client.mcpOAuth
                .revoke({ payload: { token: Redacted.make(token) } })
                .pipe(Effect.timeout(probeTimeout(url))),
            ),
          ),
        ),
      );
      return true;
    },
    Effect.catchCause((cause) =>
      Effect.logDebug("The unlinked peer did not revoke the link's session", { cause }).pipe(
        Effect.as(false),
      ),
    ),
  );

  const unlink: PeerLinks["Service"]["unlink"] = Effect.fn("PeerLinks.unlink")(
    function* (environmentId) {
      const binding = Option.getOrUndefined(yield* readTailnetBinding(environmentId));
      const deleted = yield* sql<{ secret_name: string; urls_json: string }>`
        DELETE FROM peer_environment_links WHERE environment_id = ${environmentId}
        RETURNING secret_name, urls_json
      `.pipe(Effect.catch(failStorage));
      yield* saveTailnetBinding(environmentId, null);
      routeSyncCooldownByEnv.delete(environmentId);
      let endedThere = false;
      for (const row of deleted) {
        // Unreadable only skips the revocation; the secret is still removed below.
        const token = yield* secrets
          .get(row.secret_name)
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not read the unlinked peer's token", { cause }).pipe(
                Effect.as(Option.none()),
              ),
            ),
          );
        yield* secrets.remove(row.secret_name).pipe(Effect.catch(failStorage));
        if (Option.isSome(token)) {
          endedThere = yield* revokeAtPeer(
            environmentId,
            row.urls_json,
            new TextDecoder().decode(token.value),
            binding,
          );
        }
      }
      return { removed: deleted.length > 0, endedThere };
    },
  );

  const resolve: PeerLinks["Service"]["resolve"] = Effect.fn("PeerLinks.resolve")(
    function* (environmentId, options) {
      const notLinked = new PeerLinkError({
        reason: "unknown_link",
        message: `This environment is not linked to ${environmentId}. t3_environment_links lists the linked ones.`,
      });
      const row = yield* readRow(environmentId);
      if (Option.isNone(row)) return yield* notLinked;
      const link = yield* toLink(row.value);
      if (DateTime.isLessThanOrEqualTo(link.expiresAt, yield* DateTime.now)) {
        return yield* new PeerLinkError({
          reason: "expired",
          message: `The link to ${link.label} expired. Link it again with a new pairing code from ${link.label}.`,
        });
      }
      const stored = yield* secrets.get(row.value.secret_name).pipe(Effect.catch(failStorage));
      if (Option.isNone(stored)) {
        // An unlink between the two reads removes the row before its secret.
        if (Option.isNone(yield* readRow(environmentId))) return yield* notLinked;
        return yield* new PeerLinkError({
          reason: "unknown_link",
          message: `The link to ${link.label} lost its credential. Link it again.`,
        });
      }
      const [binding, tailscaleStatus, relayUrls] = yield* Effect.all([
        readTailnetBinding(environmentId),
        readTailscaleSnapshot(false),
        readRelayUrls,
      ]);
      const candidates = yield* eligibleCandidatesFor({
        urls: link.urls,
        binding: Option.getOrUndefined(binding),
        status: tailscaleStatus,
        ...(options?.excludeUrls === undefined ? {} : { excludeUrls: options.excludeUrls }),
      });
      // The token goes only to an address that still answers as this peer with compatible limits,
      // so one that now answers as another machine or an incompatible route never receives it.
      let sawIncompatible = false;
      const answered =
        candidates.length === 0
          ? Option.none()
          : yield* Effect.raceAll(
              candidates.map(({ url, httpClient: candidateClient, boundTailnetClient }) =>
                answersAs(url, environmentId, candidateClient).pipe(
                  Effect.flatMap(Effect.fromOption),
                  Effect.flatMap((peer) => {
                    if (!linkLimitsHold(peer)) {
                      sawIncompatible = true;
                      return Effect.fail("incompatible" as const);
                    }
                    return Effect.succeed({ url, boundTailnetClient, peer });
                  }),
                ),
              ),
            ).pipe(Effect.option);
      if (Option.isNone(answered)) {
        if (sawIncompatible) {
          return yield* new PeerLinkError({
            reason: "incompatible",
            message: `${link.label} runs a T3 Code version that cannot keep a linked agent's limits. Update it, then link again.`,
          });
        }
        return yield* new PeerLinkError({
          reason: "unreachable",
          message: `${link.label} did not answer at ${link.urls.join(", ")}.`,
        });
      }
      const { url, boundTailnetClient, peer } = answered.value;
      return {
        link: yield* withLabel(link, peer.label),
        url,
        token: new TextDecoder().decode(stored.value),
        capabilities: peer.capabilities,
        transport: classifyPeerLinkTransport({ url, tailscaleStatus, relayUrls }),
        ...(boundTailnetClient === undefined ? {} : { httpClient: boundTailnetClient }),
        hasAlternateUrls: candidates.length > 1,
      };
    },
  );

  const recordOutcome: PeerLinks["Service"]["recordOutcome"] = (environmentId, outcome) =>
    DateTime.now.pipe(
      Effect.flatMap((now) =>
        outcome.error === null
          ? sql`
              UPDATE peer_environment_links
              SET last_reached_at = ${DateTime.formatIso(now)}, last_error = NULL
              WHERE environment_id = ${environmentId}
            `
          : sql`
              UPDATE peer_environment_links SET last_error = ${outcome.error}
              WHERE environment_id = ${environmentId}
            `,
      ),
      Effect.asVoid,
      Effect.ignoreCause({ log: true }),
    );

  const recordExpiry: PeerLinks["Service"]["recordExpiry"] = (environmentId, expiresAt) =>
    sql`
      UPDATE peer_environment_links SET expires_at = ${DateTime.formatIso(expiresAt)}
      WHERE environment_id = ${environmentId} AND expires_at < ${DateTime.formatIso(expiresAt)}
    `.pipe(Effect.asVoid, Effect.ignoreCause({ log: true }));

  const recordTailnetRoute: NonNullable<PeerLinks["Service"]["recordTailnetRoute"]> = (
    environmentId,
    route,
  ) => saveTailnetBinding(environmentId, route);

  return PeerLinks.of({
    enabled,
    link,
    linkUnlessLinked,
    list,
    names,
    get,
    unlink,
    resolve,
    recordOutcome,
    recordExpiry,
    recordTailnetRoute,
  });
});

export const layer = Layer.effect(PeerLinks, make);
