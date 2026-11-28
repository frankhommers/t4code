import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  connectionRouteAddress,
  connectionRouteId,
  connectionRouteKind,
  connectionRouteLabelText,
  connectionRoutes,
  connectionRouteTransport,
  relayTransportKind,
} from "@t3tools/client-runtime/connection";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { AuthAccessWriteScope, resolveEnvironmentMachineKind } from "@t3tools/contracts";
import { useFocusEffect } from "@react-navigation/native";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { useMessages } from "gt-react-native";
import { useCallback, useContext } from "react";
import { AppState } from "react-native";

import { useNowMinuteMs } from "../../../lib/clock";
import { useEnvironments } from "../../../state/environments";
import {
  peerLinkEnvironment,
  peerLinkListsAtom,
  usePeerLinkHosts,
} from "../../../state/peerLinks";
import { preparedConnectionsAtom, useEnvironmentsWithScope } from "../../../state/session";
import { resolveCloudPublicConfig } from "../../cloud/publicConfig";
import { useConnectionController, type RelayEnvironmentView } from "../useConnectionController";
import {
  buildMobileEnvironmentMapModel,
  type MobileEnvironmentMapModel,
  type MobileMapHostInput,
  type MobileMapOfferedHost,
} from "./mobileEnvironmentsMap.logic";

export function useMobileEnvironmentMap(): {
  readonly model: MobileEnvironmentMapModel;
  readonly refreshLinks: () => void;
  readonly connectOffered: (environmentId: MobileMapOfferedHost["environmentId"]) => void;
  readonly offeredViewsById: ReadonlyMap<string, RelayEnvironmentView>;
} {
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const { environments } = useEnvironments();
  const peerHosts = usePeerLinkHosts();
  const controller = useConnectionController();
  const nowMinuteMs = useNowMinuteMs();

  const envIdsKey = environments.map((environment) => environment.environmentId).join("\n");
  const peerHostIdsKey = peerHosts.map((host) => host.environmentId).join("\n");

  const prepared = useAtomValue(preparedConnectionsAtom(envIdsKey));
  const peerLists = useAtomValue(peerLinkListsAtom(peerHostIdsKey));
  const writable = useEnvironmentsWithScope(environments, AuthAccessWriteScope);

  const refreshLinks = useCallback(() => {
    for (const host of peerHosts) {
      const atom = peerLinkEnvironment.list({ environmentId: host.environmentId, input: {} });
      if (!registry.get(atom).waiting) {
        registry.refresh(atom);
      }
    }
  }, [peerHosts, registry]);

  useFocusEffect(
    useCallback(() => {
      refreshLinks();
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") refreshLinks();
      });
      return () => subscription.remove();
    }, [refreshLinks]),
  );

  const peerListByHost = new Map(
    peerHosts.map((host, index) => [host.environmentId, peerLists[index]] as const),
  );
  const relayUrl = resolveCloudPublicConfig().relay.url;
  const relayKind = relayTransportKind(relayUrl, null);

  const hostInputs: MobileMapHostInput[] = environments.map((environment, index) => {
    const connected = environment.connection.phase === "connected";
    const active = connected ? Option.getOrNull(prepared[index] ?? Option.none()) : null;
    const listResult = peerListByHost.get(environment.environmentId);
    const outgoingLinks =
      listResult !== undefined && listResult._tag === "Success" ? listResult.value.links : [];
    const offersLinks = offersLinkedEnvironments(environment.serverConfig);

    return {
      environmentId: environment.environmentId,
      label: environment.label,
      systemLabel: environment.serverConfig?.environment.label ?? environment.entry.target.label,
      machine: resolveEnvironmentMachineKind(environment.serverConfig),
      phase: environment.connection.phase,
      enabled: environment.entry.enabled,
      isRelayManaged: environment.relayManaged,
      serverVersion: environment.serverConfig?.environment.serverVersion ?? null,
      routes: connectionRoutes(environment.entry).map((route) => ({
        id: connectionRouteId(route.target),
        kind: connectionRouteKind(route),
        transport: connectionRouteTransport(route, relayKind),
        label: connectionRouteLabelText(route, m),
        address: connectionRouteAddress(route),
      })),
      activeRouteId: active === null ? null : connectionRouteId(active.target),
      refusedRouteIds: environment.refusedRouteIds,
      canLink: connected && offersLinks && writable.has(environment.environmentId),
      outgoingLinks,
    };
  });

  const offeredViewsById = new Map(
    controller.availableRelayEnvironments.map(
      (entry) => [entry.environment.environmentId, entry] as const,
    ),
  );
  const offered: MobileMapOfferedHost[] = controller.availableRelayEnvironments.map((entry) => ({
    environmentId: entry.environment.environmentId,
    label: entry.environment.label,
    machine: resolveEnvironmentMachineKind(
      entry.status?.descriptor === undefined ? null : { environment: entry.status.descriptor },
    ),
    availability: entry.availability,
  }));

  const model = buildMobileEnvironmentMapModel({
    hosts: hostInputs,
    offered,
    now: DateTime.makeUnsafe(nowMinuteMs),
  });

  const connectOffered = (environmentId: MobileMapOfferedHost["environmentId"]) => {
    const entry = offeredViewsById.get(environmentId);
    if (entry) {
      void controller.connectRelayEnvironment(entry.environment);
    }
  };

  return {
    model,
    refreshLinks,
    connectOffered,
    offeredViewsById,
  };
}
