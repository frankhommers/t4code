import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { hasSavedBearerRoute, hostFreezeNotice } from "@t3tools/client-runtime/connection";
import { managedUpdatesDenial } from "@t3tools/client-runtime/contract-labels";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { serverUpdateFailureText } from "@t3tools/client-runtime/state/server";
import { useAtom, useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  ENVIRONMENT_MACHINE_KINDS,
  isEnvironmentMachineKind,
  resolveEnvironmentMachineKind,
  type EnvironmentId,
  type EnvironmentMachineKind,
  type ServerProvider,
} from "@t3tools/contracts";
import { sessionPermissionsUnavailableMessage } from "@t3tools/shared/authScopeOptions";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import { AsyncResult } from "effect/reactivity";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import {
  ENVIRONMENT_MACHINE_KIND_LABELS,
  ENVIRONMENT_MACHINE_SYMBOLS,
  EnvironmentMachineSymbol,
} from "../../components/EnvironmentMachineSymbol";
import { ProviderIcon } from "../../components/ProviderIcon";
import { StatusPill } from "../../components/StatusPill";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { m, type MessageResolver } from "../../i18n/messages";
import { cn } from "../../lib/cn";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import type { ConnectedEnvironmentSummary } from "../../state/remote-runtime-types";
import { serverEnvironment } from "../../state/server";
import {
  environmentSession,
  readEnvironmentScope,
  useEnvironmentScope,
} from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useRemoteConnections } from "../../state/use-remote-environment-registry";
import {
  ConnectionDiagnosisDetails,
  HostTailscaleNotice,
  useConnectionDiagnosis,
} from "../connection/ConnectionDiagnosisDetails";
import { ConnectionFormField } from "../connection/ConnectionFormField";
import { ConnectionStatusDot } from "../connection/ConnectionStatusDot";
import { ConnectionTraceId } from "../connection/ConnectionTraceId";
import { TailnetDevicesSection } from "../connection/TailnetDevicesSection";
import { connectionTone } from "../connection/connectionTone";
import { environmentStatusText } from "../connection/environmentStatusText";
import { EnvironmentRoutesSection } from "./EnvironmentRoutesSection";
import { OutdatedServerUpdateSection } from "./OutdatedServerUpdateSection";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import {
  canMaintainEnvironment,
  canUpdateEnvironmentProvider,
  supportsEnvironmentUpdate,
} from "./environment-maintenance";
import { environmentReleaseCheckAtom, releaseCheckValue } from "./environmentUpdateCheck";

function heroConnectionStatusLabel(
  environment: ConnectedEnvironmentSummary,
  resolve: MessageResolver,
): string | null {
  if (!environment.isEnabled && environment.connectionState !== "unsupported") {
    return resolve(msg("Off", { $context: "environment is switched off" }));
  }
  return environmentStatusText(
    {
      phase: environment.connectionState,
      error: environment.connectionError,
      ...(environment.i18nConnectionError === undefined
        ? {}
        : { i18nError: environment.i18nConnectionError }),
      traceId: environment.connectionErrorTraceId,
    },
    resolve,
  );
}

export function SettingsEnvironmentDetailRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
}>) {
  return (
    <EnvironmentDetail
      key={route.params.environmentId}
      environmentId={route.params.environmentId}
    />
  );
}

function EnvironmentDetail({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const messages = useMessages();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const connections = useRemoteConnections();
  const environment = connections.connectedEnvironments.find(
    (entry) => entry.environmentId === environmentId,
  );
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const session = useAtomValue(environmentSession.sessionStateValueAtom(environmentId));
  const sessionResult = useAtomValue(environmentSession.sessionStateAtom(environmentId));
  const updateState = useAtomValue(serverEnvironment.updateStateAtom(environmentId));
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const outdated = presentation?.entry.serverUpdateRequired === true;
  const updateServer = useAtomCommand(serverEnvironment.updateServer);
  const updateProvider = useAtomCommand(serverEnvironment.updateProvider);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const [urlEditorOpen, setUrlEditorOpen] = useState(false);
  const [urlDraft, setUrlDraft] = useState(environment?.displayUrl ?? "");
  const [expandedProviders, setExpandedProviders] = useState<Readonly<Record<string, boolean>>>({});
  const [pending, setPending] = useState<string | null>(null);
  const pendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [releaseCheck, checkRelease] = useAtom(environmentReleaseCheckAtom(environmentId), {
    mode: "promiseExit",
  });
  const release = releaseCheckValue(releaseCheck);

  const { diagnosis, state: connectionState } = useConnectionDiagnosis(environmentId, presentation);

  const connected = environment?.isEnabled === true && environment.connectionState === "connected";
  const unsupported = environment?.connectionState === "unsupported";
  const enabled = Boolean(environment?.isEnabled) && !unsupported;
  const canRetry = presentation !== null && hasSavedBearerRoute(presentation.entry);
  const isRetrying =
    enabled &&
    (environment?.connectionState === "connecting" ||
      environment?.connectionState === "reconnecting");
  const allowed =
    !AsyncResult.isFailure(sessionResult) && canMaintainEnvironment(session, connected);
  const running = updateState.status === "running";
  const providerBusy =
    config?.providers.some(
      (provider) =>
        provider.updateState?.status === "running" || provider.updateState?.status === "queued",
    ) ?? false;
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canEditServerIdentity = connected && canWriteSettings && config !== null;
  const canRename =
    canEditServerIdentity || (environment !== undefined && !environment.isRelayManaged);
  const busy = !connected || pending !== null || running || providerBusy;
  const disabled = !allowed || busy;
  const version = config?.environment.serverVersion;
  const checkedRelease = release?.fromVersion === version ? release : null;
  const capabilities = config?.environment.capabilities;
  const managedPolicy = config?.managedPolicy;
  const supportUrl = managedPolicy?.supportUrl;
  // The server refuses checks and installs; say so instead of offering them.
  const updatesDenial = managedUpdatesDenial(managedPolicy, messages);

  const systemLabel = config?.environment.label ?? "";
  const hasCustomLabel = Boolean(config?.settings?.environmentLabel?.trim());
  const detectedMachineKind = config?.environment.platform.machine ?? "server";
  const resolvedMachineKind = resolveEnvironmentMachineKind(config);

  const statusLabel = environment ? heroConnectionStatusLabel(environment, messages) : null;
  const statusTraceId = enabled ? (environment?.connectionErrorTraceId ?? null) : null;
  const hasConnectionFailure = enabled && environment?.connectionError !== null;
  const freeze =
    enabled && environment
      ? hostFreezeNotice(environment.environmentLabel, config?.lastEventLoopStall, messages)
      : null;

  async function run(label: string, action: () => Promise<void>) {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(label);
    setError(null);
    setNotice(null);
    const result = await settlePromise(action);
    pendingRef.current = false;
    setPending(null);
    if (AsyncResult.isFailure(result)) {
      const cause = squashAtomCommandFailure(result);
      setError(
        cause instanceof Error
          ? (errorDisplayMessage(cause, m) ?? cause.message)
          : gt("The action could not be completed. Try again."),
      );
    }
  }

  function handleRenamePress() {
    if (!environment) return;
    if (!canRename) {
      Dialog.alert(
        gt("Cannot rename right now"),
        !connected
          ? gt("Connect to this environment to rename it.")
          : gt("Your session on this environment cannot change its settings."),
      );
      return;
    }

    const promptMessage =
      canEditServerIdentity && systemLabel
        ? gt("Leave empty to restore the system name ({systemLabel}).", { systemLabel })
        : gt("Set a custom display name for this device.");

    Dialog.prompt({
      title: gt("Rename device"),
      message: promptMessage,
      placeholder: systemLabel || gt("My MacBook"),
      initialValue: environment.environmentLabel,
      confirmText: gt("Save"),
      onConfirm: (nextRaw) => {
        const trimmed = nextRaw.trim();
        if (canEditServerIdentity) {
          const nextLabel =
            trimmed.length === 0 || (systemLabel !== "" && trimmed === systemLabel)
              ? null
              : trimmed;
          void run("rename", async () => {
            const result = await updateSettings({
              environmentId,
              input: { patch: { environmentLabel: nextLabel } },
            });
            if (AsyncResult.isFailure(result)) throw squashAtomCommandFailure(result);
            setNotice(
              nextLabel === null
                ? gt("Restored system name.")
                : gt("Device renamed to {name}.", { name: nextLabel }),
            );
          });
          return;
        }
        if (!environment.isRelayManaged) {
          if (trimmed.length === 0) return;
          void run("rename", async () => {
            const result = await connections.onUpdateEnvironment(environmentId, {
              label: trimmed,
              displayUrl: environment.displayUrl,
            });
            if (AsyncResult.isFailure(result)) throw squashAtomCommandFailure(result);
            setNotice(gt("Device renamed to {name}.", { name: trimmed }));
          });
        }
      },
    });
  }

  function handleSelectMachineIcon(kind: EnvironmentMachineKind) {
    if (!canEditServerIdentity) return;
    const nextIcon = kind === detectedMachineKind ? null : kind;
    void run("icon", async () => {
      const result = await updateSettings({
        environmentId,
        input: { patch: { environmentIcon: nextIcon } },
      });
      if (AsyncResult.isFailure(result)) throw squashAtomCommandFailure(result);
    });
  }

  async function handleSaveDirectUrl() {
    if (!environment || environment.isRelayManaged) return;
    const trimmedUrl = urlDraft.trim();
    if (!trimmedUrl) return;
    await run("url", async () => {
      const result = await connections.onUpdateEnvironment(environmentId, {
        label: environment.environmentLabel,
        displayUrl: trimmedUrl,
      });
      if (AsyncResult.isFailure(result)) throw squashAtomCommandFailure(result);
      setUrlEditorOpen(false);
      setNotice(gt("Connection URL updated."));
    });
  }

  function requestServerUpdate() {
    const targetVersion = checkedRelease?.targetVersion;
    if (disabled || !targetVersion || !capabilities || !supportsEnvironmentUpdate(capabilities))
      return;
    Dialog.alert(
      environment
        ? gt("Update {environment}?", { environment: environment.environmentLabel })
        : gt("Update environment?"),
      capabilities.serverSelfUpdate === "desktop-managed"
        ? gt(
            "Install {product} {version}. The desktop app will close and relaunch. Running threads may be interrupted.",
            { product: "T4 Code", version: targetVersion },
          )
        : gt(
            "Install {product} {version}. The server will restart and reconnect. Running threads may be interrupted.",
            { product: "T4 Code", version: targetVersion },
          ),
      [
        { text: gt("Cancel"), style: "cancel" },
        {
          text: gt("Update", { $context: "verb, install an update" }),
          onPress: () =>
            void run("server", async () => {
              if (
                AsyncResult.isFailure(
                  appAtomRegistry.get(environmentSession.sessionStateAtom(environmentId)),
                ) ||
                !canMaintainEnvironment(
                  appAtomRegistry.get(environmentSession.sessionStateValueAtom(environmentId)),
                  connected,
                )
              )
                return;
              const result = await updateServer({
                environmentId,
                input: { targetVersion },
              });
              if (AsyncResult.isFailure(result)) throw squashAtomCommandFailure(result);
              setNotice(gt("Updated to {version}.", { version: result.value.targetVersion }));
            }),
        },
      ],
    );
  }

  function requestProviderUpdate(provider: ServerProvider) {
    if (
      busy ||
      !readEnvironmentScope(environmentId, AuthProvidersManageScope) ||
      !canUpdateEnvironmentProvider(provider)
    )
      return;
    void run(provider.instanceId, async () => {
      const result = await updateProvider({
        environmentId,
        input: {
          provider: provider.driver,
          instanceId: provider.instanceId,
        },
      });
      if (AsyncResult.isFailure(result)) throw squashAtomCommandFailure(result);
    });
  }

  const machineIconMenuActions = ENVIRONMENT_MACHINE_KINDS.map((kind) => ({
    id: kind,
    title: messages(ENVIRONMENT_MACHINE_KIND_LABELS[kind]),
    subtitle:
      kind === detectedMachineKind
        ? config?.environment.platform.machine
          ? gt("Detected")
          : gt("Default")
        : undefined,
    image: ENVIRONMENT_MACHINE_SYMBOLS[kind],
    state: (kind === resolvedMachineKind ? "on" : "off") as "on" | "off",
  }));

  const enabledProviders = config
    ? config.providers
        .filter((provider) => provider.enabled)
        .sort((a, b) => {
          if (a.installed !== b.installed) return a.installed ? -1 : 1;
          return (a.displayName ?? a.driver).localeCompare(b.displayName ?? b.driver);
        })
    : [];

  const iconBadge = (
    <View className="size-12 shrink-0 items-center justify-center rounded-[14px] bg-subtle">
      <EnvironmentMachineSymbol
        kind={resolvedMachineKind}
        size={22}
        tintColorClassName="accent-foreground"
      />
      {canEditServerIdentity ? (
        <View className="absolute -right-1 -bottom-1 size-[18px] items-center justify-center rounded-full border border-grouped-card bg-subtle-strong">
          <SymbolView
            name="chevron.down"
            size={8}
            tintColorClassName="accent-foreground-muted"
            type="monochrome"
            weight="bold"
          />
        </View>
      ) : null}
    </View>
  );

  return (
    <SettingsScreen title={environment?.environmentLabel ?? gt("Environment")}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {!environment ? (
          <Text className="text-base text-foreground-muted">
            <T>This environment is no longer saved on this device.</T>
          </Text>
        ) : (
          <>
            <SettingsSection
              title={gt("Device")}
              footer={
                environment.isRelayManaged
                  ? gt("Managed by {product}. Tunnel details update automatically.", {
                      product: "T4 Connect",
                    })
                  : undefined
              }
            >
              <View className="gap-3.5 p-4">
                <View className="flex-row items-center gap-3.5">
                  {canEditServerIdentity ? (
                    <Menu
                      title={gt("Device icon")}
                      actions={machineIconMenuActions}
                      onPressAction={({ nativeEvent }) => {
                        if (isEnvironmentMachineKind(nativeEvent.event)) {
                          handleSelectMachineIcon(nativeEvent.event);
                        }
                      }}
                    >
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={gt("Change device icon")}
                        className="active:opacity-70"
                      >
                        {iconBadge}
                      </Pressable>
                    </Menu>
                  ) : (
                    iconBadge
                  )}

                  <View className="min-w-0 flex-1 gap-0.5">
                    <Text
                      className="text-lg font-t3-bold leading-snug text-foreground"
                      numberOfLines={1}
                    >
                      {environment.environmentLabel}
                    </Text>

                    {hasCustomLabel &&
                    systemLabel !== "" &&
                    systemLabel !== environment.environmentLabel ? (
                      <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                        {systemLabel}
                      </Text>
                    ) : !environment.isRelayManaged && environment.displayUrl.trim() ? (
                      <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                        {environment.displayUrl}
                      </Text>
                    ) : null}

                    {diagnosis ? (
                      <View className="mt-0.5 flex-row items-center gap-1.5">
                        <ConnectionStatusDot
                          state={enabled || unsupported ? environment.connectionState : "available"}
                          pulse={isRetrying}
                          size={7}
                        />
                        <Text className="min-w-0 flex-1 text-xs text-danger-foreground">
                          {diagnosis.headline}
                        </Text>
                      </View>
                    ) : statusLabel ? (
                      <View className="mt-0.5 flex-row items-center gap-1.5">
                        <ConnectionStatusDot
                          state={enabled || unsupported ? environment.connectionState : "available"}
                          pulse={isRetrying}
                          size={7}
                        />
                        <Text
                          className={cn(
                            "min-w-0 flex-1 text-xs",
                            hasConnectionFailure
                              ? "text-danger-foreground"
                              : "text-foreground-muted",
                          )}
                          numberOfLines={2}
                          selectable
                        >
                          {statusLabel}
                          {environment.isRelayManaged && connected ? " · T4 Connect" : ""}
                          {statusTraceId ? (
                            <ConnectionTraceId
                              traceId={statusTraceId}
                              tone={hasConnectionFailure ? "danger" : "muted"}
                              activation="longPress"
                            />
                          ) : null}
                        </Text>
                      </View>
                    ) : null}

                    {diagnosis && connectionState.attempt > 0 ? (
                      <Text className="text-xs text-foreground-muted">
                        {connectionState.retryAt === null
                          ? gt("Attempt {attempt}", { attempt: connectionState.attempt })
                          : gt("Retrying · attempt {attempt}", {
                              attempt: connectionState.attempt,
                            })}
                      </Text>
                    ) : null}
                  </View>

                  <ThemedSwitch
                    accessibilityLabel={gt("Enable {environment}", {
                      environment: environment.environmentLabel,
                    })}
                    disabled={unsupported && !canRetry}
                    onValueChange={(next) => {
                      void connections.onSetEnvironmentEnabled(environment.environmentId, next);
                    }}
                    value={enabled}
                  />
                </View>

                {diagnosis ? (
                  <ConnectionDiagnosisDetails
                    hostLabel={environment.environmentLabel}
                    diagnosis={diagnosis}
                  />
                ) : null}

                {!diagnosis && enabled && presentation !== null ? (
                  <HostTailscaleNotice presentation={presentation} />
                ) : null}

                {freeze ? (
                  <View className="rounded-xl bg-warning/15 px-3 py-2">
                    <Text className="text-xs leading-relaxed text-warning-foreground">
                      {`${freeze.title}. ${freeze.description}`}
                    </Text>
                  </View>
                ) : null}

                <View className="flex-row items-center gap-2 pt-1">
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt("Rename device")}
                    accessibilityState={{ disabled: pending !== null }}
                    disabled={pending !== null}
                    onPress={handleRenamePress}
                    className={cn(
                      "min-h-[40px] flex-1 flex-row items-center justify-center gap-1.5 rounded-[12px] bg-subtle px-3 py-2 active:opacity-70",
                      (!canRename || pending !== null) && "opacity-50",
                    )}
                  >
                    {pending === "rename" ? (
                      <AppActivityIndicator size="small" colorClassName="accent-foreground" />
                    ) : (
                      <SymbolView
                        name="pencil"
                        size={13}
                        tintColorClassName="accent-foreground"
                        type="monochrome"
                        weight="semibold"
                      />
                    )}
                    <Text className="text-xs font-t3-semibold text-foreground" numberOfLines={1}>
                      <T>Rename</T>
                    </Text>
                  </Pressable>

                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt("Reconnect environment")}
                    accessibilityState={{ disabled: !enabled }}
                    disabled={!enabled}
                    onPress={() => connections.onReconnectEnvironment(environment.environmentId)}
                    className={cn(
                      "min-h-[40px] flex-1 flex-row items-center justify-center gap-1.5 rounded-[12px] bg-subtle px-3 py-2 active:opacity-70",
                      !enabled && "opacity-40",
                    )}
                  >
                    <SymbolView
                      name="arrow.clockwise"
                      size={13}
                      tintColorClassName="accent-foreground"
                      type="monochrome"
                      weight="semibold"
                    />
                    <Text className="text-xs font-t3-semibold text-foreground" numberOfLines={1}>
                      <T>Reconnect</T>
                    </Text>
                  </Pressable>

                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt("Remove environment")}
                    onPress={() => connections.onRemoveEnvironmentPress(environment.environmentId)}
                    className="h-[40px] w-[42px] shrink-0 items-center justify-center rounded-[12px] border border-danger-border bg-danger active:opacity-70"
                  >
                    <SymbolView
                      name="trash"
                      size={14}
                      tintColorClassName="accent-danger-foreground"
                      type="monochrome"
                      weight="medium"
                    />
                  </Pressable>
                </View>
              </View>

              {!environment.isRelayManaged ? (
                <View className="border-t border-border/50">
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded: urlEditorOpen }}
                    onPress={() => {
                      if (!urlEditorOpen) setUrlDraft(environment.displayUrl);
                      setUrlEditorOpen((open) => !open);
                    }}
                    className="flex-row items-center justify-between gap-3 px-4 py-3 active:opacity-70"
                  >
                    <View className="flex-row items-center gap-2.5">
                      <SymbolView
                        name="link"
                        size={14}
                        tintColorClassName="accent-icon"
                        type="monochrome"
                      />
                      <Text className="text-sm font-t3-medium text-foreground">
                        <T>Connection URL</T>
                      </Text>
                    </View>
                    <SymbolView
                      name="chevron.down"
                      size={12}
                      tintColorClassName="accent-chevron"
                      type="monochrome"
                      weight="semibold"
                      style={{ transform: [{ rotate: urlEditorOpen ? "180deg" : "0deg" }] }}
                    />
                  </Pressable>
                  {urlEditorOpen ? (
                    <View className="gap-3 border-t border-border/40 bg-subtle/30 px-4 py-3.5">
                      <ConnectionFormField
                        label="URL"
                        autoCapitalize="none"
                        autoCorrect={false}
                        keyboardType="url"
                        placeholder="192.168.1.100:8080"
                        value={urlDraft}
                        onChangeText={setUrlDraft}
                      />
                      <Button
                        label={gt("Save")}
                        tone="primary"
                        fullWidth
                        disabled={pending !== null || urlDraft.trim().length === 0}
                        onPress={() => void handleSaveDirectUrl()}
                      />
                    </View>
                  ) : null}
                </View>
              ) : null}
            </SettingsSection>

            {error ? (
              <View className="rounded-2xl border border-danger-border/60 bg-danger/15 px-3.5 py-2.5">
                <Text selectable className="text-xs leading-relaxed text-danger-foreground">
                  {error}
                </Text>
              </View>
            ) : null}
            {notice ? (
              <View className="rounded-2xl bg-subtle px-3.5 py-2.5">
                <Text className="text-xs leading-relaxed text-foreground-muted">{notice}</Text>
              </View>
            ) : null}

            <EnvironmentRoutesSection
              environmentId={environmentId}
              connected={connected}
              onAddRoute={() =>
                navigation.navigate("SettingsEnvironmentNew", { routeFor: environmentId })
              }
            />

            {outdated ? (
              <OutdatedServerUpdateSection
                environmentId={environmentId}
                label={environment.environmentLabel}
              />
            ) : !connected ? (
              <View className="rounded-2xl bg-grouped-card px-4 py-3">
                <Text className="text-sm text-foreground-muted">
                  <T>Connect this environment to manage it.</T>
                </Text>
              </View>
            ) : !allowed ? (
              <View className="rounded-2xl bg-grouped-card px-4 py-3">
                <Text className="text-sm text-foreground-muted">
                  {AsyncResult.isFailure(sessionResult) ||
                  session === null ||
                  !session.authenticated
                    ? sessionPermissionsUnavailableMessage(
                        {
                          connected,
                          failed: AsyncResult.isFailure(sessionResult),
                          rejected:
                            !AsyncResult.isFailure(sessionResult) &&
                            session?.authenticated === false,
                        },
                        messages,
                      )
                    : gt("This connection does not have permission to manage the environment.")}
                </Text>
              </View>
            ) : null}

            {connected ? (
              <TailnetDevicesSection
                environmentId={environmentId}
                environmentLabel={environment.environmentLabel}
                className="gap-3"
              />
            ) : null}

            {config && !outdated ? (
              <>
                <SettingsSection title="T4 Code">
                  <View className="gap-2.5 p-4">
                    <View className="flex-row items-center gap-3">
                      <View className="size-9 shrink-0 items-center justify-center rounded-[11px] bg-subtle">
                        <SymbolView
                          name="terminal"
                          size={16}
                          tintColorClassName="accent-icon"
                          type="monochrome"
                          weight="medium"
                        />
                      </View>
                      <View className="min-w-0 flex-1 gap-0.5">
                        <Text className="text-base font-t3-semibold text-foreground">
                          <T>Server</T>
                        </Text>
                        <Text className="text-xs text-foreground-muted" numberOfLines={2}>
                          {running
                            ? updateState.stage === "resuming"
                              ? gt("Restarting and reconnecting…")
                              : gt("Downloading update…")
                            : checkedRelease && !updatesDenial
                              ? checkedRelease.targetVersion
                                ? gt("Version {version} is available.", {
                                    version: checkedRelease.targetVersion,
                                  })
                                : gt("You are up to date.")
                              : managedPolicy
                                ? gt("Managed by {organization}", {
                                    organization: managedPolicy.organization,
                                  })
                                : gt("Running normally")}
                        </Text>
                      </View>
                      {version ? (
                        <View className="rounded-full bg-subtle px-2.5 py-1">
                          <Text className="text-xs font-t3-medium text-foreground-muted">
                            {`v${version}`}
                          </Text>
                        </View>
                      ) : null}
                    </View>

                    {updatesDenial ? (
                      <Text className="text-xs leading-relaxed text-foreground-muted">
                        {updatesDenial}
                      </Text>
                    ) : null}
                    {updateState.status === "failed" ? (
                      <Text selectable className="text-xs leading-relaxed text-danger-foreground">
                        {serverUpdateFailureText(updateState, messages)}
                      </Text>
                    ) : null}
                    {checkedRelease?.targetVersion &&
                    !updatesDenial &&
                    !supportsEnvironmentUpdate(config.environment.capabilities) ? (
                      <Text className="text-xs leading-relaxed text-foreground-muted">
                        {capabilities?.serverSelfUpdate === "desktop-managed"
                          ? gt("Update the desktop app on this machine.")
                          : gt("Update and restart {product} on this machine.", {
                              product: "T4 Code",
                            })}
                      </Text>
                    ) : null}
                  </View>

                  {supportUrl && managedPolicy ? (
                    <View className="border-t border-border/50">
                      <SettingsActionRow
                        icon="questionmark.bubble"
                        label={gt("Get help from {organization}", {
                          organization: managedPolicy.organization,
                        })}
                        onPress={() => void tryOpenExternalUrl(supportUrl)}
                      />
                    </View>
                  ) : null}

                  {updatesDenial ? null : (
                    <View className="border-t border-border/50">
                      <SettingsActionRow
                        icon="arrow.clockwise"
                        label={gt("Check for updates")}
                        disabled={disabled}
                        loading={pending === "check"}
                        onPress={() => {
                          if (disabled) return;
                          const fromVersion = config.environment.serverVersion;
                          void run("check", async () => {
                            const exit = await checkRelease(async () => fromVersion);
                            // `run` owns the error message, so a failed lookup rethrows to it.
                            if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
                          });
                        }}
                      />
                    </View>
                  )}

                  {checkedRelease?.targetVersion &&
                  !updatesDenial &&
                  supportsEnvironmentUpdate(config.environment.capabilities) ? (
                    <View className="border-t border-border/50">
                      <SettingsActionRow
                        icon="arrow.up.circle"
                        label={gt("Update to {version}", {
                          version: checkedRelease.targetVersion,
                        })}
                        disabled={disabled}
                        loading={pending === "server" || running}
                        onPress={requestServerUpdate}
                      />
                    </View>
                  ) : null}
                </SettingsSection>

                <SettingsSection
                  title={gt("Providers")}
                  trailing={
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={gt("Refresh providers")}
                      disabled={busy || !canRead}
                      onPress={() => {
                        if (busy || !canRead) return;
                        void run("refresh", async () => {
                          if (!readEnvironmentScope(environmentId, AuthOrchestrationReadScope))
                            return;
                          const result = await refreshProviders({
                            environmentId,
                            input: {
                              refreshModels: true,
                              reloadSecrets: true,
                              refreshUsageLimits: true,
                            },
                          });
                          if (AsyncResult.isFailure(result)) throw squashAtomCommandFailure(result);
                          setNotice(gt("Provider status refreshed."));
                        });
                      }}
                      className={cn(
                        "flex-row items-center gap-1.5 rounded-full px-2.5 py-1 active:opacity-70",
                        (busy || !canRead) && "opacity-40",
                      )}
                    >
                      {pending === "refresh" ? (
                        <AppActivityIndicator size="small" colorClassName="accent-foreground-muted" />
                      ) : (
                        <SymbolView
                          name="arrow.clockwise"
                          size={12}
                          tintColorClassName="accent-foreground-muted"
                          type="monochrome"
                          weight="semibold"
                        />
                      )}
                      <Text className="text-xs font-t3-medium text-foreground-muted">
                        <T>Refresh</T>
                      </Text>
                    </Pressable>
                  }
                >
                  {enabledProviders.map((provider, index) => (
                    <ProviderStatusRow
                      key={provider.instanceId}
                      provider={provider}
                      isFirst={index === 0}
                      expanded={expandedProviders[provider.instanceId] === true}
                      onToggleExpanded={() =>
                        setExpandedProviders((current) => ({
                          ...current,
                          [provider.instanceId]: !current[provider.instanceId],
                        }))
                      }
                      busy={busy}
                      canManageProviders={canManageProviders}
                      updating={pending === provider.instanceId}
                      onRequestUpdate={() => requestProviderUpdate(provider)}
                    />
                  ))}
                </SettingsSection>
              </>
            ) : null}
          </>
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function ProviderStatusRow({
  provider,
  isFirst,
  expanded,
  onToggleExpanded,
  busy,
  canManageProviders,
  updating,
  onRequestUpdate,
}: {
  readonly provider: ServerProvider;
  readonly isFirst: boolean;
  readonly expanded: boolean;
  readonly onToggleExpanded: () => void;
  readonly busy: boolean;
  readonly canManageProviders: boolean;
  readonly updating: boolean;
  readonly onRequestUpdate: () => void;
}) {
  const gt = useGT();
  const updateStatusText =
    provider.updateState && provider.updateState.status !== "idle"
      ? (provider.updateState.message ??
        {
          queued: gt("Update queued"),
          running: gt("Update running"),
          succeeded: gt("Update succeeded"),
          failed: gt("Update failed"),
          unchanged: gt("Update unchanged"),
        }[provider.updateState.status])
      : null;

  const diagnosticMessage = provider.unavailableReason ?? provider.message ?? null;
  const compatibilityMessage = provider.compatibilityAdvisory?.message ?? null;
  const manualUpdateHint =
    provider.versionAdvisory?.status === "behind_latest" && !provider.versionAdvisory.canUpdate
      ? gt("Update this provider on the environment's machine.")
      : null;
  const hasDiagnostics = Boolean(
    diagnosticMessage || compatibilityMessage || manualUpdateHint || updateStatusText,
  );
  const canUpdate = canUpdateEnvironmentProvider(provider);

  const versionSubtitle = provider.versionAdvisory?.latestVersion
    ? gt("{version} · Latest {latest}", {
        version: provider.installed
          ? (provider.version ?? gt("Version unknown"))
          : gt("Not installed"),
        latest: provider.versionAdvisory.latestVersion,
      })
    : provider.installed
      ? (provider.version ?? gt("Version unknown"))
      : gt("Not installed");

  const statusPill = provider.installed
    ? provider.unavailableReason
      ? {
          ...connectionTone("error"),
          label: gt("Unavailable"),
        }
      : provider.versionAdvisory?.status === "behind_latest"
        ? {
            pillClassName: "bg-primary/15",
            textClassName: "text-primary",
            label: gt("Update"),
          }
        : {
            ...connectionTone("connected"),
            label: gt("Ready"),
          }
    : {
        pillClassName: "bg-subtle",
        textClassName: "text-foreground-muted",
        label: gt("Not installed"),
      };

  return (
    <View className={!isFirst ? "border-t border-border/50" : undefined}>
      <Pressable
        accessibilityRole={hasDiagnostics ? "button" : undefined}
        accessibilityState={hasDiagnostics ? { expanded } : undefined}
        disabled={!hasDiagnostics}
        onPress={hasDiagnostics ? onToggleExpanded : undefined}
        className={cn(
          "flex-row items-center gap-3 px-4 py-3.5",
          hasDiagnostics && "active:opacity-70",
        )}
      >
        <View className="size-9 shrink-0 items-center justify-center rounded-[11px] bg-subtle">
          <ProviderIcon provider={provider.driver} iconUrl={provider.iconUrl} size={18} />
        </View>
        <View className="min-w-0 flex-1 gap-0.5">
          <Text className="text-base font-t3-medium text-foreground" numberOfLines={1}>
            {provider.displayName ?? provider.driver}
          </Text>
          <Text className="text-xs text-foreground-muted" numberOfLines={1}>
            {versionSubtitle}
          </Text>
        </View>
        <View className="shrink-0 flex-row items-center gap-2">
          <StatusPill {...statusPill} size="compact" />
          {hasDiagnostics ? (
            <SymbolView
              name="chevron.down"
              size={11}
              tintColorClassName="accent-chevron"
              type="monochrome"
              weight="semibold"
              style={{ transform: [{ rotate: expanded ? "180deg" : "0deg" }] }}
            />
          ) : null}
        </View>
      </Pressable>

      {hasDiagnostics && expanded ? (
        <View className="mx-4 mb-3.5 gap-1.5 rounded-xl bg-subtle/60 px-3 py-2.5">
          {updateStatusText ? (
            <Text
              selectable
              className={cn(
                "text-xs leading-relaxed",
                provider.updateState?.status === "failed"
                  ? "text-danger-foreground"
                  : "text-foreground-muted",
              )}
            >
              {updateStatusText}
            </Text>
          ) : null}
          {compatibilityMessage ? (
            <Text selectable className="text-xs leading-relaxed text-foreground-muted">
              {compatibilityMessage}
            </Text>
          ) : null}
          {diagnosticMessage ? (
            <Text selectable className="text-xs leading-relaxed text-foreground-muted">
              {diagnosticMessage}
            </Text>
          ) : null}
          {manualUpdateHint ? (
            <Text className="text-xs leading-relaxed text-foreground-muted">
              {manualUpdateHint}
            </Text>
          ) : null}
        </View>
      ) : null}

      {canUpdate ? (
        <View className="border-t border-border/40">
          <SettingsActionRow
            icon="arrow.up.circle"
            label={gt("Update {provider}", {
              provider: provider.displayName ?? provider.driver,
            })}
            disabled={busy || !canManageProviders}
            loading={updating}
            onPress={onRequestUpdate}
          />
        </View>
      ) : null}
    </View>
  );
}
