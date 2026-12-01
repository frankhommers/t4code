import {
  type EnvironmentId,
  OrchestratorMcpFailure,
  type PeerLinkError,
  type ProviderInteractionMode,
  type OrchestrationV2LinkedSender,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { noRedirectHttpClient, parseTailnetRouteHeader } from "./tailnetRoute.ts";

/** The only MCP protocol version a T3 Code `/mcp` registers. */
const PROTOCOL_VERSION = "2025-06-18";

/** A title can be any length; the header carrying it stays well under HTTP header limits. */
const SENDER_TITLE_MAX_LENGTH = 200;

const UNUSED_BODY_DRAIN_TIMEOUT = Duration.millis(500);

const drainResponseBody = (response: HttpClientResponse.HttpClientResponse) =>
  response.text.pipe(Effect.timeoutOption(UNUSED_BODY_DRAIN_TIMEOUT), Effect.ignore);

/** The limits a call carries to the peer: the calling agent's modes here. */
export interface PeerCallLimits {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

/**
 * Calls a linked environment's T3 MCP tools as this environment's outside
 * agent. Each call carries the calling agent's limits in `T3-Mode-Limit`, so
 * the peer enforces the narrower of those and the link's own access.
 */
export class PeerMcpClient extends Context.Service<
  PeerMcpClient,
  {
    /** Calls `tool` on the peer and decodes its structured result with `success`. */
    readonly call: <S extends Schema.Decoder<unknown>>(input: {
      readonly environmentId: EnvironmentId;
      readonly tool: string;
      readonly arguments: Record<string, unknown>;
      readonly limits: PeerCallLimits;
      /** The thread here the call is made for, sent as `T3-Sender-Thread`. */
      readonly sender?: OrchestrationV2LinkedSender;
      readonly success: S;
    }) => Effect.Effect<S["Type"], OrchestratorMcpFailure>;
  }
>()("t3/peer/PeerMcpClient") {}

const ToolCallResponse = Schema.Struct({
  result: Schema.optional(
    Schema.Struct({
      content: Schema.Array(
        Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) }),
      ),
      structuredContent: Schema.optional(Schema.Unknown),
      isError: Schema.optional(Schema.Boolean),
    }),
  ),
  error: Schema.optional(Schema.Struct({ code: Schema.Number, message: Schema.String })),
});
const decodeToolCallResponse = Schema.decodeUnknownEffect(Schema.fromJsonString(ToolCallResponse));
const decodeFailure = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ code: OrchestratorMcpFailure.fields.code, message: Schema.String }),
  ),
);

const NOTHING_SENT =
  "The call did not run there. Retry once in a moment; if it fails again, tell the user instead of retrying.";
const OUTCOME_UNKNOWN =
  "The call may still have run there. Retry a read once. Do not repeat a send or launch unless reading there shows it did not arrive; if you cannot tell, tell the user the outcome is unknown.";

/**
 * A lost transport, as the agent that asked hears it: what kind of failure it
 * was, whether the call can have run there, and whether to retry. All stay
 * `orchestration_error`, which `RemoteDelegation` already follows again.
 */
export const transportFailure = {
  /** No address answered as this peer, so the token never left. */
  unreachable: (didNotAnswer: string) =>
    new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: `${didNotAnswer} It may be offline or asleep, or its address may have changed, and the call did not run there. Stop calls to this environment for now, including reads and sends. Tell the user it is unreachable and try again later.`,
    }),
  /** The peer answered the reachability check, then no session started. */
  sessionNotStarted: new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: `The linked environment answered a reachability check, then did not start a session. It may be waking up or restarting. ${NOTHING_SENT}`,
  }),
  requestNotSent: new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: `The connection to the linked environment failed before the tool request was sent. ${NOTHING_SENT}`,
  }),
  /** The tool request left and no reply came back. */
  replyLost: new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: `The connection to the linked environment dropped before its reply arrived. ${OUTCOME_UNKNOWN}`,
  }),
  /** A 5xx is mostly a tunnel or proxy speaking for a peer behind it, such as Cloudflare's 524. */
  gateway: (status: number, toolRequestSent: boolean) =>
    new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: `The linked environment's address answered HTTP ${status} instead of T4 Code. That is usually a tunnel or proxy in front of it reporting that T4 Code there is down, restarting, or took too long. ${toolRequestSent ? OUTCOME_UNKNOWN : NOTHING_SENT}`,
    }),
};

/** The handshake's own transport failure, kept apart from one after the tool request left. */
class PeerSessionNotStarted extends Schema.TaggedError<PeerSessionNotStarted>()(
  "PeerSessionNotStarted",
  { cause: Schema.Defect() },
) {}

/** A 5xx from the peer's address, which says nothing lasting about the link. */
class PeerGatewayError extends Schema.TaggedError<PeerGatewayError>()("PeerGatewayError", {
  status: Schema.Number,
  toolRequestSent: Schema.Boolean,
}) {}

/** A peer link problem, as the agent that asked hears it. */
const fromLinkError = (error: PeerLinkError) =>
  error.reason === "unreachable"
    ? transportFailure.unreachable(error.message)
    : new OrchestratorMcpFailure({
        code:
          error.reason === "unknown_link"
            ? "invalid_request"
            : error.reason === "expired" || error.reason === "incompatible"
              ? "capability_denied"
              : "orchestration_error",
        message: error.message,
      });

/** Not final, so a task already running there resumes once the beta is on there again. */
const linkedEnvironmentsOffThere = new OrchestratorMcpFailure({
  code: "orchestration_error",
  message:
    "The linked environment has Linked environments turned off. Turn it on in its Settings → Labs.",
});

/** The body of an MCP response: JSON, or a single server-sent event carrying JSON. */
const responseJson = (contentType: string | undefined, text: string) =>
  contentType?.includes("text/event-stream") === true
    ? text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice("data:".length).trim())
        .join("")
    : text;

/** Socket/TLS errors proving no HTTP request bytes reached the peer. */
const PRE_CONNECT_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "EADDRNOTAVAIL",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ERR_T4_TLS_PIN_MISMATCH",
  "ERR_T4_TAILNET_HANDSHAKE_TIMEOUT",
  "ERR_T4_TAILNET_HANDSHAKE_LIMIT",
  "ERR_T4_TAILNET_AGENT_CLOSED",
]);

const isPreConnectTransportError = (error: unknown): boolean => {
  if (!HttpClientError.isHttpClientError(error) || error.reason._tag !== "TransportError") {
    return false;
  }
  let current: unknown = error.reason.cause;
  for (let depth = 0; depth < 6 && Predicate.isObject(current); depth++) {
    if (
      Predicate.hasProperty(current, "code") &&
      typeof current.code === "string" &&
      PRE_CONNECT_ERROR_CODES.has(current.code)
    ) {
      return true;
    }
    current = Predicate.hasProperty(current, "cause") ? current.cause : undefined;
  }
  return false;
};

const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const httpClient = noRedirectHttpClient(yield* HttpClient.HttpClient);
  // One MCP session per peer and address, reused across calls. The peer keeps
  // sessions in memory, so a restart there answers 404 and we start a new one.
  const sessions = yield* Ref.make<ReadonlyMap<string, string>>(new Map());

  const post = (
    resolved: PeerLinks.ResolvedPeerLink,
    body: unknown,
    headers: Record<string, string>,
  ) =>
    (resolved.httpClient ?? httpClient).execute(
      HttpClientRequest.post(`${resolved.url}/mcp`).pipe(
        HttpClientRequest.setHeaders({
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${resolved.token}`,
          ...headers,
        }),
        HttpClientRequest.setBody(HttpBody.text(JSON.stringify(body), "application/json")),
      ),
    );

  // A peer that renews a used link says when it now ends, and may advertise its Tailscale route.
  const recordLinkHeaders = Effect.fn("PeerMcpClient.recordLinkHeaders")(function* (
    resolved: PeerLinks.ResolvedPeerLink,
    headers: Readonly<Record<string, string>>,
  ) {
    const { link } = resolved;
    const renewed = Option.filter(
      Option.flatMap(
        Option.fromNullishOr(headers[McpInvocationContext.LINK_EXPIRES_AT_HEADER]),
        DateTime.make,
      ),
      (expiresAt) => !DateTime.Equivalence(expiresAt, link.expiresAt),
    );
    if (Option.isSome(renewed)) {
      yield* links.recordExpiry(link.environmentId, renewed.value);
    }
    const parsedRoute = parseTailnetRouteHeader(
      headers[McpInvocationContext.LINK_TAILNET_ROUTE_HEADER],
    );
    if (parsedRoute !== null && links.recordTailnetRoute !== undefined) {
      yield* links.recordTailnetRoute(
        link.environmentId,
        parsedRoute.kind === "clear" ? null : parsedRoute.route,
        {
          secretName: resolved.secretName,
          epoch: parsedRoute.epoch,
          sourceUrl: resolved.url,
        },
      );
    }
  });

  const openSession = Effect.fn("PeerMcpClient.openSession")(
    function* (resolved: PeerLinks.ResolvedPeerLink, limitHeader: Record<string, string>) {
      const initialized = yield* post(
        resolved,
        {
          jsonrpc: "2.0",
          id: 0,
          method: "initialize",
          params: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: "t3code-peer", version: "1" },
          },
        },
        limitHeader,
      );
      // Drain unused response bodies so pooled Node keep-alive sockets are always released cleanly.
      yield* drainResponseBody(initialized);
      const sessionId = initialized.headers["mcp-session-id"];
      if (initialized.status === 403) return yield* linkedEnvironmentsOffThere;
      if (initialized.status >= 500) {
        return yield* new PeerGatewayError({ status: initialized.status, toolRequestSent: false });
      }
      if (initialized.status !== 200 || sessionId === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: initialized.status === 401 ? "capability_denied" : "orchestration_error",
          message:
            initialized.status === 401
              ? "The linked environment no longer accepts this link. It may have been revoked there; link it again."
              : `The linked environment refused to start an MCP session (HTTP ${initialized.status}).`,
        });
      }
      yield* recordLinkHeaders(resolved, initialized.headers);
      const notified = yield* post(
        resolved,
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { ...limitHeader, "mcp-session-id": sessionId, "mcp-protocol-version": PROTOCOL_VERSION },
      );
      yield* drainResponseBody(notified);
      if (notified.status >= 500) {
        return yield* new PeerGatewayError({ status: notified.status, toolRequestSent: false });
      }
      return sessionId;
    },
    // Only the handshake is bounded: a forwarded tool call may wait for minutes.
    (effect, { url }) =>
      effect.pipe(
        Effect.timeout(PeerLinks.probeTimeout(url)),
        Effect.catchTags({
          HttpClientError: (cause) => Effect.fail(new PeerSessionNotStarted({ cause })),
          TimeoutError: (cause) => Effect.fail(new PeerSessionNotStarted({ cause })),
        }),
      ),
  );

  const call: PeerMcpClient["Service"]["call"] = Effect.fn("PeerMcpClient.call")(
    function* (input) {
      let resolved = yield* links.resolve(input.environmentId);
      const limitHeader = {
        [McpInvocationContext.MODE_LIMIT_HEADER]: `${input.limits.runtimeMode}/${input.limits.interactionMode}`,
      };
      const senderHeader =
        input.sender === undefined
          ? {}
          : {
              [McpInvocationContext.SENDER_THREAD_HEADER]: [
                input.sender.environmentId,
                input.sender.threadId,
                // Whole code points, so a cut never leaves half an emoji for encodeURIComponent.
                Array.from(input.sender.title).slice(0, SENDER_TITLE_MAX_LENGTH).join(""),
              ]
                // encodeURIComponent throws on an unpaired surrogate, which a title can hold.
                .map((part) => encodeURIComponent(part.toWellFormed()))
                .join("/"),
            };
      const sessionKeyFor = (target: PeerLinks.ResolvedPeerLink) =>
        `${input.environmentId} ${target.url}`;
      const callOnce = (target: PeerLinks.ResolvedPeerLink, sessionId: string) =>
        post(
          target,
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: input.tool, arguments: input.arguments },
          },
          {
            ...limitHeader,
            ...senderHeader,
            "mcp-session-id": sessionId,
            "mcp-protocol-version": PROTOCOL_VERSION,
          },
        );
      const ensureSession = Effect.fn("PeerMcpClient.ensureSession")(function* (
        target: PeerLinks.ResolvedPeerLink,
      ) {
        const key = sessionKeyFor(target);
        const existing = (yield* Ref.get(sessions)).get(key);
        if (existing !== undefined) return existing;
        const opened = yield* openSession(target, limitHeader);
        // The initialized session outlives a tool request, including a long wait or cancellation.
        yield* Ref.update(sessions, (current) => new Map(current).set(key, opened));
        return opened;
      });

      const resolveFallback = Effect.fn("PeerMcpClient.resolveFallback")(function* (
        failed: PeerLinks.ResolvedPeerLink,
      ) {
        if (links.recordRouteFailure !== undefined) {
          yield* links.recordRouteFailure(input.environmentId, failed.url);
        }
        if (failed.hasAlternateUrls !== true) return Option.none<PeerLinks.ResolvedPeerLink>();
        return yield* links
          .resolve(input.environmentId, { excludeUrls: new Set([failed.url]) })
          .pipe(Effect.option);
      });

      let sessionId = yield* ensureSession(resolved).pipe(
        Effect.catchIf(
          (error) => error._tag === "PeerSessionNotStarted" && resolved.hasAlternateUrls === true,
          (error) =>
            Effect.gen(function* () {
              const fallback = yield* resolveFallback(resolved);
              if (Option.isNone(fallback)) return yield* error;
              resolved = fallback.value;
              return yield* ensureSession(resolved);
            }),
        ),
      );
      let response = yield* callOnce(resolved, sessionId).pipe(
        Effect.catchIf(
          (error) => isPreConnectTransportError(error) && resolved.hasAlternateUrls === true,
          (error) =>
            Effect.gen(function* () {
              const failedKey = sessionKeyFor(resolved);
              yield* Ref.update(sessions, (current) => {
                const next = new Map(current);
                next.delete(failedKey);
                return next;
              });
              const fallback = yield* resolveFallback(resolved);
              if (Option.isNone(fallback)) return yield* error;
              resolved = fallback.value;
              sessionId = yield* ensureSession(resolved);
              return yield* callOnce(resolved, sessionId);
            }),
        ),
      );
      if (response.status === 404) {
        yield* drainResponseBody(response);
        const renewed = yield* openSession(resolved, limitHeader);
        yield* Ref.update(sessions, (current) =>
          new Map(current).set(sessionKeyFor(resolved), renewed),
        );
        response = yield* callOnce(resolved, renewed);
      }
      if (response.status === 401) {
        yield* drainResponseBody(response);
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message:
            "The linked environment no longer accepts this link. It may have been revoked there; link it again.",
        });
      }
      if (response.status === 403) {
        yield* drainResponseBody(response);
        return yield* linkedEnvironmentsOffThere;
      }
      if (response.status >= 500) {
        yield* drainResponseBody(response);
        return yield* new PeerGatewayError({ status: response.status, toolRequestSent: true });
      }
      if (response.status !== 200) {
        yield* drainResponseBody(response);
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: `The linked environment answered HTTP ${response.status}.`,
        });
      }
      yield* recordLinkHeaders(resolved, response.headers);
      const body = yield* decodeToolCallResponse(
        responseJson(response.headers["content-type"], yield* response.text),
      ).pipe(
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message: "The linked environment answered in an unexpected shape.",
            }),
        ),
      );
      if (body.error !== undefined) {
        return Result.fail(
          new OrchestratorMcpFailure({ code: "invalid_request", message: body.error.message }),
        );
      }
      if (body.result === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "The linked environment returned no result.",
        });
      }
      const text = body.result.content.map((part) => part.text ?? "").join("");
      if (body.result.isError === true) {
        // A refusal keeps the peer's own code, so the agent sees why it was refused.
        const refused = decodeFailure(text);
        return Result.fail(
          refused._tag === "Some"
            ? new OrchestratorMcpFailure({
                code: refused.value.code,
                message: refused.value.message,
              })
            : new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: text || "The linked environment refused the call.",
              }),
        );
      }
      const success = Schema.fromJsonString(input.success);
      return yield* Schema.decodeEffect(success)(text).pipe(
        Effect.map(Result.succeed),
        Effect.mapError(
          () =>
            new OrchestratorMcpFailure({
              code: "orchestration_error",
              message:
                "The linked environment's answer did not match this version. Update both environments.",
            }),
        ),
      );
    },
    (effect, input) =>
      effect.pipe(
        Effect.tapError((error) =>
          // Listing checks again whether the peer answers, so a stored
          // "did not answer" would only outlast the peer waking up.
          error._tag === "HttpClientError" ||
          error._tag === "PeerSessionNotStarted" ||
          error._tag === "PeerGatewayError" ||
          (error._tag === "PeerLinkError" && error.reason === "unreachable")
            ? Effect.void
            : links.recordOutcome(input.environmentId, { error: error.message }),
        ),
        // A refusal is still an answer: the link works, so only this call fails.
        Effect.tap(() => links.recordOutcome(input.environmentId, { error: null })),
        Effect.catchTags({
          PeerLinkError: (error) => Effect.fail(fromLinkError(error)),
          PeerSessionNotStarted: () => Effect.fail(transportFailure.sessionNotStarted),
          PeerGatewayError: (error) =>
            Effect.fail(transportFailure.gateway(error.status, error.toolRequestSent)),
          HttpClientError: (error) =>
            Effect.fail(
              isPreConnectTransportError(error)
                ? transportFailure.requestNotSent
                : transportFailure.replyLost,
            ),
        }),
        Effect.flatMap(Effect.fromResult),
      ),
  );

  return PeerMcpClient.of({ call });
});

export const layer = Layer.effect(PeerMcpClient, make);
