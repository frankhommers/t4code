import {
  EnvironmentHttpApi,
  EnvironmentHttpForbiddenError,
  EnvironmentHttpInternalServerError,
  EnvironmentHttpUnauthorizedError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TailscaleHost from "../tailscale/TailscaleHost.ts";
import * as PeerClientPairing from "./PeerClientPairing.ts";
import { PeerNetworkInterfaces, resolveSelfPeerTailnetRoute } from "./tailnetRoute.ts";

// The response is a credential or private network route.
const noStore = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(
    HttpServerResponse.setHeaders(response, { "cache-control": "no-store", pragma: "no-cache" }),
  ),
);

/**
 * A link session is accepted on `/mcp` and here, nowhere else. This is a route and not an MCP
 * tool so that no agent's tool list can hold it: thread credentials never authenticate here.
 */
export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "peerLink",
  Effect.fnUntraced(function* (handlers) {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const issuer = yield* PeerClientPairing.PeerClientPairingIssuer;
    const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const tailscaleHost = yield* Effect.serviceOption(TailscaleHost.TailscaleHost);
    const httpServer = yield* Effect.serviceOption(HttpServer.HttpServer);
    const readInterfaces = yield* PeerNetworkInterfaces;
    const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);

    const authenticatePeerLink = Effect.fnUntraced(function* (
      request: HttpServerRequest.HttpServerRequest,
    ) {
      // A browser never holds a link's token; refuse one before reading credentials, as `/mcp` does.
      if (request.headers.origin !== undefined) {
        return yield* new EnvironmentHttpForbiddenError({
          message: "This route does not accept browser requests.",
        });
      }
      return yield* auth.authenticateMcpClient(request).pipe(
        Effect.mapError((error) =>
          EnvironmentAuth.isServerAuthCredentialError(error)
            ? new EnvironmentHttpUnauthorizedError({
                message: "Only a linked environment's session is accepted here.",
              })
            : new EnvironmentHttpInternalServerError({
                message: "The session could not be checked.",
              }),
        ),
      );
    });

    return handlers
      .handle(
        "clientPairing",
        Effect.fn("environment.peerLink.clientPairing")(function* (args) {
          const request = yield* HttpServerRequest.HttpServerRequest;
          yield* noStore;
          const caller = yield* authenticatePeerLink(request);
          return yield* issuer.issue(caller, args.payload).pipe(
            Effect.catchTags({
              PeerClientPairingRefused: (error) =>
                Effect.fail(new EnvironmentHttpForbiddenError({ message: error.message })),
            }),
            Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (cause) =>
              Effect.logError("Could not mint a client pairing for a linked environment.", {
                cause,
              }).pipe(
                Effect.andThen(
                  Effect.fail(
                    new EnvironmentHttpInternalServerError({
                      message: "The pairing could not be created.",
                    }),
                  ),
                ),
              ),
            ),
          );
        }),
      )
      .handle(
        "routes",
        Effect.fn("environment.peerLink.routes")(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          yield* noStore;
          const caller = yield* authenticatePeerLink(request);
          if (!caller.peerLink) {
            return yield* new EnvironmentHttpForbiddenError({
              message: "Only a linked environment's session is accepted here.",
            });
          }
          if (Option.isSome(serverSettings)) {
            const linksEnabled = yield* serverSettings.value.getSettings.pipe(
              Effect.map((current) => current.linkedEnvironmentsEnabled),
              Effect.orElseSucceed(() => false),
            );
            if (!linksEnabled) {
              return yield* new EnvironmentHttpForbiddenError({
                message: "Linked environments are turned off here.",
              });
            }
          }
          if (Option.isNone(serverConfig)) {
            return { tailnet: null };
          }
          const resolved = yield* resolveSelfPeerTailnetRoute({
            config: serverConfig.value,
            tailscaleHost,
            httpServer,
            readInterfaces,
            allowStatusRead: true,
          });
          return { tailnet: Option.getOrNull(resolved) };
        }),
      );
  }),
);
