import { T, useGT, useMessages } from "gt-react-native";
import { Button } from "../../components/ui/Button";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { ConnectionTraceId } from "./ConnectionTraceId";
import { useAuth } from "@clerk/expo";
import { SymbolView } from "../../components/ui/AppSymbol";
import {
  hasSavedBearerRoute,
  type EnvironmentConnectionPhase,
} from "@t3tools/client-runtime/connection";
import {
  type EnvironmentId,
  type EnvironmentMachineKind,
  type ExecutionEnvironmentDescriptor,
  resolveEnvironmentMachineKind,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { Fragment, useState, type ReactNode } from "react";
import { Pressable, type TextLayoutEvent, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { ListDivider } from "../../components/ui/ListDivider";
import { SettingsIconTile } from "../../components/ui/SettingsIconTile";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { cn } from "../../lib/cn";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import type { MarkedText } from "@t3tools/client-runtime/errors";
import type { ConnectedEnvironmentSummary } from "../../state/remote-runtime-types";
import { serverEnvironment } from "../../state/server";
import { environmentPresentations } from "../../state/presentation";
import { availableCloudEnvironmentPresentation } from "../cloud/cloudEnvironmentPresentation";
import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { useConnectionDiagnosis } from "./ConnectionDiagnosisDetails";
import { environmentStatusText } from "./environmentStatusText";
import { type RelayEnvironmentView, useConnectionController } from "./useConnectionController";
import { ReorderableEnvironmentRows } from "./ReorderableEnvironmentRows";
import { SettingsSection } from "../settings/components/SettingsSection";

interface CloudEnvironmentRowsProps {
  readonly connectedCloudEnvironments: ReadonlyArray<ConnectedEnvironmentSummary>;
  readonly onOpenEnvironment?: (environmentId: EnvironmentId) => void;
  readonly onSetEnvironmentEnabled: (environmentId: EnvironmentId, enabled: boolean) => void;
  readonly onRemoveEnvironment: (environmentId: EnvironmentId) => void;
  readonly onReorderEnvironments?: (
    visibleIds: ReadonlyArray<EnvironmentId>,
    fromIndex: number,
    toIndex: number,
  ) => void;
  readonly onDraggingChange?: (dragging: boolean) => void;
  readonly showcaseAvailableEnvironments?: ReadonlyArray<RelayEnvironmentView>;
  readonly showcaseSignedIn?: boolean;
  readonly showHeader?: boolean;
}

export function CloudEnvironmentRows(props: CloudEnvironmentRowsProps) {
  // Showcase lacks ClerkProvider; use fixture auth state to avoid a throwing useAuth call.
  if (props.showcaseSignedIn !== undefined) {
    return props.showcaseSignedIn ? <CloudEnvironmentRowsContent {...props} /> : null;
  }
  // No cloud config means no `ClerkProvider` either, so `useAuth` would throw.
  if (!hasCloudPublicConfig()) {
    return <ConnectedOnlyCloudEnvironmentRows {...props} />;
  }
  return <SignedInCloudEnvironmentRows {...props} />;
}

function SignedInCloudEnvironmentRows(props: CloudEnvironmentRowsProps) {
  const { isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  if (!isSignedIn) return <ConnectedOnlyCloudEnvironmentRows {...props} />;
  return <CloudEnvironmentRowsContent {...props} />;
}

function ConnectedOnlyCloudEnvironmentRows(props: CloudEnvironmentRowsProps) {
  if (props.connectedCloudEnvironments.length === 0) return null;
  return <CloudEnvironmentRowsContent {...props} discoveryAvailable={false} />;
}

function CloudEnvironmentRowsContent(
  props: CloudEnvironmentRowsProps & { readonly discoveryAvailable?: boolean },
) {
  const gt = useGT();
  const controller = useConnectionController();
  const discoveryAvailable = props.discoveryAvailable ?? true;
  const availableCloudEnvironments = discoveryAvailable
    ? (props.showcaseAvailableEnvironments ?? controller.availableRelayEnvironments)
    : [];
  const [expandedErrorId, setExpandedErrorId] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const canReorder =
    props.onReorderEnvironments !== undefined && props.connectedCloudEnvironments.length > 1;
  const isEditing = editing && canReorder;
  const hasCloudRows =
    props.connectedCloudEnvironments.length > 0 || availableCloudEnvironments.length > 0;

  const handleConnectCloudEnvironment = (entry: RelayEnvironmentView) =>
    controller.connectRelayEnvironment(entry.environment);

  const discoveredDescriptors = new Map(
    controller.relayEnvironments.flatMap((entry) =>
      entry.status?.descriptor === undefined
        ? []
        : [[entry.environment.environmentId, entry.status.descriptor] as const],
    ),
  );

  const handleToggleCloudError = (environmentId: string) => {
    setExpandedErrorId((current) => (current === environmentId ? null : environmentId));
  };

  const showHeader = props.showHeader ?? true;
  const showErrorCard =
    discoveryAvailable &&
    Boolean(controller.relayDiscovery.error) &&
    !controller.relayDiscovery.isRefreshing;
  const sectionTitle = showHeader ? "T4 Connect" : undefined;

  return (
    <View collapsable={false} className="gap-3">
      {hasCloudRows ? (
        <SettingsSection
          title={sectionTitle}
          trailing={
            canReorder ? (
              <Button
                label={isEditing ? gt("Done") : gt("Edit")}
                tone="text"
                onPress={() => setEditing((value) => !value)}
              />
            ) : undefined
          }
          footer={
            isEditing
              ? gt("Drag handles to reorder environments across lists and filters.")
              : undefined
          }
        >
          <ReorderableEnvironmentRows
            items={props.connectedCloudEnvironments}
            getKey={(environment) => environment.environmentId}
            getLabel={(environment) => environment.environmentLabel}
            editing={isEditing}
            onDraggingChange={props.onDraggingChange}
            onReorder={(fromIndex, toIndex) =>
              props.onReorderEnvironments?.(
                props.connectedCloudEnvironments.map((environment) => environment.environmentId),
                fromIndex,
                toIndex,
              )
            }
            renderRow={(environment, controls) => (
              <ConnectedCloudEnvironmentRow
                environment={environment}
                descriptor={discoveredDescriptors.get(environment.environmentId)}
                editing={controls.editing}
                dragHandle={controls.dragHandle}
                onSetEnabled={(enabled) =>
                  props.onSetEnvironmentEnabled(environment.environmentId, enabled)
                }
                onRemove={() => props.onRemoveEnvironment(environment.environmentId)}
                onOpen={
                  props.onOpenEnvironment
                    ? () => props.onOpenEnvironment?.(environment.environmentId)
                    : undefined
                }
                errorExpanded={expandedErrorId === environment.environmentId}
                onToggleError={() => handleToggleCloudError(environment.environmentId)}
              />
            )}
          />
          {!isEditing
            ? availableCloudEnvironments.map((environment, index) => (
                <Fragment key={environment.environment.environmentId}>
                  {props.connectedCloudEnvironments.length > 0 || index > 0 ? (
                    <ListDivider inset="tile" />
                  ) : null}
                  <CloudEnvironmentRow
                    environment={environment}
                    showChevron={props.onOpenEnvironment !== undefined}
                    onConnect={() => handleConnectCloudEnvironment(environment)}
                    errorExpanded={expandedErrorId === environment.environment.environmentId}
                    onToggleError={() =>
                      handleToggleCloudError(environment.environment.environmentId)
                    }
                  />
                </Fragment>
              ))
            : null}
        </SettingsSection>
      ) : controller.relayDiscovery.isRefreshing ? (
        <SettingsSection title={sectionTitle}>
          <View collapsable={false} className="items-center gap-3 p-6">
            <AppActivityIndicator colorClassName={"accent-icon"} />
            <Text className="text-center text-sm leading-normal text-foreground-muted">
              <T>Loading linked cloud environments.</T>
            </Text>
          </View>
        </SettingsSection>
      ) : controller.relayDiscovery.error ? null : (
        <SettingsSection title={sectionTitle}>
          <View collapsable={false} className="p-5">
            <Text className="text-sm leading-normal text-foreground-muted">
              <T>No additional linked cloud environments.</T>
            </Text>
          </View>
        </SettingsSection>
      )}

      {showErrorCard ? (
        <SettingsSection title={!hasCloudRows ? sectionTitle : undefined}>
          <View collapsable={false} className="gap-3 p-5">
            <Text className="text-base font-t3-bold text-foreground">
              {gt("Could not load {product} environments", { product: "T4 Connect" })}
            </Text>
            <Text className="text-sm text-foreground-muted">{controller.relayDiscovery.error}</Text>
            {controller.relayDiscovery.errorTraceId ? (
              <CopyTraceIdButton traceId={controller.relayDiscovery.errorTraceId} />
            ) : null}
            <Button
              label={gt("Try again")}
              tone="secondary"
              onPress={() => {
                void controller.refreshRelayEnvironments();
              }}
            />
          </View>
        </SettingsSection>
      ) : null}
    </View>
  );
}

function ConnectedCloudEnvironmentRow(props: {
  readonly environment: ConnectedEnvironmentSummary;
  readonly descriptor: ExecutionEnvironmentDescriptor | undefined;
  readonly editing?: boolean;
  readonly dragHandle?: ReactNode;
  readonly errorExpanded: boolean;
  readonly onSetEnabled: (enabled: boolean) => void;
  readonly onRemove: () => void;
  readonly onOpen?: (() => void) | undefined;
  readonly onToggleError: () => void;
}) {
  const gt = useGT();
  const serverConfig = useAtomValue(
    serverEnvironment.configValueAtom(props.environment.environmentId),
  );
  const unsupported = props.environment.connectionState === "unsupported";
  const presentation = useAtomValue(
    environmentPresentations.presentationAtom(props.environment.environmentId),
  );
  const canRetry = presentation !== null && hasSavedBearerRoute(presentation.entry);
  const enabled = props.environment.isEnabled && !unsupported;
  const { diagnosis } = useConnectionDiagnosis(props.environment.environmentId, presentation);
  const [lastDescriptor, setLastDescriptor] = useState(props.descriptor);
  if (props.descriptor !== undefined && props.descriptor !== lastDescriptor) {
    setLastDescriptor(props.descriptor);
  }
  return (
    <CloudEnvironmentRowShell
      opensDetails={props.onOpen !== undefined}
      editing={props.editing}
      dragHandle={props.dragHandle}
      onOpen={props.onOpen}
      onRemove={props.onRemove}
      connectionError={enabled || unsupported ? props.environment.connectionError : null}
      {...((enabled || unsupported) && props.environment.i18nConnectionError !== undefined
        ? { i18nConnectionError: props.environment.i18nConnectionError }
        : {})}
      connectionErrorTraceId={enabled ? props.environment.connectionErrorTraceId : null}
      connectionState={enabled || unsupported ? props.environment.connectionState : "available"}
      awaitingApproval={enabled && presentation?.connection.awaitingApproval === true}
      errorExpanded={props.errorExpanded}
      label={props.environment.environmentLabel}
      machine={resolveEnvironmentMachineKind(
        serverConfig ?? (lastDescriptor === undefined ? null : { environment: lastDescriptor }),
      )}
      onValueChange={props.onSetEnabled}
      onToggleError={props.onToggleError}
      disabled={unsupported && !canRetry}
      {...(enabled || unsupported
        ? diagnosis
          ? { statusText: diagnosis.headline }
          : {}
        : { statusText: gt("Off", { $context: "environment is switched off" }) })}
      value={enabled}
    />
  );
}

function CloudEnvironmentRow(props: {
  readonly environment: RelayEnvironmentView;
  readonly showChevron: boolean;
  readonly errorExpanded: boolean;
  readonly onConnect: () => void;
  readonly onToggleError: () => void;
}) {
  const m = useMessages();
  const presentation = availableCloudEnvironmentPresentation(
    {
      isStatusPending: props.environment.availability === "checking",
      status: props.environment.status,
      statusError: props.environment.error,
      statusErrorTraceId: props.environment.traceId,
    },
    m,
  );

  return (
    <CloudEnvironmentRowShell
      showChevron={props.showChevron}
      connectionError={presentation.connectionError}
      connectionErrorTraceId={presentation.connectionErrorTraceId}
      connectionState={presentation.connectionState}
      errorExpanded={props.errorExpanded}
      label={props.environment.environment.label}
      machine={resolveEnvironmentMachineKind(
        props.environment.status?.descriptor === undefined
          ? null
          : { environment: props.environment.status.descriptor },
      )}
      onValueChange={(enabled) => {
        if (enabled) {
          props.onConnect();
        }
      }}
      onToggleError={props.onToggleError}
      disabled={presentation.connectionState === "unsupported"}
      statusText={presentation.statusText}
      value={false}
    />
  );
}

function CloudEnvironmentRowShell(props: {
  readonly showChevron?: boolean;
  readonly opensDetails?: boolean;
  readonly editing?: boolean;
  readonly dragHandle?: ReactNode;
  readonly onOpen?: (() => void) | undefined;
  readonly onRemove?: (() => void) | undefined;
  readonly connectionError: string | null;
  readonly i18nConnectionError?: MarkedText;
  readonly connectionErrorTraceId: string | null;
  readonly connectionState: EnvironmentConnectionPhase;
  /** Waiting on the host to approve this device: say so plainly, not as a failure. */
  readonly awaitingApproval?: boolean;
  readonly disabled?: boolean;
  readonly errorExpanded: boolean;
  readonly label: string;
  readonly machine: EnvironmentMachineKind;
  readonly onToggleError: () => void;
  readonly onValueChange: (enabled: boolean) => void;
  readonly statusText?: string;
  readonly value: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const statusText =
    props.statusText ??
    environmentStatusText(
      {
        phase: props.connectionState,
        error: props.connectionError,
        ...(props.i18nConnectionError === undefined
          ? {}
          : { i18nError: props.i18nConnectionError }),
        traceId: props.connectionErrorTraceId,
        ...(props.awaitingApproval ? { awaitingApproval: true as const } : {}),
      },
      m,
    );
  const statusClassName =
    props.connectionError && props.connectionState !== "unsupported" && !props.awaitingApproval
      ? "text-danger-foreground"
      : "text-foreground-muted";
  const [errorMeasurement, setErrorMeasurement] = useState<{
    readonly text: string;
    readonly lineCount: number;
  } | null>(null);
  const errorTraceId = props.connectionErrorTraceId;
  const measuredErrorText = errorTraceId
    ? `${statusText} ${gt("Trace ID:")} ${errorTraceId}`
    : statusText;
  const errorLineCount =
    errorMeasurement?.text === measuredErrorText ? errorMeasurement.lineCount : 0;
  const errorCanExpand = props.connectionError !== null && errorLineCount > 1;
  const isErrorExpanded = errorCanExpand && props.errorExpanded;
  const isEditing = props.editing === true;
  const StatusContainer = !isEditing && errorCanExpand ? Pressable : View;
  const ContentContainer = !isEditing && (props.onOpen || props.onRemove) ? Pressable : View;
  const ChevronContainer = !isEditing && (props.onOpen || props.onRemove) ? Pressable : View;
  const onMeasuredErrorTextLayout = (event: TextLayoutEvent) => {
    if (!props.connectionError) {
      return;
    }
    const nextLineCount = event.nativeEvent.lines.length;
    setErrorMeasurement((currentMeasurement) =>
      currentMeasurement?.text === measuredErrorText &&
      currentMeasurement.lineCount === nextLineCount
        ? currentMeasurement
        : { text: measuredErrorText, lineCount: nextLineCount },
    );
  };
  const rowActionLabel = props.onOpen
    ? gt("Manage {environment}", { environment: props.label })
    : props.onRemove
      ? gt("Remove {environment} from this device", { environment: props.label })
      : undefined;
  return (
    <View
      collapsable={false}
      className={cn(
        "min-h-[54px] flex-row items-center gap-3 bg-grouped-card py-2.5",
        isEditing ? "pl-4 pr-1" : "px-4",
      )}
    >
      <ContentContainer
        className="min-w-0 flex-1 flex-row items-center gap-3.5 active:opacity-70"
        accessibilityHint={
          !isEditing && props.onRemove ? gt("Long press to remove from this device") : undefined
        }
        accessibilityRole={!isEditing && props.onOpen ? "button" : undefined}
        accessibilityLabel={isEditing ? undefined : rowActionLabel}
        onPress={isEditing ? undefined : props.onOpen}
        onLongPress={isEditing ? undefined : props.onRemove}
      >
        <SettingsIconTile tone="neutral" statusState={props.connectionState}>
          <EnvironmentMachineSymbol
            kind={props.machine}
            size={15}
            tintColorClassName="accent-icon"
          />
        </SettingsIconTile>
        <View className="min-w-0 flex-1 gap-0.5">
          <Text textRole="body" className="min-w-0 text-foreground" numberOfLines={1}>
            {props.label}
          </Text>
          {props.connectionError ? (
            <Text
              aria-hidden
              pointerEvents="none"
              onTextLayout={onMeasuredErrorTextLayout}
              className={cn("absolute inset-x-0 -z-[1] text-xs opacity-0", statusClassName)}
            >
              {measuredErrorText}
            </Text>
          ) : null}
          <StatusContainer
            {...(errorCanExpand
              ? { accessibilityRole: "button" as const, onPress: props.onToggleError }
              : {})}
            className="min-w-0 flex-row items-center gap-1"
          >
            <Text
              className={cn("min-w-0 flex-1 text-[13px]", statusClassName)}
              numberOfLines={isErrorExpanded ? undefined : 1}
            >
              {statusText}
              {errorTraceId ? (
                <ConnectionTraceId
                  traceId={errorTraceId}
                  tone={
                    props.connectionError && props.connectionState !== "unsupported"
                      ? "danger"
                      : "muted"
                  }
                  activation="longPress"
                />
              ) : null}
            </Text>
            {errorCanExpand ? (
              <SymbolView
                name="chevron.down"
                size={10}
                tintColorClassName={"accent-chevron"}
                type="monochrome"
                style={{
                  transform: [{ rotate: isErrorExpanded ? "180deg" : "0deg" }],
                }}
              />
            ) : null}
          </StatusContainer>
        </View>
      </ContentContainer>
      {isEditing ? (
        props.dragHandle
      ) : (
        <>
          <ThemedSwitch
            accessibilityLabel={gt("Enable {environment}", { environment: props.label })}
            style={{ alignSelf: "center" }}
            disabled={props.disabled}
            onValueChange={props.onValueChange}
            value={props.value}
          />
          {props.opensDetails || props.showChevron ? (
            <ChevronContainer
              accessible={false}
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
              hitSlop={12}
              onPress={props.onOpen}
              onLongPress={props.onRemove}
              style={{
                opacity: props.opensDetails ? 1 : 0.4,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <SymbolView
                name="chevron.right"
                size={12}
                tintColorClassName="accent-chevron"
                type="monochrome"
                weight="semibold"
              />
            </ChevronContainer>
          ) : null}
        </>
      )}
    </View>
  );
}

function CopyTraceIdButton(props: { readonly traceId: string }) {
  const gt = useGT();
  return (
    <Button
      label={gt("Copy trace ID")}
      tone="secondary"
      onPress={() => {
        copyTextWithHaptic(props.traceId, { target: "connection-trace-id" });
      }}
      icon="doc.on.doc"
    />
  );
}
