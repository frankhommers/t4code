// @effect-diagnostics-next-line nodeBuiltinImport:off - The HTTPS test server needs certificate bytes.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - A proxy that sets the Host it forwards, which fetch cannot.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - A peer with a certificate this machine does not trust.
import * as NodeHttps from "node:https";
import { NodeHttpClient, NodeHttpServer } from "@effect/platform-node";
import * as Undici from "@effect/platform-node/Undici";
import {
  type ExecutionEnvironmentDescriptor,
  OrchestratorMcpFailure,
  ThreadId,
} from "@t3tools/contracts";
import { parseTailscaleStatus } from "@t3tools/tailscale";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { Tool, Toolkit } from "effect/ai";
import {
  FetchHttpClient,
  HttpBody,
  HttpClient,
  HttpClientRequest,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import * as ServerConfig from "../config.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as McpOAuth from "../auth/McpOAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerTailnetTlsServer from "./PeerTailnetTlsServer.ts";
import {
  makeLiveTailnetHttpClientFactory,
  PeerNetworkInterfaces,
  PeerTailnetHttpClientFactory,
} from "./tailnetRoute.ts";
import * as TailscaleHost from "../tailscale/TailscaleHost.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  descriptorOf,
  layerEnvironmentAuth,
  layerLinkingEnvironment,
  servePeer,
  type ServedPeer,
} from "./PeerLinks.testkit.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";

import { layerReaderDatabase, traceSqlRouting } from "../persistence/testkit/SqliteRouting.ts";

/** What B's probe saw: the calling client and the modes it may start work with. */
const Probe = Schema.Struct({ caller: Schema.String, modes: Schema.String });

const ProbeToolkit = Toolkit.make(
  Tool.make("probe", {
    description: "Reports the calling client and the modes it may start work with.",
    success: Probe,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [McpInvocationContext.McpInvocationContext],
  }),
  Tool.make("refuse", {
    description: "Always refuses.",
    success: Probe,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
  }),
);

const probeHandlers = McpToolAccess.toLayer(ProbeToolkit, {
  probe: McpToolAccess.reads(() =>
    McpInvocationContext.McpInvocationContext.pipe(
      Effect.map((scope) => {
        const modes = McpInvocationContext.clientModeCeiling(scope.client);
        return {
          caller: scope.client?.label ?? "none",
          modes: `${modes.runtimeMode}/${modes.interactionMode}`,
        };
      }),
    ),
  ),
  refuse: McpToolAccess.reads(() =>
    Effect.fail(
      new OrchestratorMcpFailure({ code: "thread_not_found", message: "No such thread." }),
    ),
  ),
});

const serveB = (descriptor: ExecutionEnvironmentDescriptor) =>
  servePeer(descriptor, McpHttpServer.toolkitRegistration(ProbeToolkit, probeHandlers));

/** Environment A, which links to B. */
const makeA = (
  descriptor: ExecutionEnvironmentDescriptor,
  secrets?: typeof ServerSecretStore.layer,
  machine?: Layer.Layer<never>,
) =>
  layerLinkingEnvironment(descriptor, secrets, undefined, machine).pipe(
    Layer.build,
    Effect.map((context) => ({
      links: Context.get(context, PeerLinks.PeerLinks),
      peer: Context.get(context, PeerMcpClient.PeerMcpClient),
      sql: Context.get(context, SqlClient.SqlClient),
      settings: Context.get(context, ServerSettings.ServerSettingsService),
    })),
  );

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
const probe = (
  a: Effect.Success<ReturnType<typeof makeA>>,
  limits: PeerMcpClient.PeerCallLimits = { runtimeMode: "full-access", interactionMode: "default" },
  tool = "probe",
) =>
  a.peer.call({
    environmentId: box.environmentId,
    tool,
    arguments: {},
    limits,
    success: Probe,
  });

const linkedSessions = (b: ServedPeer) => b.linkedSessions;

/** Another environment on a socket of its own, answering as `descriptor`. */
const serveApart = (descriptor: ExecutionEnvironmentDescriptor) =>
  Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
    Effect.flatMap((server) => serveB(descriptor).pipe(Effect.provideContext(server))),
  );

/** Connections to `host` reach 127.0.0.1 instead, as a LAN route would reach the peer. */
const layerRouteHostToLoopback = (host: string) => {
  const connect = Undici.buildConnector({});
  return NodeHttpClient.layerUndiciOptions({
    connect: (options, callback) =>
      connect(
        { ...options, hostname: options.hostname === host ? "127.0.0.1" : options.hostname },
        callback,
      ),
  });
};

it.effect("routes peer reads to readers and sees uncommitted link updates", () =>
  Effect.gen(function* () {
    const context = yield* layerLinkingEnvironment(
      laptop,
      ServerSecretStore.layer,
      layerReaderDatabase,
    ).pipe(Layer.build);
    const links = Context.get(context, PeerLinks.PeerLinks);
    const sql = Context.get(context, SqlClient.SqlClient);
    yield* sql`
      INSERT INTO peer_environment_links (
        environment_id, secret_name, label, urls_json, access, linked_at, expires_at, fenced
      ) VALUES (
        ${box.environmentId}, 'test-secret', 'Box', '[]', 'auto',
        '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 1
      )
    `;
    const { queries, trace } = traceSqlRouting();
    yield* links.list.pipe(trace);
    expect(Option.getOrThrow(yield* links.get(box.environmentId).pipe(trace)).label).toBe("Box");
    const reads = queries.filter(({ query }) =>
      query.includes("SELECT * FROM peer_environment_links"),
    );
    expect(reads).toHaveLength(2);
    expect(reads.map((row) => row.connection)).toEqual(["reader", "reader"]);
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`UPDATE peer_environment_links SET label = 'Uncommitted box'`;
        expect(Option.getOrThrow(yield* links.get(box.environmentId)).label).toBe(
          "Uncommitted box",
        );
        expect((yield* links.list)[0]?.label).toBe("Uncommitted box");
      }),
    );
    expect(yield* links.unlink(box.environmentId)).toEqual({ removed: true, endedThere: false });
    expect(yield* links.list).toEqual([]);
  }),
);

it.effect("links with a pairing code, and the peer holds its agents to the limits they carry", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);

      const refused = yield* a.links
        .link({ url: b.url, pairingCode: "not-a-code", access: "auto" })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("pairing_rejected");
      expect(yield* linkedSessions(b)).toEqual([]);

      const pairing = yield* b.auth.issuePairingCredential({
        access: "auto",
        purpose: "peer-link",
      });
      const linked = yield* a.links.link({
        url: b.url,
        pairingCode: pairing.credential,
        access: "auto",
      });
      expect(linked).toMatchObject({
        environmentId: box.environmentId,
        label: "Box",
        urls: [b.url],
        access: "auto",
      });
      // B lists the link under A's name, where it can be revoked.
      expect((yield* linkedSessions(b)).map((session) => session.client.label)).toEqual([
        "T3 Code · Laptop",
      ]);
      expect(
        (yield* a.links.list).map(({ environmentId, status }) => [environmentId, status]),
      ).toEqual([[box.environmentId, "reachable"]]);

      // The caller's limits narrow the link's access; they never widen it.
      expect(
        yield* probe(a, { runtimeMode: "approval-required", interactionMode: "plan" }),
      ).toEqual({ caller: "T3 Code · Laptop", modes: "approval-required/plan" });
      expect(yield* probe(a)).toEqual({ caller: "T3 Code · Laptop", modes: "auto/default" });

      // A refusal keeps the peer's reason.
      const notFound = yield* probe(a, undefined, "refuse").pipe(Effect.flip);
      expect(notFound).toMatchObject({ code: "thread_not_found", message: "No such thread." });

      // Unlinking ends the session on B too, instead of leaving a live credential behind.
      expect(yield* a.links.unlink(box.environmentId)).toEqual({ removed: true, endedThere: true });
      expect(yield* linkedSessions(b)).toEqual([]);

      // An address that now answers as another environment never receives the token.
      const other = yield* serveApart(descriptorOf("environment-other", "Other"));
      const relink = yield* b.auth.issuePairingCredential({ access: "auto", purpose: "peer-link" });
      yield* a.links.link({ url: b.url, pairingCode: relink.credential, access: "auto" });
      yield* a.sql`UPDATE peer_environment_links SET urls_json = ${JSON.stringify([other.url])}`;
      expect(yield* a.links.unlink(box.environmentId)).toEqual({
        removed: true,
        endedThere: false,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "each machine's Linked environments beta gates links, and a link waits while it is off",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveB(box);
        const a = yield* makeA(laptop);
        const pairing = yield* b.auth.issuePairingCredential();
        const link = a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });

        yield* a.settings.updateSettings({ linkedEnvironmentsEnabled: false });
        expect(yield* link.pipe(Effect.flip)).toMatchObject({
          reason: "disabled",
          message: PeerLinks.LINKED_ENVIRONMENTS_OFF,
        });
        expect(yield* Ref.get(b.bearers)).toEqual([]);

        yield* a.settings.updateSettings({ linkedEnvironmentsEnabled: true });
        yield* b.settings.updateSettings({ linkedEnvironmentsEnabled: false });
        const refusedThere = yield* link.pipe(Effect.flip);
        expect(refusedThere.reason).toBe("pairing_rejected");
        expect(refusedThere.message).toContain("Linked environments is off on that machine");
        expect(yield* linkedSessions(b)).toEqual([]);

        yield* b.settings.updateSettings({ linkedEnvironmentsEnabled: true });
        yield* link;
        yield* b.settings.updateSettings({ linkedEnvironmentsEnabled: false });
        // Not final, so a task already running there picks up again once it is back on.
        const waiting = yield* probe(a).pipe(Effect.flip);
        expect(waiting.code).toBe("orchestration_error");
        expect(waiting.message).toContain("has Linked environments turned off");
        yield* b.settings.updateSettings({ linkedEnvironmentsEnabled: true });
        expect(yield* probe(a)).toEqual({ caller: "T3 Code · Laptop", modes: "auto/default" });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a link whose row cannot be stored keeps none of its token", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const held = yield* Ref.make<ReadonlySet<string>>(new Set());
      const noted = Layer.effect(
        ServerSecretStore.ServerSecretStore,
        Effect.map(ServerSecretStore.make, (store) =>
          ServerSecretStore.ServerSecretStore.of({
            ...store,
            set: (name, value) =>
              store
                .set(name, value)
                .pipe(Effect.andThen(Ref.update(held, (names) => new Set([...names, name])))),
            remove: (name) =>
              store
                .remove(name)
                .pipe(
                  Effect.andThen(
                    Ref.update(held, (names) => new Set([...names].filter((at) => at !== name))),
                  ),
                ),
          }),
        ),
      );
      const a = yield* makeA(laptop, noted);
      yield* a.sql`
        CREATE TRIGGER refuse_link BEFORE INSERT ON peer_environment_links
        BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END
      `;
      const pairing = yield* b.auth.issuePairingCredential();
      const failed = yield* a.links
        .link({ url: b.url, pairingCode: pairing.credential, access: "auto" })
        .pipe(Effect.flip);
      expect(failed.reason).toBe("storage");
      expect(yield* Ref.get(held)).toEqual(new Set());
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("two links racing to one peer leave the stored access matching the token", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      const [first, second] = yield* Effect.all(
        [b.auth.issuePairingCredential(), b.auth.issuePairingCredential()],
        { concurrency: 2 },
      );
      yield* Effect.all(
        [
          a.links.link({ url: b.url, pairingCode: first.credential, access: "read-only" }),
          a.links.link({ url: b.url, pairingCode: second.credential, access: "full-access" }),
        ],
        { concurrency: 2 },
      );
      const [stored] = yield* a.links.list;
      // The token sent is the one issued with the access the row records.
      const { modes } = yield* probe(a);
      expect(modes).toBe(
        stored!.access === "read-only" ? "approval-required/default" : "full-access/default",
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** A bare HTTP server on a socket of its own, answering with `handle`. */
const serveRaw = <E, R>(
  handle: (
    request: HttpServerRequest.HttpServerRequest,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
    Effect.flatMap((server) =>
      Effect.gen(function* () {
        yield* HttpServer.serve(Effect.flatMap(HttpServerRequest.HttpServerRequest, handle)).pipe(
          Layer.build,
        );
        const address = (yield* HttpServer.HttpServer).address;
        if (address._tag === "UnixPathAddress") return yield* Effect.die("expected a TCP address");
        return `http://127.0.0.1:${address.port}`;
      }).pipe(Effect.provideContext(server)),
    ),
  );

it.effect("never follows a peer's redirect with the pairing code", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const received = yield* Ref.make<ReadonlyArray<string>>([]);
      const elsewhere = yield* serveRaw((request) =>
        Ref.update(received, (seen) => [...seen, `${request.method} ${request.url}`]).pipe(
          Effect.as(HttpServerResponse.empty({ status: 404 })),
        ),
      );
      // Answers as B, then sends every linking request on to another address.
      const front = yield* serveRaw((request) =>
        request.url.startsWith("/.well-known/t3/environment")
          ? HttpClient.get(`${b.url}${request.url}`).pipe(
              Effect.flatMap((response) => response.text),
              Effect.map((body) =>
                HttpServerResponse.text(body, { contentType: "application/json" }),
              ),
              Effect.provide(FetchHttpClient.layer),
              Effect.orDie,
            )
          : Effect.succeed(
              HttpServerResponse.empty({
                status: 307,
                headers: { location: `${elsewhere}${request.url}` },
              }),
            ),
      );
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links
        .link({ url: front, pairingCode: pairing.credential, access: "auto" })
        .pipe(Effect.flip);
      expect(yield* Ref.get(received)).toEqual([]);
      expect(yield* a.links.list).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("never sends a link's token to an address that stops answering as that peer", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
      yield* probe(a);
      expect((yield* Ref.get(b.bearers)).length).toBeGreaterThan(0);

      // The address now answers as another environment, as a reused LAN address would.
      yield* Ref.set(b.descriptor, descriptorOf("environment-impostor", "Impostor"));
      yield* Ref.set(b.bearers, []);
      const failed = yield* probe(a).pipe(Effect.flip);
      expect(failed.message).toContain("Box did not answer");
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      expect((yield* a.links.list).map((link) => link.status)).toEqual(["unreachable"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a peer that answers the listing again no longer lists the call that missed it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
      yield* probe(a);

      // One linked call while the peer is away, as a laptop asleep with its lid closed.
      yield* Ref.set(b.descriptor, descriptorOf("environment-impostor", "Impostor"));
      const missed = yield* probe(a).pipe(Effect.flip);
      expect(missed.message).toContain("Box did not answer");

      yield* Ref.set(b.descriptor, box);
      const [listed] = yield* a.links.list;
      expect(listed?.status).toBe("reachable");
      expect(listed?.lastError).toBeNull();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("lists a peer asleep at every address as unreachable within one probe budget", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      // Another address of the same machine, asleep too.
      const wake = yield* Deferred.make<void>();
      const elsewhere = yield* serveRaw(() =>
        Deferred.await(wake).pipe(Effect.as(HttpServerResponse.empty({ status: 503 }))),
      );
      yield* Effect.addFinalizer(() => Deferred.succeed(wake, undefined));
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({
        url: b.url,
        alternateUrls: [elsewhere],
        pairingCode: pairing.credential,
        access: "auto",
      });

      yield* Ref.set(b.asleep, true);
      const listing = yield* a.links.list.pipe(Effect.forkScoped);
      yield* Queue.take(b.unanswered);
      yield* TestClock.adjust(Duration.seconds(3));
      const listed = yield* Fiber.join(listing);
      expect(listed.map((link) => link.status)).toEqual(["unreachable"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("lists a peer as reachable at another address while its first one sleeps", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const described = yield* HttpClient.get(`${b.url}/.well-known/t3/environment`).pipe(
        Effect.flatMap((response) => response.text),
        Effect.provide(FetchHttpClient.layer),
      );
      // Another address of the same machine that answers.
      const elsewhere = yield* serveRaw(() =>
        Effect.succeed(HttpServerResponse.text(described, { contentType: "application/json" })),
      );
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({
        url: b.url,
        alternateUrls: [elsewhere],
        pairingCode: pairing.credential,
        access: "auto",
      });

      yield* Ref.set(b.asleep, true);
      expect((yield* a.links.list).map((link) => link.status)).toEqual(["reachable"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("resolves a link at its answering address without waiting out a sleeping first", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const described = yield* HttpClient.get(`${b.url}/.well-known/t3/environment`).pipe(
        Effect.flatMap((response) => response.text),
        Effect.provide(FetchHttpClient.layer),
      );
      const elsewhere = yield* serveRaw(() =>
        Effect.succeed(HttpServerResponse.text(described, { contentType: "application/json" })),
      );
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({
        url: b.url,
        alternateUrls: [elsewhere],
        pairingCode: pairing.credential,
        access: "auto",
      });

      yield* Ref.set(b.asleep, true);
      const first = yield* a.links.resolve(box.environmentId).pipe(Effect.forkScoped);
      yield* Queue.take(b.unanswered);
      yield* TestClock.adjust(Duration.seconds(3));
      expect((yield* Fiber.join(first)).url).toBe(elsewhere);

      // The clock no longer moves: a resolve that probes the sleeping address first never returns.
      expect((yield* a.links.resolve(box.environmentId)).url).toBe(elsewhere);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("cancelling a descriptor probe aborts its request and leaves later resolves fresh", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const hold = yield* Ref.make(false);
      const requests = yield* Ref.make(0);
      const entered = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const holdDescriptor = HttpRouter.middleware(
        (httpEffect) =>
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            if (request.url.startsWith("/.well-known/t3/environment")) {
              yield* Ref.update(requests, (count) => count + 1);
              if (yield* Ref.get(hold)) {
                return yield* Deferred.succeed(entered, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() =>
                    Deferred.succeed(interrupted, undefined).pipe(Effect.asVoid),
                  ),
                  Effect.interruptible,
                );
              }
            }
            return yield* httpEffect;
          }),
        { global: true },
      );
      const b = yield* servePeer(
        box,
        Layer.merge(McpHttpServer.toolkitRegistration(ProbeToolkit, probeHandlers), holdDescriptor),
      );
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
      yield* Ref.set(b.bearers, []);
      yield* Ref.set(requests, 0);
      yield* Ref.set(hold, true);

      const resolving = yield* a.links.resolve(box.environmentId).pipe(Effect.forkScoped);
      yield* Deferred.await(entered);
      yield* Fiber.interrupt(resolving);
      yield* Deferred.await(interrupted);

      yield* Ref.set(hold, false);
      expect((yield* a.links.resolve(box.environmentId)).url).toBe(b.url);
      expect(yield* Ref.get(requests)).toBe(2);
      expect(yield* Ref.get(b.bearers)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.live("one dropped descriptor request does not list a live peer as unreachable", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const dropNext = yield* Ref.make(false);
      const dropOnce = HttpRouter.middleware(
        (httpEffect) =>
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            if (
              request.url.startsWith("/.well-known/t3/environment") &&
              (yield* Ref.getAndSet(dropNext, false))
            ) {
              return HttpServerResponse.empty({ status: 503 });
            }
            return yield* httpEffect;
          }),
        { global: true },
      );
      const b = yield* servePeer(
        box,
        Layer.merge(McpHttpServer.toolkitRegistration(ProbeToolkit, probeHandlers), dropOnce),
      );
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });

      yield* Ref.set(dropNext, true);
      expect((yield* a.links.list).map((link) => link.status)).toEqual(["reachable"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("reads one stored link without asking the peer", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
      yield* Ref.set(b.probes, 0);

      const stored = yield* a.links.get(box.environmentId);
      expect(Option.map(stored, (link) => link.label)).toEqual(Option.some("Box"));
      expect(Option.isNone(yield* a.links.get(laptop.environmentId))).toBe(true);
      expect(yield* a.links.names).toEqual([{ environmentId: box.environmentId, label: "Box" }]);
      expect(yield* Ref.get(b.probes)).toBe(0);

      // An older answer that lands after a newer one never moves the expiry back.
      const expiresAt = Option.getOrThrow(stored).expiresAt;
      const later = DateTime.add(expiresAt, { days: 20 });
      yield* a.links.recordExpiry(box.environmentId, later);
      yield* a.links.recordExpiry(box.environmentId, DateTime.add(expiresAt, { days: 10 }));
      expect(
        Option.map(yield* a.links.get(box.environmentId), (link) =>
          DateTime.formatIso(link.expiresAt),
        ),
      ).toEqual(Option.some(DateTime.formatIso(later)));
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a linked peer that is renamed shows its new name", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });

      yield* Ref.set(b.descriptor, descriptorOf(box.environmentId, "Box Mini"));
      expect((yield* a.links.resolve(box.environmentId)).link.label).toBe("Box Mini");
      const stored = yield* a.links.get(box.environmentId);
      expect(Option.map(stored, (link) => link.label)).toEqual(Option.some("Box Mini"));

      yield* Ref.set(b.descriptor, descriptorOf(box.environmentId, "Box Studio"));
      expect((yield* a.links.list).map((link) => link.label)).toEqual(["Box Studio"]);
      const storedAfterList = yield* a.links.get(box.environmentId);
      expect(Option.map(storedAfterList, (link) => link.label)).toEqual(Option.some("Box Studio"));
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "a link forgotten while it resolves says it is not linked, not that it lost its credential",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveB(box);
        const beforeGet = yield* Ref.make<Effect.Effect<void>>(Effect.void);
        const racing = Layer.effect(
          ServerSecretStore.ServerSecretStore,
          Effect.map(ServerSecretStore.make, (store) =>
            ServerSecretStore.ServerSecretStore.of({
              ...store,
              get: (name) =>
                Ref.getAndSet(beforeGet, Effect.void).pipe(
                  Effect.flatten,
                  Effect.andThen(store.get(name)),
                ),
            }),
          ),
        );
        const a = yield* makeA(laptop, racing);
        const pairing = yield* b.auth.issuePairingCredential();
        yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });

        yield* Ref.set(beforeGet, Effect.orDie(Effect.asVoid(a.links.unlink(box.environmentId))));
        const forgotten = yield* probe(a).pipe(Effect.flip);
        expect(forgotten.message).toContain("not linked to");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("tells the agent to link again once the peer revokes the link or it expires", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
      yield* probe(a);

      const [session] = yield* linkedSessions(b);
      yield* b.auth.revokeSession(session!.sessionId);
      const revoked = yield* probe(a).pipe(Effect.flip);
      expect(revoked.code).toBe("capability_denied");
      expect(revoked.message).toContain("revoked there");

      yield* a.links.link({
        url: b.url,
        pairingCode: (yield* b.auth.issuePairingCredential()).credential,
        access: "auto",
      });
      // A link made with a peer that later answers without the fence, as
      // one made before the fence or a peer moved back to such a version.
      yield* Ref.set(b.descriptor, descriptorOf("environment-box", "Box", { linkFence: false }));
      yield* Ref.set(b.bearers, []);
      const unfenced = yield* probe(a).pipe(Effect.flip);
      expect(unfenced.code).toBe("capability_denied");
      expect(unfenced.message).toContain("cannot keep a linked agent's limits");
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      yield* Ref.set(b.descriptor, box);

      // A link stored before links were marked: its session there is not a
      // link's, so the peer would not fence its work even though it can.
      yield* a.sql`UPDATE peer_environment_links SET fenced = 0`;
      // Linking again is its only way back, as for an expired link.
      expect((yield* a.links.list).map((link) => link.status)).toEqual(["expired"]);
      const legacy = yield* probe(a).pipe(Effect.flip);
      expect(legacy.code).toBe("capability_denied");
      expect(legacy.message).toContain("Link it again");
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      yield* a.links.link({
        url: b.url,
        pairingCode: (yield* b.auth.issuePairingCredential()).credential,
        access: "auto",
      });
      yield* probe(a);

      yield* TestClock.adjust(Duration.days(31));
      expect((yield* a.links.list).map((link) => link.status)).toEqual(["expired"]);
      expect(yield* a.links.names).toEqual([]);
      yield* Ref.set(b.bearers, []);
      const expired = yield* probe(a).pipe(Effect.flip);
      expect(expired.code).toBe("capability_denied");
      expect(expired.message).toContain("expired");
      expect(yield* Ref.get(b.bearers)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "refuses to link itself, plain http that could leave the private network, or a peer that cannot hold a linked agent to its limits",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveB(
          descriptorOf("environment-box", "Box", { mcpModeLimitHeader: false }),
        );
        const a = yield* makeA(laptop);
        const pairing = yield* b.auth.issuePairingCredential();
        const older = yield* a.links
          .link({ url: b.url, pairingCode: pairing.credential, access: "auto" })
          .pipe(Effect.flip);
        expect(older.reason).toBe("incompatible");
        // Nor one whose link's work could reach the user's own threads there.
        yield* Ref.set(b.descriptor, descriptorOf("environment-box", "Box", { linkFence: false }));
        const unfenced = yield* a.links
          .link({ url: b.url, pairingCode: pairing.credential, access: "auto" })
          .pipe(Effect.flip);
        expect(unfenced.reason).toBe("incompatible");

        // Plain http to a public address would carry the code and token in clear.
        const exposed = yield* a.links
          .link({
            url: "http://203.0.113.7:3773",
            pairingCode: pairing.credential,
            access: "auto",
          })
          .pipe(Effect.flip);
        expect(exposed.message).toContain("plain http");
        const exposedAlternate = yield* a.links
          .link({
            url: b.url,
            alternateUrls: ["http://203.0.113.7:3773"],
            pairingCode: pairing.credential,
            access: "auto",
          })
          .pipe(Effect.flip);
        expect(exposedAlternate.message).toContain("plain http");
        // So could a name, whatever it looks like: a search domain or unicast
        // DNS can resolve it to a public address. And carrier-grade NAT's shared
        // space and the benchmarking range aren't a LAN either.
        for (const url of [
          "http://box:3773",
          "http://box.local:3773",
          "http://100.100.1.2:3773",
          "http://198.18.0.5:3773",
        ]) {
          const named = yield* a.links
            .link({ url, pairingCode: pairing.credential, access: "auto" })
            .pipe(Effect.flip);
          expect(named.message).toContain("plain http");
        }

        yield* Ref.set(b.descriptor, laptop);
        const self = yield* a.links
          .link({ url: b.url, pairingCode: pairing.credential, access: "auto" })
          .pipe(Effect.flip);
        expect(self.reason).toBe("self");
        // Neither attempt spent the pairing code on a session.
        expect(yield* linkedSessions(b)).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "links over plain http on a private network, but never moves a link made over an encrypted address onto it",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveB(box);
        const lan = `http://192.168.1.20:${new URL(b.url).port}`;
        const a = yield* makeA(laptop, undefined, layerRouteHostToLoopback("192.168.1.20"));

        // The address `t3 pair` prints for a server on a LAN.
        const linked = yield* a.links.link({
          url: lan,
          pairingCode: (yield* b.auth.issuePairingCredential()).credential,
          access: "auto",
        });
        expect(linked.urls).toEqual([lan]);
        yield* probe(a);
        expect((yield* Ref.get(b.bearers)).length).toBeGreaterThan(0);

        // Linked through an address that encrypts, the token never falls back
        // to the LAN one, whether the address was typed or the machine picked.
        // An address alone never moves a link, so the typed one starts afresh.
        yield* a.links.unlink(box.environmentId);
        const typed = yield* a.links.link({
          url: lan,
          alternateUrls: [b.url],
          pairingCode: (yield* b.auth.issuePairingCredential()).credential,
          access: "auto",
        });
        expect(typed.urls).toEqual([b.url]);
        const picked = yield* a.links.link({
          url: lan,
          alternateUrls: [b.url],
          pairingCode: (yield* b.auth.issuePairingCredential()).credential,
          access: "auto",
          expectedEnvironmentId: box.environmentId,
        });
        expect(picked.urls).toEqual([b.url]);
        expect((yield* a.links.resolve(box.environmentId)).url).toBe(b.url);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "linking a picked machine skips an address that answers as another, and never signs in there",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const impostor = yield* serveApart(descriptorOf("environment-impostor", "Impostor"));
        const b = yield* serveB(box);
        const a = yield* makeA(laptop);
        const pairing = yield* b.auth.issuePairingCredential();
        const linked = yield* a.links.link({
          url: impostor.url,
          alternateUrls: [b.url],
          pairingCode: pairing.credential,
          access: "auto",
          expectedEnvironmentId: box.environmentId,
        });
        expect(linked).toMatchObject({ environmentId: box.environmentId, urls: [b.url] });
        // A picked machine is never linked at this machine's own loopback.
        const own = yield* a.links
          .link({
            url: b.url.replace("127.0.0.1", "localhost"),
            pairingCode: pairing.credential,
            access: "auto",
            expectedEnvironmentId: box.environmentId,
          })
          .pipe(Effect.flip);
        expect(own.message).toContain("is this machine");
        yield* probe(a);
        expect(yield* linkedSessions(impostor)).toEqual([]);
        expect(yield* Ref.get(impostor.bearers)).toEqual([]);
        expect((yield* linkedSessions(b)).length).toBe(1);

        // An address alone that answers as the linked box never takes over its link.
        yield* Ref.set(impostor.descriptor, box);
        const second = yield* impostor.auth.issuePairingCredential();
        const taken = yield* a.links
          .link({ url: impostor.url, pairingCode: second.credential, access: "auto" })
          .pipe(Effect.flip);
        expect(taken.message).toContain("already linked");
        expect(yield* linkedSessions(impostor)).toEqual([]);
        expect(Option.getOrUndefined(yield* a.links.get(box.environmentId))?.urls).toEqual([b.url]);
        // The address the link already has still renews it.
        const renewal = yield* b.auth.issuePairingCredential();
        expect(
          yield* a.links.link({ url: b.url, pairingCode: renewal.credential, access: "auto" }),
        ).toMatchObject({ urls: [b.url] });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("linking a picked machine that answers nowhere names it and links nothing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const impostor = yield* serveApart(descriptorOf("environment-impostor", "Impostor"));
      const a = yield* makeA(laptop);
      const failed = yield* a.links
        .link({
          url: impostor.url,
          alternateUrls: ["http://203.0.113.7:3773"],
          pairingCode: "unused",
          access: "auto",
          expectedEnvironmentId: box.environmentId,
          expectedLabel: "Box",
        })
        .pipe(Effect.flip);
      expect(failed.reason).toBe("unreachable");
      expect(failed.answeredAs).toBe("Impostor");
      expect(failed.message).toBe(
        `This environment could not reach Box: ${new URL(impostor.url).origin} answered as another environment, Impostor. http://203.0.113.7:3773 is plain http to an address outside the private LAN ranges (10.x, 172.16-31.x, 192.168.x), so the link's credentials could travel unencrypted across networks you don't control. Use its https address, its Tailscale name (.ts.net), or its address on your LAN.`,
      );
      expect(yield* a.links.list).toEqual([]);
      expect(yield* linkedSessions(impostor)).toEqual([]);

      // Every address refused: the message says why.
      const refused = yield* a.links
        .link({
          url: "http://203.0.113.7:3773",
          pairingCode: "unused",
          access: "auto",
          expectedEnvironmentId: box.environmentId,
          expectedLabel: "Box",
        })
        .pipe(Effect.flip);
      expect(refused.message).toContain("could not reach Box");
      expect(refused.message).toContain("plain http");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/**
 * A proxy in front of `target` that forwards what an ingress terminating TLS for
 * `host` forwards: that Host, and X-Forwarded-Proto.
 */
const serveBehindProxy = (target: string, host: string) =>
  Effect.acquireRelease(
    Effect.callback<NodeHttp.Server>((resume) => {
      const server = NodeHttp.createServer((request, response) => {
        const upstream = NodeHttp.request(
          `${target}${request.url}`,
          {
            method: request.method,
            headers: { ...request.headers, host, "x-forwarded-proto": "https" },
          },
          (answer) => {
            response.writeHead(answer.statusCode ?? 502, answer.headers);
            answer.pipe(response);
          },
        );
        upstream.on("error", () => {
          if (!response.headersSent) response.writeHead(502);
          response.end();
        });
        request.pipe(upstream);
      });
      server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
    }),
    (server) =>
      Effect.sync(() => {
        server.closeAllConnections();
        server.close();
      }),
  ).pipe(
    Effect.map((server) => {
      const address = server.address();
      if (address === null || typeof address === "string")
        throw new Error("expected a TCP address");
      return `http://127.0.0.1:${address.port}`;
    }),
  );

it.effect("links a picked machine at the https address its proxy answers at", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      const advertised = "https://t3.example.test";
      const podAddress = "http://10.42.0.17:3773";
      const proxy = yield* serveBehindProxy(b.url, new URL(advertised).host);
      // Stands in for DNS and TLS only: the proxy above decides what B sees.
      const resolved = Effect.provideService(FetchHttpClient.Fetch, (input, init) => {
        const url = String(input);
        // @effect-diagnostics-next-line globalFetch:off - Forwards the client's own request.
        return globalThis.fetch(
          url.startsWith(podAddress)
            ? url.replace(podAddress, b.url)
            : url.replace(advertised, proxy),
          init,
        );
      });
      const pairing = yield* b.auth.issuePairingCredential();
      const linked = yield* a.links
        .link({
          url: advertised,
          alternateUrls: [podAddress],
          pairingCode: pairing.credential,
          access: "auto",
          expectedEnvironmentId: box.environmentId,
        })
        .pipe(resolved);
      expect(linked).toMatchObject({ environmentId: box.environmentId, urls: [advertised] });
      expect(yield* probe(a).pipe(resolved)).toMatchObject({ caller: "T3 Code · Laptop" });
      expect((yield* linkedSessions(b)).length).toBe(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.live("linking an address with nothing listening says so, unlike one that is not T3 Code", () =>
  Effect.scoped(
    Effect.gen(function* () {
      // Any test worker can reuse a closed ephemeral port; port 2 is privileged and outside that range.
      const closed = "http://127.0.0.1:2";
      const notT3 = yield* serveRaw(() =>
        Effect.succeed(
          HttpServerResponse.text("<h1>Not Found</h1>", { status: 404, contentType: "text/html" }),
        ),
      );
      const a = yield* makeA(laptop);
      const linking = (url: string) =>
        a.links.link({ url, pairingCode: "unused", access: "auto" }).pipe(Effect.flip);
      expect((yield* linking(closed)).message).toBe(`${closed} did not answer (ECONNREFUSED).`);
      expect((yield* linking(notT3)).message).toBe(
        `${notT3} answered, but not as a T3 Code environment this version understands.`,
      );
      expect(yield* a.links.list).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** An https listener whose certificate this machine does not trust. */
const serveUntrusted = Layer.build(
  Layer.fresh(
    NodeHttpServer.layerServer(
      () =>
        NodeHttps.createServer({
          key: NodeFS.readFileSync(new URL("./fixtures/localhost-key.pem", import.meta.url)),
          cert: NodeFS.readFileSync(new URL("./fixtures/localhost-cert.pem", import.meta.url)),
        }),
      { port: 0, host: "127.0.0.1" },
    ),
  ),
).pipe(
  Effect.map((server) => {
    const address = Context.get(server, HttpServer.HttpServer).address;
    if (address._tag === "UnixPathAddress") throw new Error("expected a TCP address");
    return `https://127.0.0.1:${address.port}`;
  }),
);

it.effect("names an untrusted certificate instead of calling the peer something else", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const untrusted = yield* serveUntrusted;
      const a = yield* makeA(laptop);
      const failed = yield* a.links
        .link({ url: untrusted, pairingCode: "unused", access: "auto" })
        .pipe(Effect.flip);
      expect(failed.reason).toBe("unreachable");
      expect(failed.message).toContain("certificate this machine rejected");
      expect(failed.message).toContain("DEPTH_ZERO_SELF_SIGNED_CERT");
      expect(yield* a.links.list).toEqual([]);

      // A stored link tries its next address past an untrusted one.
      const b = yield* serveB(box);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
      yield* a.sql`
        UPDATE peer_environment_links
        SET urls_json = ${JSON.stringify([untrusted, b.url])}
        WHERE environment_id = ${box.environmentId}
      `;
      expect((yield* a.links.resolve(box.environmentId)).url).toBe(b.url);
      expect((yield* a.links.list).map((link) => link.status)).toEqual(["reachable"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it("reads Node's TLS verification code from anywhere in a cause chain", () => {
  for (const code of [
    "DEPTH_ZERO_SELF_SIGNED_CERT",
    "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    "CERT_HAS_EXPIRED",
    "ERR_TLS_CERT_ALTNAME_INVALID",
    "HOSTNAME_MISMATCH",
    "INVALID_CA",
    "INVALID_PURPOSE",
    "PATH_LENGTH_EXCEEDED",
  ]) {
    expect(PeerLinks.certificateErrorCode({ code })).toBe(code);
  }
  const wrapped = { message: "fetch failed", cause: { cause: { code: "INVALID_CA" } } };
  expect(PeerLinks.certificateErrorCode(wrapped)).toBe("INVALID_CA");
  expect(PeerLinks.certificateErrorCode({ cause: { code: "ECONNREFUSED" } })).toBeUndefined();
  expect(PeerLinks.certificateErrorCode(new Error("timed out"))).toBeUndefined();
});

it.effect("reports probe latencyMs when reachable and null when unreachable or expired", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential({
        access: "auto",
        purpose: "peer-link",
      });
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });

      const [reachable] = yield* a.links.list;
      expect(reachable?.status).toBe("reachable");
      expect(typeof reachable?.latencyMs).toBe("number");
      expect(reachable!.latencyMs).toBeGreaterThanOrEqual(0);
      expect(Number.isInteger(reachable!.latencyMs)).toBe(true);

      yield* Ref.set(b.descriptor, descriptorOf("environment-other", "Other"));
      const [unreachable] = yield* a.links.list;
      expect(unreachable?.status).toBe("unreachable");
      expect(unreachable?.latencyMs).toBeNull();

      yield* Ref.set(b.descriptor, box);
      yield* TestClock.adjust(Duration.days(31));
      const [expired] = yield* a.links.list;
      expect(expired?.status).toBe("expired");
      expect(expired?.latencyMs).toBeNull();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "routes verified pinned-TLS 100.x tailnet peers via pinned client and fails closed on plain http, mismatch, or drop",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveB(box);
        const port = new URL(b.url).port;
        const plainTailnetUrl = `http://100.64.0.20:${port}`;
        const pinnedTailnetUrl = `https://100.64.0.20:${port}`;
        const lanUrl = `http://192.168.1.20:${port}`;
        const certShaA = "a".repeat(64);
        const pinnedDials: Array<{ readonly localAddress: string; readonly certSha256: string }> =
          [];
        let tailscaleRunning = true;
        let peerNodeId = "nBox";

        const currentStatus = Effect.suspend(() =>
          parseTailscaleStatus(
            JSON.stringify({
              Version: "1.102.2",
              BackendState: tailscaleRunning ? "Running" : "Stopped",
              TUN: true,
              Self: { ID: "nLaptop", UserID: 7, TailscaleIPs: ["100.64.0.10"] },
              Peer: {
                boxPeer: {
                  ID: peerNodeId,
                  UserID: 7,
                  TailscaleIPs: ["100.64.0.20"],
                  Online: true,
                  Active: true,
                  CurAddr: "192.168.1.50:41641",
                },
              },
            }),
          ).pipe(Effect.orDie),
        );

        let localInterfacePresent = true;
        const loopbackHttp = yield* FetchHttpClient.layer.pipe(
          Layer.build,
          Effect.map((ctx) => Context.get(ctx, HttpClient.HttpClient)),
        );
        const rewriteTailnetClient = HttpClient.make((request) =>
          loopbackHttp.execute(
            request.url.startsWith(pinnedTailnetUrl)
              ? HttpClientRequest.setUrl(request, request.url.replace(pinnedTailnetUrl, b.url))
              : request,
          ),
        );

        const tailscaleLayers = Layer.mergeAll(
          Layer.succeed(PeerNetworkInterfaces, () =>
            localInterfacePresent
              ? {
                  utun4: [
                    {
                      address: "100.64.0.10",
                      netmask: "255.192.0.0",
                      family: "IPv4",
                      mac: "00:00:00:00:00:00",
                      internal: false,
                      cidr: "100.64.0.10/10",
                    },
                  ],
                }
              : {},
          ),
          Layer.succeed(
            TailscaleHost.TailscaleHost,
            TailscaleHost.TailscaleHost.of({
              inUse: Effect.succeed(true),
              status: currentStatus,
              freshStatus: currentStatus,
              snapshot: currentStatus,
              currentLocalIpv4Addresses: () =>
                tailscaleRunning ? new Set(["100.64.0.10"]) : new Set(),
              whois: () => Effect.die("unused"),
            }),
          ),
          Layer.succeed(
            PeerTailnetHttpClientFactory,
            PeerTailnetHttpClientFactory.of({
              clientForPinnedTailnet: (input) =>
                Effect.sync(() => {
                  pinnedDials.push(input);
                  return rewriteTailnetClient;
                }),
            }),
          ),
        );

        const linking = yield* layerLinkingEnvironment(laptop).pipe(
          Layer.provide(tailscaleLayers),
          Layer.build,
        );
        const links = Context.get(linking, PeerLinks.PeerLinks);

        // Plain http://100.x is rejected at pairing time (never paired without pinned TLS).
        const rejectedPlain = yield* links
          .link({ url: plainTailnetUrl, pairingCode: "unused", access: "auto" })
          .pipe(Effect.flip);
        expect(rejectedPlain.reason).toBe("unreachable");

        // Linking over encrypted/loopback primary strips plain LAN alternate; never trusts unauthenticated 100.x.
        const pairing = yield* b.auth.issuePairingCredential({
          access: "auto",
          purpose: "peer-link",
        });
        const linked = yield* links.link({
          url: b.url,
          alternateUrls: [lanUrl],
          pairingCode: pairing.credential,
          access: "auto",
        });
        expect(linked.urls).toEqual([b.url]);

        // Unbound peer (no authenticated certSha256 + stableNodeId yet) never dials 100.x.
        const resolvedBeforeBind = yield* links.resolve(box.environmentId);
        expect(resolvedBeforeBind.url).toBe(b.url);
        expect(pinnedDials).toEqual([]);

        // Plain LAN HTTP is rejected as a sync source and cannot establish a tailnet binding.
        const nextEpoch = PeerTailnetTlsServer.nextPeerTailnetRouteEpoch();
        yield* links.recordTailnetRoute!(
          box.environmentId,
          { nodeId: "nBox", url: pinnedTailnetUrl, certSha256: certShaA, epoch: nextEpoch },
          { secretName: resolvedBeforeBind.secretName, epoch: nextEpoch, sourceUrl: lanUrl },
        );
        expect((yield* links.resolve(box.environmentId)).url).toBe(b.url);
        expect(pinnedDials).toEqual([]);

        // Once an authenticated trusted response binds nodeId + certSha256, 100.x is dialed via pinned client.
        yield* links.recordTailnetRoute!(
          box.environmentId,
          { nodeId: "nBox", url: pinnedTailnetUrl, certSha256: certShaA, epoch: nextEpoch },
          { secretName: resolvedBeforeBind.secretName, epoch: nextEpoch, sourceUrl: b.url },
        );
        const [listedDirect] = yield* links.list;
        expect(listedDirect?.status).toBe("reachable");
        expect(pinnedDials).toContainEqual({ localAddress: "100.64.0.10", certSha256: certShaA });

        // Force only pinnedTailnetUrl to verify direct resolution + transport classification.
        const resolvedDirect = yield* links.resolve(box.environmentId, {
          excludeUrls: new Set([b.url]),
        });
        expect(resolvedDirect.url).toBe(pinnedTailnetUrl);
        expect(resolvedDirect.transport).toBe("tailscale-direct");
        expect(resolvedDirect.httpClient).toBeDefined();

        // Contradictory `none` arriving over the tailnet URL itself does not clear the binding.
        yield* links.recordTailnetRoute!(box.environmentId, null, {
          secretName: resolvedBeforeBind.secretName,
          epoch: nextEpoch + 1,
          sourceUrl: pinnedTailnetUrl,
        });
        const stillDirect = yield* links.resolve(box.environmentId, {
          excludeUrls: new Set([b.url]),
        });
        expect(stillDirect.url).toBe(pinnedTailnetUrl);

        // Short-lived failure backoff skips the failed pinned-TLS route while alternate exists.
        const dialsBeforeBackoff = pinnedDials.length;
        yield* links.recordRouteFailure!(box.environmentId, pinnedTailnetUrl);
        const resolvedBackedOff = yield* links.resolve(box.environmentId);
        expect(resolvedBackedOff.url).toBe(b.url);
        expect(pinnedDials.length).toBe(dialsBeforeBackoff);

        // If all active alternates fail/are excluded, the backed-off route is still retried immediately and clears its backoff.
        const recoveredBackedOff = yield* links.resolve(box.environmentId, {
          excludeUrls: new Set([b.url]),
        });
        expect(recoveredBackedOff.url).toBe(pinnedTailnetUrl);
        expect(pinnedDials.length).toBeGreaterThan(dialsBeforeBackoff);

        // Re-test backoff expiry via TestClock.
        yield* links.recordRouteFailure!(box.environmentId, pinnedTailnetUrl);
        const dialsBeforeExpiry = pinnedDials.length;
        expect((yield* links.resolve(box.environmentId)).url).toBe(b.url);
        expect(pinnedDials.length).toBe(dialsBeforeExpiry);

        // Advancing past 30s backoff restores pinned-TLS eligibility.
        yield* TestClock.adjust("31 seconds");
        const resolvedAfterBackoff = yield* links.resolve(box.environmentId, {
          excludeUrls: new Set([b.url]),
        });
        expect(resolvedAfterBackoff.url).toBe(pinnedTailnetUrl);

        // Dropping local interface IP fails closed immediately without dialing 100.x.
        const callsBeforeDrop = pinnedDials.length;
        localInterfacePresent = false;
        const resolvedAfterIfaceDrop = yield* links.resolve(box.environmentId);
        expect(resolvedAfterIfaceDrop.url).toBe(b.url);
        expect(pinnedDials.length).toBe(callsBeforeDrop);

        // Switching tailnet (nodeId mismatch) also fails closed without dialing 100.x.
        localInterfacePresent = true;
        peerNodeId = "nOtherTailnetNode";
        const resolvedAfterNodeMismatch = yield* links.resolve(box.environmentId);
        expect(resolvedAfterNodeMismatch.url).toBe(b.url);
        expect(pinnedDials.length).toBe(callsBeforeDrop);

        // Stopping Tailscale also fails closed and falls back cleanly.
        peerNodeId = "nBox";
        tailscaleRunning = false;
        const resolvedAfterStop = yield* links.resolve(box.environmentId);
        expect(resolvedAfterStop.url).toBe(b.url);
        expect(pinnedDials.length).toBe(callsBeforeDrop);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "auto-syncs pinned-TLS GET /api/peer-link/routes without renewing session, enforces fencing, and handles cert rotation",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        let peerTailscaleRunning = true;
        const peerStatus = Effect.suspend(() =>
          parseTailscaleStatus(
            JSON.stringify({
              Version: "1.102.2",
              BackendState: peerTailscaleRunning ? "Running" : "Stopped",
              TUN: true,
              Self: { ID: "nBox", UserID: 7, TailscaleIPs: ["100.64.0.20"] },
              Peer: {
                laptopPeer: {
                  ID: "nLaptop",
                  UserID: 7,
                  TailscaleIPs: ["100.64.0.10"],
                  Online: true,
                },
              },
            }),
          ).pipe(Effect.orDie),
        );
        const testAddress = (yield* HttpServer.HttpServer).address;
        if (testAddress._tag === "UnixPathAddress") {
          return yield* Effect.die("expected TCP address");
        }
        const certSha1 = "1".repeat(64);
        const tlsEndpoint = PeerTailnetTlsServer.makePeerTailnetTlsEndpoint({
          port: testAddress.port,
          certSha256: certSha1,
        });
        const peerMachine = Layer.mergeAll(
          Layer.effect(
            ServerConfig.ServerConfig,
            Effect.map(ServerConfig.ServerConfig, (config) => ({
              ...config,
              host: "127.0.0.1",
              port: testAddress.port,
              tailscaleDirectEnabled: true,
            })),
          ),
          Layer.succeed(PeerTailnetTlsServer.PeerTailnetTlsEndpoint, tlsEndpoint),
          Layer.succeed(PeerNetworkInterfaces, () => ({
            utun7: [
              {
                address: "100.64.0.20",
                netmask: "255.192.0.0",
                family: "IPv4",
                mac: "00:00:00:00:00:00",
                internal: false,
                cidr: "100.64.0.20/10",
              },
            ],
          })),
          Layer.succeed(
            TailscaleHost.TailscaleHost,
            TailscaleHost.TailscaleHost.of({
              inUse: Effect.succeed(true),
              status: peerStatus,
              freshStatus: peerStatus,
              snapshot: peerStatus,
              currentLocalIpv4Addresses: () =>
                peerTailscaleRunning ? new Set(["100.64.0.20"]) : new Set(),
              whois: () => Effect.die("unused"),
            }),
          ),
        );

        const b = yield* servePeer(
          box,
          McpHttpServer.toolkitRegistration(ProbeToolkit, probeHandlers),
          Layer.empty,
          undefined,
          peerMachine,
        );
        const port = new URL(b.url).port;
        const expectedTailnetUrl = `https://100.64.0.20:${port}`;

        const loopbackHttp = yield* FetchHttpClient.layer.pipe(
          Layer.build,
          Effect.map((ctx) => Context.get(ctx, HttpClient.HttpClient)),
        );

        // Unauthenticated and browser-Origin requests to GET /api/peer-link/routes are refused.
        const unauthRes = yield* loopbackHttp.execute(
          HttpClientRequest.get(`${b.url}/api/peer-link/routes`),
        );
        expect(unauthRes.status).toBe(401);
        const browserRes = yield* loopbackHttp.execute(
          HttpClientRequest.get(`${b.url}/api/peer-link/routes`).pipe(
            HttpClientRequest.setHeader("origin", "https://evil.example"),
          ),
        );
        expect(browserRes.status).toBe(403);

        let localTailscaleRunning = false;
        const localStatus = Effect.suspend(() =>
          parseTailscaleStatus(
            JSON.stringify({
              Version: "1.102.2",
              BackendState: localTailscaleRunning ? "Running" : "Stopped",
              TUN: true,
              Self: { ID: "nLaptop", UserID: 7, TailscaleIPs: ["100.64.0.10"] },
              Peer: {
                boxPeer: {
                  ID: "nBox",
                  UserID: 7,
                  TailscaleIPs: ["100.64.0.20"],
                  Online: true,
                  Active: true,
                  CurAddr: "192.168.1.50:41641",
                },
              },
            }),
          ).pipe(Effect.orDie),
        );
        const pinnedDials: Array<{ readonly localAddress: string; readonly certSha256: string }> =
          [];
        const rewriteTailnetClient = HttpClient.make((request) =>
          loopbackHttp.execute(
            request.url.startsWith(expectedTailnetUrl)
              ? HttpClientRequest.setUrl(request, request.url.replace(expectedTailnetUrl, b.url))
              : request,
          ),
        );

        const localMachine = Layer.mergeAll(
          Layer.succeed(PeerNetworkInterfaces, () => ({
            utun4: [
              {
                address: "100.64.0.10",
                netmask: "255.192.0.0",
                family: "IPv4",
                mac: "00:00:00:00:00:00",
                internal: false,
                cidr: "100.64.0.10/10",
              },
            ],
          })),
          Layer.succeed(
            TailscaleHost.TailscaleHost,
            TailscaleHost.TailscaleHost.of({
              inUse: Effect.succeed(true),
              status: localStatus,
              freshStatus: localStatus,
              snapshot: localStatus,
              currentLocalIpv4Addresses: () =>
                localTailscaleRunning ? new Set(["100.64.0.10"]) : new Set(),
              whois: () => Effect.die("unused"),
            }),
          ),
          Layer.succeed(
            PeerTailnetHttpClientFactory,
            PeerTailnetHttpClientFactory.of({
              clientForPinnedTailnet: (input) =>
                Effect.sync(() => {
                  pinnedDials.push(input);
                  return rewriteTailnetClient;
                }),
            }),
          ),
        );

        const a = yield* makeA(laptop, undefined, localMachine);
        const pairing = yield* b.auth.issuePairingCredential({
          access: "auto",
          purpose: "peer-link",
        });
        // Paired before Tailscale came up on laptop: only primary URL stored, no tailnet binding yet.
        yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
        expect(pinnedDials).toEqual([]);

        // Authenticated GET /api/peer-link/routes returns pinned certSha256 + epoch with no-store
        // AND does not renew the peer session's expiry.
        const [sessionBefore] = yield* b.linkedSessions;
        const initialResolved = yield* a.links.resolve(box.environmentId);
        yield* TestClock.adjust("2 minutes");
        const authedRoutesRes = yield* loopbackHttp.execute(
          HttpClientRequest.get(`${b.url}/api/peer-link/routes`).pipe(
            HttpClientRequest.setHeader("authorization", `Bearer ${initialResolved.token}`),
          ),
        );
        expect(authedRoutesRes.status).toBe(200);
        expect(authedRoutesRes.headers["cache-control"]).toContain("no-store");
        const routesPayload = (yield* authedRoutesRes.json) as {
          readonly known?: boolean;
          readonly epoch?: number;
          readonly tailnet: {
            readonly nodeId: string;
            readonly url: string;
            readonly certSha256: string;
            readonly epoch?: number;
          } | null;
        };
        expect(routesPayload.known).toBe(true);
        expect(routesPayload.tailnet?.nodeId).toBe("nBox");
        expect(routesPayload.tailnet?.url).toBe(expectedTailnetUrl);
        expect(routesPayload.tailnet?.certSha256).toBe(certSha1);
        expect(typeof routesPayload.epoch).toBe("number");
        const [sessionAfter] = yield* b.linkedSessions;
        expect(sessionAfter?.expiresAt).toEqual(sessionBefore?.expiresAt);

        // Once Tailscale starts on laptop, `list` triggers non-blocking background route sync;
        // once that sync settles, `resolve` upgrades to pinned-TLS direct.
        localTailscaleRunning = true;
        const [firstList] = yield* a.links.list;
        expect(firstList?.status).toBe("reachable");
        yield* a.links.awaitRouteSync!;
        const upgraded = yield* a.links.resolve(box.environmentId, {
          excludeUrls: new Set([b.url]),
        });
        expect(upgraded.url).toBe(expectedTailnetUrl);
        expect(pinnedDials).toContainEqual({ localAddress: "100.64.0.10", certSha256: certSha1 });

        // When B stops Tailscale, an authenticated MCP call observes `<epoch> none`
        // and records a tombstone so stale lower-epoch responses cannot resurrect the binding.
        peerTailscaleRunning = false;
        const callResult = yield* probe(a);
        expect(callResult.caller).toBe("T3 Code · Laptop");

        // Trigger another call over primary URL directly so `<epoch> none` arrives over trusted non-tailnet URL.
        const resolvedPrimary = yield* a.links.resolve(box.environmentId, {
          excludeUrls: new Set([expectedTailnetUrl]),
        });
        expect(resolvedPrimary.url).toBe(b.url);
        yield* a.links.recordTailnetRoute!(box.environmentId, null, {
          secretName: resolvedPrimary.secretName,
          epoch: (routesPayload.epoch ?? 1) + 100,
          sourceUrl: b.url,
        });

        // Stale lower-epoch route response cannot overwrite the newer `none` tombstone.
        yield* a.links.recordTailnetRoute!(
          box.environmentId,
          {
            nodeId: "nBox",
            url: expectedTailnetUrl,
            certSha256: certSha1,
            epoch: routesPayload.epoch,
          },
          {
            secretName: resolvedPrimary.secretName,
            epoch: routesPayload.epoch,
            sourceUrl: b.url,
          },
        );
        const callsAfterTombstone = pinnedDials.length;
        expect((yield* a.links.resolve(box.environmentId)).url).toBe(b.url);
        expect(pinnedDials.length).toBe(callsAfterTombstone);

        // Stale in-flight write with an unlinked link's secretName cannot resurrect a row.
        const oldSecretName = resolvedPrimary.secretName;
        yield* a.links.unlink(box.environmentId);
        yield* a.links.recordTailnetRoute!(
          box.environmentId,
          {
            nodeId: "nBox",
            url: expectedTailnetUrl,
            certSha256: certSha1,
            epoch: (routesPayload.epoch ?? 1) + 500,
          },
          {
            secretName: oldSecretName,
            epoch: (routesPayload.epoch ?? 1) + 500,
            sourceUrl: b.url,
          },
        );
        // Re-link under a new secretName; oldSecretName must not affect the new link generation.
        const pairing2 = yield* b.auth.issuePairingCredential({
          access: "auto",
          purpose: "peer-link",
        });
        yield* a.links.link({ url: b.url, pairingCode: pairing2.credential, access: "auto" });
        yield* a.links.recordTailnetRoute!(
          box.environmentId,
          {
            nodeId: "nBox",
            url: expectedTailnetUrl,
            certSha256: certSha1,
            epoch: (routesPayload.epoch ?? 1) + 999,
          },
          {
            secretName: oldSecretName,
            epoch: (routesPayload.epoch ?? 1) + 999,
            sourceUrl: b.url,
          },
        );
        const callsAfterRelink = pinnedDials.length;
        expect((yield* a.links.resolve(box.environmentId)).url).toBe(b.url);
        expect(pinnedDials.length).toBe(callsAfterRelink);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.live(
  "dedicated Tailscale TLS listener enforces peer-link-only auth on /mcp and blocks traversal bypasses",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const primaryServer = NodeHttp.createServer();
        const httpServerLayer = Layer.fresh(
          NodeHttpServer.layerServer(() => primaryServer, { port: 0, host: "127.0.0.1" }),
        );
        const authContext = yield* layerEnvironmentAuth("t3-peer-tls-mcp-").pipe(Layer.build);
        const auth = Context.get(authContext, EnvironmentAuth.EnvironmentAuth);
        const settings = Context.get(authContext, ServerSettings.ServerSettingsService);
        const localThreadToken = "local-thread-secret";

        const layerRoutes = Layer.mergeAll(
          McpHttpServer.layerMcpTransport(
            McpHttpServer.toolkitRegistration(ProbeToolkit, probeHandlers),
          ).pipe(
            Layer.provide(
              Layer.mock(McpSessionRegistry.McpSessionRegistry)({
                resolve: (token) =>
                  Effect.succeed(
                    token === localThreadToken
                      ? {
                          environmentId: box.environmentId,
                          requestNamespace: "test",
                          thread: {
                            threadId: ThreadId.make("thread-local"),
                            providerSessionId: "session-local",
                            providerInstanceId: "claude-code" as never,
                          },
                          client: undefined,
                          capabilities: new Set(["orchestration"]),
                          issuedAt: 0,
                        }
                      : undefined,
                  ),
              }),
            ),
            Layer.provide(McpOAuth.layerMcpClientAuthenticator),
          ),
          HttpRouter.add(
            "POST",
            "/api/auth/session",
            Effect.succeed(HttpServerResponse.text("ok", { status: 200 })),
          ),
        ).pipe(
          Layer.provide(
            Layer.succeed(ServerEnvironment.ServerEnvironment, {
              getEnvironmentId: Effect.succeed(box.environmentId),
              getDescriptor: Effect.succeed(box),
            }),
          ),
          Layer.provide(Layer.succeedContext(authContext)),
        );

        const httpCtx = yield* HttpRouter.serve(layerRoutes, {
          disableListenLog: true,
          disableLogger: true,
        }).pipe(
          Layer.provideMerge(httpServerLayer),
          Layer.provide(Layer.succeedContext(authContext)),
          Layer.fresh,
          Layer.build,
        );
        const primaryAddress = Context.get(httpCtx, HttpServer.HttpServer).address;
        if (primaryAddress._tag === "UnixPathAddress") {
          return yield* Effect.die("expected TCP address");
        }
        const primaryUrl = `http://127.0.0.1:${primaryAddress.port}`;

        const tlsEndpoint = yield* PeerTailnetTlsServer.startPeerTailnetTlsServer({
          bindHost: "127.0.0.1",
          acceptsConnection: () => true,
          onRequest: (req, res) => {
            primaryServer.emit("request", req, res);
          },
        });
        const tlsUrl = `https://127.0.0.1:${tlsEndpoint.port}`;

        const factory = yield* makeLiveTailnetHttpClientFactory;
        const tlsClient = yield* factory.clientForPinnedTailnet({
          localAddress: "127.0.0.1",
          certSha256: tlsEndpoint.certSha256,
        });
        const primaryClient = yield* FetchHttpClient.layer.pipe(
          Layer.build,
          Effect.map((ctx) => Context.get(ctx, HttpClient.HttpClient)),
        );

        const regularSession = yield* auth.issueMcpClientSession({
          label: "Regular MCP Client",
          access: "auto",
          peerLink: false,
          client: { label: "Regular MCP Client" },
        });
        const peerSession = yield* auth.issueMcpClientSession({
          label: "T3 Code · Laptop",
          access: "auto",
          peerLink: true,
          client: { label: "T3 Code · Laptop" },
        });

        const mcpInitialize = (url: string, token: string) =>
          HttpClientRequest.post(url).pipe(
            HttpClientRequest.setHeaders({
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${token}`,
            }),
            HttpClientRequest.setBody(
              HttpBody.text(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  method: "initialize",
                  params: {
                    protocolVersion: "2025-06-18",
                    capabilities: {},
                    clientInfo: { name: "test", version: "1" },
                  },
                }),
                "application/json",
              ),
            ),
          );

        // 1. Raw wire FindMyWay `;` traversal bypass (e.g. curl --path-as-is) is blocked with 404 on the TLS port.
        const traversalStatus = yield* Effect.callback<number, Error>((resume) => {
          const req = NodeHttps.request(
            {
              host: "127.0.0.1",
              port: tlsEndpoint.port,
              method: "POST",
              path: "/api/auth/session;/../../../mcp",
              rejectUnauthorized: false,
            },
            (res) => {
              res.resume();
              resume(Effect.succeed(res.statusCode ?? 0));
            },
          );
          req.on("error", (error) => resume(Effect.fail(error)));
          req.end();
        });
        expect(traversalStatus).toBe(404);

        // 2. Local thread credential works on primary HTTP, rejected on TLS port with 401 and no OAuth offer.
        const localOnPrimary = yield* primaryClient.execute(
          mcpInitialize(`${primaryUrl}/mcp`, localThreadToken),
        );
        expect(localOnPrimary.status).toBe(200);
        yield* localOnPrimary.text.pipe(Effect.ignore);

        const localOnTls = yield* tlsClient.execute(
          mcpInitialize(`${tlsUrl}/mcp`, localThreadToken),
        );
        expect(localOnTls.status).toBe(401);
        expect(localOnTls.headers["www-authenticate"] ?? "").not.toContain("resource_metadata=");
        yield* localOnTls.text.pipe(Effect.ignore);

        // 3. Regular non-linked MCP OAuth client works on primary HTTP, rejected with 403 peer_link_required on TLS port.
        const regularOnPrimary = yield* primaryClient.execute(
          mcpInitialize(`${primaryUrl}/mcp`, regularSession.token),
        );
        expect(regularOnPrimary.status).toBe(200);
        yield* regularOnPrimary.text.pipe(Effect.ignore);

        const regularOnTls = yield* tlsClient.execute(
          mcpInitialize(`${tlsUrl}/mcp`, regularSession.token),
        );
        expect(regularOnTls.status).toBe(403);
        expect(yield* regularOnTls.text).toContain("peer_link_required");

        // 4. Linked peer session succeeds on TLS port when enabled, and gets 403 linked_environments_off when disabled.
        const peerOnTls = yield* tlsClient.execute(
          mcpInitialize(`${tlsUrl}/mcp`, peerSession.token),
        );
        expect(peerOnTls.status).toBe(200);
        yield* peerOnTls.text.pipe(Effect.ignore);

        yield* settings.updateSettings({ linkedEnvironmentsEnabled: false });
        const peerDisabledOnTls = yield* tlsClient.execute(
          mcpInitialize(`${tlsUrl}/mcp`, peerSession.token),
        );
        expect(peerDisabledOnTls.status).toBe(403);
        expect(yield* peerDisabledOnTls.text).toContain("linked_environments_off");
      }),
    ),
);

it.effect(
  "warms a cold Tailscale snapshot on list and resolve so pinned-TLS routes work immediately after startup",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* servePeer(
          box,
          McpHttpServer.toolkitRegistration(ProbeToolkit, probeHandlers),
        );
        const port = new URL(b.url).port;
        const tailnetUrl = `https://100.64.0.20:${port}`;
        const certSha = "2".repeat(64);
        const runningStatus = yield* parseTailscaleStatus(
          JSON.stringify({
            Version: "1.102.2",
            BackendState: "Running",
            TUN: true,
            Self: { ID: "nLaptop", UserID: 7, TailscaleIPs: ["100.64.0.10"] },
            Peer: {
              boxPeer: {
                ID: "nBox",
                UserID: 7,
                TailscaleIPs: ["100.64.0.20"],
                Online: true,
                Active: true,
                CurAddr: "192.168.1.50:41641",
              },
            },
          }),
        ).pipe(Effect.orDie);

        let warmed = false;
        let statusReads = 0;
        const loopbackHttp = yield* FetchHttpClient.layer.pipe(
          Layer.build,
          Effect.map((ctx) => Context.get(ctx, HttpClient.HttpClient)),
        );
        const pinnedDials: Array<string> = [];
        const rewriteTailnetClient = HttpClient.make((request) =>
          loopbackHttp.execute(
            request.url.startsWith(tailnetUrl)
              ? HttpClientRequest.setUrl(request, request.url.replace(tailnetUrl, b.url))
              : request,
          ),
        );

        const coldLocalMachine = Layer.mergeAll(
          Layer.succeed(PeerNetworkInterfaces, () => ({
            utun4: [
              {
                address: "100.64.0.10",
                netmask: "255.192.0.0",
                family: "IPv4",
                mac: "00:00:00:00:00:00",
                internal: false,
                cidr: "100.64.0.10/10",
              },
            ],
          })),
          Layer.succeed(
            TailscaleHost.TailscaleHost,
            TailscaleHost.TailscaleHost.of({
              inUse: Effect.succeed(true),
              snapshot: Effect.sync(() => (warmed ? runningStatus : null)),
              status: Effect.sync(() => {
                statusReads += 1;
                warmed = true;
                return runningStatus;
              }),
              freshStatus: Effect.succeed(runningStatus),
              currentLocalIpv4Addresses: () => new Set(["100.64.0.10"]),
              whois: () => Effect.die("unused"),
            }),
          ),
          Layer.succeed(
            PeerTailnetHttpClientFactory,
            PeerTailnetHttpClientFactory.of({
              clientForPinnedTailnet: (input) =>
                Effect.sync(() => {
                  pinnedDials.push(`${input.localAddress}|${input.certSha256}`);
                  return rewriteTailnetClient;
                }),
            }),
          ),
        );

        const a = yield* makeA(laptop, undefined, coldLocalMachine);
        const pairing = yield* b.auth.issuePairingCredential({
          access: "auto",
          purpose: "peer-link",
        });
        yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
        const highEpoch = PeerTailnetTlsServer.nextPeerTailnetRouteEpoch();
        yield* a.links.recordTailnetRoute!(
          box.environmentId,
          { nodeId: "nBox", url: tailnetUrl, certSha256: certSha, epoch: highEpoch },
          { epoch: highEpoch, sourceUrl: b.url },
        );

        // Simulate a fresh server startup with a cold snapshot before calling list().
        warmed = false;
        statusReads = 0;
        const [listed] = yield* a.links.list;
        expect(statusReads).toBe(1);
        expect(listed?.status).toBe("reachable");
        expect(pinnedDials).toContain(`100.64.0.10|${certSha}`);

        // Simulate a cold snapshot before calling resolve() as well.
        warmed = false;
        statusReads = 0;
        const resolved = yield* a.links.resolve(box.environmentId, {
          excludeUrls: new Set([b.url]),
        });
        expect(statusReads).toBe(1);
        expect(resolved.url).toBe(tailnetUrl);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "syncs rotated tailnet routes over slow (>2s) fallback links and retries promptly after transient sync failure",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const peerStatus = yield* parseTailscaleStatus(
          JSON.stringify({
            Version: "1.102.2",
            BackendState: "Running",
            TUN: true,
            Self: { ID: "nBox", UserID: 7, TailscaleIPs: ["100.64.0.20"] },
            Peer: {
              laptopPeer: {
                ID: "nLaptop",
                UserID: 7,
                TailscaleIPs: ["100.64.0.10"],
                Online: true,
              },
            },
          }),
        ).pipe(Effect.orDie);
        const testAddress = (yield* HttpServer.HttpServer).address;
        if (testAddress._tag === "UnixPathAddress") {
          return yield* Effect.die("expected TCP address");
        }
        const certSha = "3".repeat(64);
        const tlsEndpoint = PeerTailnetTlsServer.makePeerTailnetTlsEndpoint({
          port: testAddress.port,
          certSha256: certSha,
        });
        const peerMachine = Layer.mergeAll(
          Layer.effect(
            ServerConfig.ServerConfig,
            Effect.map(ServerConfig.ServerConfig, (config) => ({
              ...config,
              host: "127.0.0.1",
              port: testAddress.port,
              tailscaleDirectEnabled: true,
            })),
          ),
          Layer.succeed(PeerTailnetTlsServer.PeerTailnetTlsEndpoint, tlsEndpoint),
          Layer.succeed(PeerNetworkInterfaces, () => ({
            utun7: [
              {
                address: "100.64.0.20",
                netmask: "255.192.0.0",
                family: "IPv4",
                mac: "00:00:00:00:00:00",
                internal: false,
                cidr: "100.64.0.20/10",
              },
            ],
          })),
          Layer.succeed(
            TailscaleHost.TailscaleHost,
            TailscaleHost.TailscaleHost.of({
              inUse: Effect.succeed(true),
              status: Effect.succeed(peerStatus),
              freshStatus: Effect.succeed(peerStatus),
              snapshot: Effect.succeed(peerStatus),
              currentLocalIpv4Addresses: () => new Set(["100.64.0.20"]),
              whois: () => Effect.die("unused"),
            }),
          ),
        );

        const b = yield* servePeer(
          box,
          McpHttpServer.toolkitRegistration(ProbeToolkit, probeHandlers),
          Layer.empty,
          undefined,
          peerMachine,
        );
        const port = new URL(b.url).port;
        const expectedTailnetUrl = `https://100.64.0.20:${port}`;
        const localStatus = yield* parseTailscaleStatus(
          JSON.stringify({
            Version: "1.102.2",
            BackendState: "Running",
            TUN: true,
            Self: { ID: "nLaptop", UserID: 7, TailscaleIPs: ["100.64.0.10"] },
            Peer: {
              boxPeer: {
                ID: "nBox",
                UserID: 7,
                TailscaleIPs: ["100.64.0.20"],
                Online: true,
                Active: true,
                CurAddr: "192.168.1.50:41641",
              },
            },
          }),
        ).pipe(Effect.orDie);

        const loopbackHttp = yield* FetchHttpClient.layer.pipe(
          Layer.build,
          Effect.map((ctx) => Context.get(ctx, HttpClient.HttpClient)),
        );
        let routeSyncAttempts = 0;
        let failFirstRouteSync = true;
        const slowSyncStarted = yield* Deferred.make<void>();
        const interceptedHttp = HttpClient.make((request) => {
          if (request.url.endsWith("/api/peer-link/routes")) {
            routeSyncAttempts += 1;
            if (failFirstRouteSync) {
              failFirstRouteSync = false;
              return Effect.fail(new Error("transient relay hiccup") as unknown as never);
            }
            return Deferred.succeed(slowSyncStarted, undefined).pipe(
              Effect.andThen(Effect.sleep("3 seconds")),
              Effect.andThen(loopbackHttp.execute(request)),
            );
          }
          return loopbackHttp.execute(request);
        });
        const rewriteTailnetClient = HttpClient.make((request) =>
          loopbackHttp.execute(
            request.url.startsWith(expectedTailnetUrl)
              ? HttpClientRequest.setUrl(request, request.url.replace(expectedTailnetUrl, b.url))
              : request,
          ),
        );

        let localTailscaleRunning = false;
        const localStoppedStatus = yield* parseTailscaleStatus(
          JSON.stringify({
            Version: "1.102.2",
            BackendState: "Stopped",
            TUN: true,
            Self: { ID: "nLaptop", UserID: 7, TailscaleIPs: ["100.64.0.10"] },
            Peer: {},
          }),
        ).pipe(Effect.orDie);
        const localMachine = Layer.mergeAll(
          Layer.succeed(HttpClient.HttpClient, interceptedHttp),
          Layer.succeed(PeerNetworkInterfaces, () => ({
            utun4: [
              {
                address: "100.64.0.10",
                netmask: "255.192.0.0",
                family: "IPv4",
                mac: "00:00:00:00:00:00",
                internal: false,
                cidr: "100.64.0.10/10",
              },
            ],
          })),
          Layer.succeed(
            TailscaleHost.TailscaleHost,
            TailscaleHost.TailscaleHost.of({
              inUse: Effect.succeed(true),
              status: Effect.sync(() => (localTailscaleRunning ? localStatus : localStoppedStatus)),
              freshStatus: Effect.sync(() =>
                localTailscaleRunning ? localStatus : localStoppedStatus,
              ),
              snapshot: Effect.sync(() =>
                localTailscaleRunning ? localStatus : localStoppedStatus,
              ),
              currentLocalIpv4Addresses: () =>
                localTailscaleRunning ? new Set(["100.64.0.10"]) : new Set(),
              whois: () => Effect.die("unused"),
            }),
          ),
          Layer.succeed(
            PeerTailnetHttpClientFactory,
            PeerTailnetHttpClientFactory.of({
              clientForPinnedTailnet: () => Effect.succeed(rewriteTailnetClient),
            }),
          ),
        );

        const a = yield* makeA(laptop, undefined, localMachine);
        const pairing = yield* b.auth.issuePairingCredential({
          access: "auto",
          purpose: "peer-link",
        });
        // Link while local Tailscale is off so no tailnet route is stored yet.
        yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
        expect(routeSyncAttempts).toBe(0);

        // Turn Tailscale on: first list triggers background sync which fails transiently.
        localTailscaleRunning = true;
        yield* a.links.list;
        yield* a.links.awaitRouteSync!;
        expect(routeSyncAttempts).toBe(1);

        // Failure cooldown is 10s (not 60s), and the 3s slow response succeeds within the 8s timeout.
        yield* TestClock.adjust("11 seconds");
        yield* a.links.list;
        const waitSync = yield* a.links.awaitRouteSync!.pipe(Effect.forkChild);
        yield* Deferred.await(slowSyncStarted);
        yield* TestClock.adjust("3 seconds");
        yield* Fiber.join(waitSync);
        expect(routeSyncAttempts).toBe(2);

        const resolved = yield* a.links.resolve(box.environmentId, {
          excludeUrls: new Set([b.url]),
        });
        expect(resolved.url).toBe(expectedTailnetUrl);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
