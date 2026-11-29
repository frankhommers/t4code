import {
  EnvironmentHttpApi,
  EnvironmentHttpForbiddenError,
  EnvironmentHttpInternalServerError,
  EnvironmentHttpUnauthorizedError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TailscaleHost from "../tailscale/TailscaleHost.ts";
import * as PeerClientPairing from "./PeerClientPairing.ts";
import * as PeerTailnetTlsServer from "./PeerTailnetTlsServer.ts";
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
    const tlsEndpoint = yield* Effect.serviceOption(PeerTailnetTlsServer.PeerTailnetTlsEndpoint);
    const tailscaleHost = yield* Effect.serviceOption(TailscaleHost.TailscaleHost);
    const readInterfaces = yield* PeerNetworkInterfaces;
    const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const stateDir = Option.isSome(serverConfig) ? serverConfig.value.stateDir : undefined;
    const disabledEpoch = Option.isNone(tlsEndpoint)
      ? PeerTailnetTlsServer.tryNextPeerTailnetRouteEpoch(stateDir)
      : undefined;

    const authenticatePeerLink = Effect.fnUntraced(function* (
      request: HttpServerRequest.HttpServerRequest,
      options?: { readonly renew?: boolean },
    ) {
      // A browser never holds a link's token; refuse one before reading credentials, as `/mcp` does.
      if (request.headers.origin !== undefined) {
        return yield* new EnvironmentHttpForbiddenError({
          message: "This route does not accept browser requests.",
        });
      }
      return yield* auth.authenticateMcpClient(request, options).pipe(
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
          // Route discovery is read-only and must not renew the remote peer-link expiry out of sync.
          const caller = yield* authenticatePeerLink(request, { renew: false });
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
          const resolved = yield* resolveSelfPeerTailnetRoute({
            tlsEndpoint,
            tailscaleHost,
            readInterfaces,
            allowStatusRead: true,
            ...(disabledEpoch === undefined ? {} : { disabledEpoch }),
            ...(stateDir === undefined ? {} : { stateDir }),
          });
          if (Option.isNone(resolved)) {
            return { tailnet: null, known: false };
          }
          return {
            tailnet: resolved.value.route,
            known: true,
            epoch: resolved.value.epoch,
          };
        }),
      );
  }),
);
