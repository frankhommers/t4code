import { T, useGT, useMessages } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import {
  AVAILABLE_CONNECTION_STATE,
  type ConnectionDiagnosis,
  connectionDiagnosisText,
  connectionRoutes,
  environmentTailscaleNotice,
  hasRelayRoute,
  presentConnectionDiagnosis,
  type EnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import { managedRelayAuthLoadStateAtom } from "@t3tools/client-runtime/relay";
import { type EnvironmentId, resolveEnvironmentLabel } from "@t3tools/contracts";
import Constants from "expo-constants";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { View } from "react-native";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { environmentCatalog } from "../../connection/catalog";
import { retryMobileClerkLoad } from "../cloud/clerkLoadRecovery";
import { cn } from "../../lib/cn";
import { useNowMinuteMs } from "../../lib/clock";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { relayEnvironmentDiscovery } from "../../state/relay";

const HOP_MARK = { ok: "✓", failed: "✕", unchecked: "–" } as const;

/** Same model as the web Settings row; null while connected, off, or not failed. */
export function useConnectionDiagnosis(
  environmentId: EnvironmentId,
  presentation: EnvironmentPresentation | null,
) {
  const messages = useMessages();
  const state = AsyncResult.getOrElse(
    useAtomValue(environmentCatalog.stateAtom(environmentId)),
    () => AVAILABLE_CONNECTION_STATE,
  );
  const relayStatus = useAtomValue(relayEnvironmentDiscovery.stateValueAtom).environments.get(
    environmentId,
  )?.status;
  if (presentation === null || !presentation.entry.enabled) return { diagnosis: null, state };
  const phase = presentation.connection.phase;
  if (phase === "connected" || phase === "unsupported") return { diagnosis: null, state };
  const relayOnly =
    connectionRoutes(presentation.entry).length === 1 && hasRelayRoute(presentation.entry);
  const diagnosis = presentConnectionDiagnosis(
    {
      hostLabel: resolveEnvironmentLabel(
        presentation.serverConfig,
        presentation.entry.target.label,
      ),
      state,
      via: relayOnly ? "relay" : "direct",
      relayStatus: hasRelayRoute(presentation.entry)
        ? Option.getOrNull(relayStatus ?? Option.none())
        : null,
      clientVersion: Constants.expoConfig?.version,
      serverVersion: presentation.serverConfig?.environment.serverVersion,
      hostTailscale: presentation.serverConfig?.tailscale,
    },
    messages,
  );
  return { diagnosis, state };
}

/** The host's last reported Tailscale problem, for its row while no connection has failed. */
export function HostTailscaleNotice(props: { readonly presentation: EnvironmentPresentation }) {
  return props.presentation.serverConfig?.tailscale?.issues.length ? (
    <HostTailscaleNoticeLines presentation={props.presentation} />
  ) : null;
}

// Ticks once a minute, and only for hosts with a Tailscale issue, so ages and expiry stay current.
function HostTailscaleNoticeLines(props: { readonly presentation: EnvironmentPresentation }) {
  const messages = useMessages();
  const now = useNowMinuteMs();
  const notice = environmentTailscaleNotice(
    {
      hostLabel: resolveEnvironmentLabel(
        props.presentation.serverConfig,
        props.presentation.entry.target.label,
      ),
      entry: props.presentation.entry,
      serverConfig: props.presentation.serverConfig,
      now,
    },
    messages,
  );
  if (notice === null) return null;
  return (
    <>
      <Text className="text-xs text-warning-foreground">{notice.headline}</Text>
      <Text className="text-xs text-foreground-muted">{notice.fix}</Text>
    </>
  );
}

export function ConnectionDiagnosisDetails(props: {
  readonly hostLabel: string;
  readonly diagnosis: ConnectionDiagnosis;
}) {
  const gt = useGT();
  const authLoadState = useAtomValue(managedRelayAuthLoadStateAtom);
  const { diagnosis } = props;
  const { moreInfoUrl } = diagnosis;
  return (
    <View className="gap-3">
      <View className="gap-0.5">
        {diagnosis.hops.map((hop) => (
          <Text
            key={hop.hop}
            className={cn(
              "text-sm",
              hop.result === "failed" ? "text-danger-foreground" : "text-foreground-muted",
            )}
          >
            {hop.result === "failed"
              ? gt("{mark}  {hop} · Failed", { mark: HOP_MARK[hop.result], hop: hop.label })
              : hop.result === "unchecked"
                ? gt("{mark}  {hop} · Not checked", { mark: HOP_MARK[hop.result], hop: hop.label })
                : `${HOP_MARK[hop.result]}  ${hop.label}`}
          </Text>
        ))}
      </View>
      <View className="gap-0.5">
        <Text className="text-sm font-t3-bold text-foreground">
          <T>What to try</T>
        </Text>
        {diagnosis.steps.map((step, index) => (
          <Text key={step} className="text-sm text-foreground-muted">
            {`${index + 1}. ${step}`}
          </Text>
        ))}
        {diagnosis.policySnippet ? (
          <Text selectable className="mt-1 font-mono text-xs text-foreground">
            {diagnosis.policySnippet}
          </Text>
        ) : null}
      </View>
      <Text selectable className="font-mono text-xs text-foreground-muted">
        {diagnosis.facts.map(([label, value]) => `${label}: ${value}`).join("\n")}
      </Text>
      {authLoadState === "error" ? (
        <Button
          label={gt("Retry T4 Connect")}
          icon="arrow.clockwise"
          onPress={() => {
            void retryMobileClerkLoad();
          }}
        />
      ) : null}
      <Button
        label={gt("Copy diagnostics")}
        icon="doc.on.doc"
        onPress={() => {
          copyTextWithHaptic(connectionDiagnosisText(props.hostLabel, diagnosis), {
            target: "connection-diagnostics",
          });
        }}
      />
      {moreInfoUrl ? (
        <Button
          label={gt("More info")}
          icon="safari"
          tone="secondary"
          onPress={() => void tryOpenExternalUrl(moreInfoUrl)}
        />
      ) : null}
    </View>
  );
}
