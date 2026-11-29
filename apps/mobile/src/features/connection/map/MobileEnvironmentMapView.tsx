import type { AuthMcpClientAccess, EnvironmentId } from "@t3tools/contracts";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import {
  Platform,
  Pressable,
  ScrollView,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
} from "react-native";
import Svg, { Circle, Path, Polygon } from "react-native-svg";

import { EnvironmentMachineSymbol } from "../../../components/EnvironmentMachineSymbol";
import { StatusPill } from "../../../components/StatusPill";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { cn } from "../../../lib/cn";
import { useDeviceType } from "../../../native/native-layout-metrics";
import { useAppearancePreferences } from "../../settings/appearance/AppearancePreferencesProvider";
import { ConnectionStatusDot } from "../ConnectionStatusDot";
import { connectionTone } from "../connectionTone";
import { LinkSeveralSheet } from "../LinkSeveralEnvironments";
import {
  peerEdgesForHost,
  type MobileEnvironmentMapModel,
  type MobileMapHostNode,
  type MobileMapOfferedHost,
  type MobileMapPeerEdge,
  type MobileMapRoute,
} from "./mobileEnvironmentsMap.logic";
import { useMobileEnvironmentMap } from "./useMobileEnvironmentMap";

const WIDE_BREAKPOINT = 600;
const SIDE_BY_SIDE_BREAKPOINT = 1040;

interface MapPalette {
  readonly emerald: string;
  readonly emeraldSoft: string;
  readonly emeraldBorder: string;
  readonly blue: string;
  readonly blueSoft: string;
  readonly blueBorder: string;
  readonly purple: string;
  readonly purpleSoft: string;
  readonly purpleBorder: string;
  readonly amber: string;
  readonly amberSoft: string;
  readonly amberBorder: string;
  readonly red: string;
  readonly spine: string;
  readonly mutedWire: string;
  readonly canvasBg: string;
  readonly cardBg: string;
  readonly cardBorder: string;
  readonly pillBg: string;
  readonly surfaceSubtle: string;
}

function useMapPalette(): MapPalette {
  const { themeAppearance } = useAppearancePreferences();
  const dark = themeAppearance === "dark";
  return {
    emerald: dark ? "#34d399" : "#059669",
    emeraldSoft: dark ? "rgba(52, 211, 153, 0.14)" : "rgba(5, 150, 105, 0.11)",
    emeraldBorder: dark ? "rgba(52, 211, 153, 0.48)" : "rgba(5, 150, 105, 0.36)",
    blue: dark ? "#60a5fa" : "#2563eb",
    blueSoft: dark ? "rgba(96, 165, 250, 0.14)" : "rgba(37, 99, 235, 0.10)",
    blueBorder: dark ? "rgba(96, 165, 250, 0.45)" : "rgba(37, 99, 235, 0.34)",
    purple: dark ? "#a78bfa" : "#7c3aed",
    purpleSoft: dark ? "rgba(167, 139, 250, 0.15)" : "rgba(124, 58, 237, 0.10)",
    purpleBorder: dark ? "rgba(167, 139, 250, 0.38)" : "rgba(124, 58, 237, 0.28)",
    amber: dark ? "#fbbf24" : "#d97706",
    amberSoft: dark ? "rgba(251, 191, 36, 0.14)" : "rgba(217, 119, 6, 0.11)",
    amberBorder: dark ? "rgba(251, 191, 36, 0.42)" : "rgba(217, 119, 6, 0.34)",
    red: dark ? "#f87171" : "#dc2626",
    spine: dark ? "rgba(255, 255, 255, 0.18)" : "rgba(0, 0, 0, 0.16)",
    mutedWire: dark ? "rgba(255, 255, 255, 0.22)" : "rgba(0, 0, 0, 0.20)",
    canvasBg: dark ? "#16161a" : "#ffffff",
    cardBg: dark ? "#1e1e24" : "#f7f7f9",
    cardBorder: dark ? "rgba(255, 255, 255, 0.09)" : "rgba(0, 0, 0, 0.08)",
    pillBg: dark ? "#14161a" : "#ffffff",
    surfaceSubtle: dark ? "rgba(255, 255, 255, 0.05)" : "rgba(0, 0, 0, 0.04)",
  };
}

function routeColor(route: MobileMapRoute | null, host: MobileMapHostNode, palette: MapPalette): string {
  if (!host.enabled) return palette.mutedWire;
  if (host.phase === "connecting" || host.phase === "reconnecting") return palette.amber;
  if (host.phase !== "connected") return palette.red;
  if (route?.kind === "lan" || route?.kind === "tailnet" || route?.kind === "vpn") {
    return palette.blue;
  }
  return palette.emerald;
}

function peerEdgeColor(edge: MobileMapPeerEdge, palette: MapPalette): string {
  if (edge.health.kind === "expired" || edge.health.kind === "failing") return palette.red;
  if (edge.health.kind === "unreachable" || edge.health.expiresInDays !== null) return palette.amber;
  return palette.purple;
}

function accessDisplayLabel(
  access: AuthMcpClientAccess | null,
  gt: ReturnType<typeof useGT>,
): string {
  switch (access) {
    case "full-access":
      return gt("Full access");
    case "auto":
      return gt("Auto");
    case "auto-accept-edits":
      return gt("Auto-accept edits");
    case "approval-required":
      return gt("Ask before acting");
    case "read-only":
    default:
      return gt("Read only");
  }
}

function peerHealthSummary(
  edge: MobileMapPeerEdge,
  gt: ReturnType<typeof useGT>,
): string | null {
  if (edge.health.kind === "expired") return gt("Expired");
  if (edge.health.kind === "failing") return gt("Failing");
  if (edge.health.kind === "unreachable") return gt("Unreachable");
  if (edge.health.expiresInDays !== null) {
    return gt(
      "{count, plural, one {Expires in {count}d} other {Expires in {count}d}}",
      { count: edge.health.expiresInDays },
    );
  }
  return null;
}

export function MobileEnvironmentMapView(props: {
  readonly onOpenEnvironment: (environmentId: EnvironmentId) => void;
  readonly onReconnectEnvironment: (environmentId: EnvironmentId) => void;
  readonly onAddEnvironment: () => void;
  readonly bottomInset: number;
}) {
  const gt = useGT();
  const { width: windowWidth } = useWindowDimensions();
  const deviceType = useDeviceType();
  const palette = useMapPalette();
  const { model, connectOffered } = useMobileEnvironmentMap();
  const [measuredWidth, setMeasuredWidth] = useState(0);
  const [selectedId, setSelectedId] = useState<EnvironmentId | null>(null);
  const [filterMode, setFilterMode] = useState<"all" | "linked">("all");
  const [linkingHostId, setLinkingHostId] = useState<EnvironmentId | null>(null);

  const containerWidth = measuredWidth > 0 ? measuredWidth : windowWidth;
  const isWide = containerWidth >= WIDE_BREAKPOINT;
  const isTablet = deviceType !== "phone" || isWide;
  const clientTitle =
    Platform.OS === "ios"
      ? isTablet
        ? gt("This iPad")
        : gt("This iPhone")
      : isTablet
        ? gt("This tablet")
        : gt("This phone");

  const visibleHosts =
    filterMode === "linked" ? model.hosts.filter((host) => host.peerCount > 0) : model.hosts;

  const effectiveSelectedId =
    selectedId !== null && model.hosts.some((host) => host.environmentId === selectedId)
      ? selectedId
      : (visibleHosts[0]?.environmentId ?? model.hosts[0]?.environmentId ?? null);

  const selectedHost =
    model.hosts.find((host) => host.environmentId === effectiveSelectedId) ?? null;

  if (model.hosts.length === 0 && model.offered.length === 0) {
    return (
      <View className="mx-5 items-center gap-3 rounded-[24px] bg-grouped-card px-6 py-10">
        <View className="size-12 items-center justify-center rounded-[16px] bg-subtle">
          <SymbolView
            name="point.3.connected.trianglepath.dotted"
            size={22}
            tintColorClassName="accent-icon-muted"
            type="monochrome"
          />
        </View>
        <Text className="text-center text-base font-t3-semibold text-foreground">
          <T>No machines on the map yet</T>
        </Text>
        <Text className="text-center text-sm leading-relaxed text-foreground-muted">
          <T>Add an environment to see its routes and machine-to-machine links here.</T>
        </Text>
        <Pressable
          accessibilityRole="button"
          onPress={props.onAddEnvironment}
          className="mt-1 rounded-full bg-primary px-4 py-2 active:opacity-75"
        >
          <Text className="text-xs font-t3-semibold text-primary-foreground">
            <T>Add environment</T>
          </Text>
        </Pressable>
      </View>
    );
  }

  return (
    <View
      onLayout={(event) => {
        const nextWidth = Math.round(event.nativeEvent.layout.width);
        if (nextWidth > 0 && nextWidth !== measuredWidth) {
          setMeasuredWidth(nextWidth);
        }
      }}
    >
      {isWide ? (
        <WideSplitMapLayout
          model={model}
          containerWidth={containerWidth}
          isTablet={isTablet}
          clientTitle={clientTitle}
          palette={palette}
          selectedHost={selectedHost}
          onSelectHost={setSelectedId}
          onConnectOffered={connectOffered}
          onOpenEnvironment={props.onOpenEnvironment}
          onReconnectEnvironment={props.onReconnectEnvironment}
          onStartLink={(id) => setLinkingHostId(id)}
          bottomInset={props.bottomInset}
        />
      ) : (
        <NarrowVerticalMapLayout
          model={model}
          visibleHosts={visibleHosts}
          filterMode={filterMode}
          onChangeFilter={setFilterMode}
          clientTitle={clientTitle}
          palette={palette}
          selectedHost={selectedHost}
          onSelectHost={setSelectedId}
          onConnectOffered={connectOffered}
          onOpenEnvironment={props.onOpenEnvironment}
          onReconnectEnvironment={props.onReconnectEnvironment}
          onStartLink={(id) => setLinkingHostId(id)}
          bottomInset={props.bottomInset}
        />
      )}

      {linkingHostId !== null ? (
        <LinkSeveralSheet
          environmentId={linkingHostId}
          onClose={() => setLinkingHostId(null)}
        />
      ) : null}
    </View>
  );
}

function NarrowVerticalMapLayout({
  model,
  visibleHosts,
  filterMode,
  onChangeFilter,
  clientTitle,
  palette,
  selectedHost,
  onSelectHost,
  onConnectOffered,
  onOpenEnvironment,
  onReconnectEnvironment,
  onStartLink,
  bottomInset,
}: {
  readonly model: MobileEnvironmentMapModel;
  readonly visibleHosts: ReadonlyArray<MobileMapHostNode>;
  readonly filterMode: "all" | "linked";
  readonly onChangeFilter: (mode: "all" | "linked") => void;
  readonly clientTitle: string;
  readonly palette: MapPalette;
  readonly selectedHost: MobileMapHostNode | null;
  readonly onSelectHost: (id: EnvironmentId) => void;
  readonly onConnectOffered: (id: EnvironmentId) => void;
  readonly onOpenEnvironment: (id: EnvironmentId) => void;
  readonly onReconnectEnvironment: (id: EnvironmentId) => void;
  readonly onStartLink: (id: EnvironmentId) => void;
  readonly bottomInset: number;
}) {
  const gt = useGT();
  const [stageWidth, setStageWidth] = useState(0);
  const [bodyHeight, setBodyHeight] = useState(0);
  const [cardMidY, setCardMidY] = useState<Readonly<Record<string, number>>>({});

  const visibleIdSet = new Set(visibleHosts.map((host) => host.environmentId));
  const internalVisiblePeers = model.peerEdges.filter(
    (edge) => edge.internal && visibleIdSet.has(edge.fromId) && visibleIdSet.has(edge.toId),
  );
  const maxLane = internalVisiblePeers.reduce((acc, edge) => Math.max(acc, edge.laneIndex), -1);
  const peerRailWidth = internalVisiblePeers.length > 0 ? Math.min(48, 26 + (maxLane + 1) * 10) : 6;
  const spineLeftWidth = 20;
  const topGap = 18;

  const onCardLayout = (id: string, event: LayoutChangeEvent) => {
    const { y, height } = event.nativeEvent.layout;
    const mid = Math.round(y + height / 2);
    setCardMidY((current) => (current[id] === mid ? current : { ...current, [id]: mid }));
  };

  const trunkCenterX = stageWidth > 0 ? stageWidth / 2 : 160;
  const svgHeight = Math.max(1, bodyHeight + topGap);
  const lastHostId = visibleHosts[visibleHosts.length - 1]?.environmentId;
  const lastHostY = lastHostId ? (cardMidY[lastHostId] ?? 0) + topGap : 0;
  const cardRightEdgeX = stageWidth > 0 ? stageWidth - peerRailWidth : 280;

  return (
    <View className="gap-4 px-4" style={{ paddingBottom: bottomInset }}>
      {/* Summary + Filter Strip */}
      <View className="flex-row items-center justify-between gap-2 px-1">
        <Text className="min-w-0 flex-1 text-xs font-t3-medium text-foreground-muted" numberOfLines={1}>
          {gt("{online} online · {links} peer links", {
            online: model.onlineCount,
            links: model.peerLinkCount,
          })}
        </Text>
        <View className="flex-row items-center gap-1.5">
          {(
            [
              ["all", gt("All")],
              ["linked", gt("Linked")],
            ] as const
          ).map(([mode, label]) => {
            const active = filterMode === mode;
            return (
              <Pressable
                key={mode}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                onPress={() => onChangeFilter(mode)}
                className={cn(
                  "rounded-full border px-2.5 py-1 active:opacity-75",
                  active
                    ? "border-border bg-grouped-card"
                    : "border-transparent bg-subtle",
                )}
              >
                <Text
                  className={cn(
                    "text-2xs font-t3-semibold",
                    active ? "text-foreground" : "text-foreground-muted",
                  )}
                >
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {/* Vertical Topology Stage */}
      <View
        className="overflow-hidden rounded-[24px] border border-border/70 bg-grouped-card px-3 py-4"
        onLayout={(event) => {
          const innerWidth = Math.max(0, Math.round(event.nativeEvent.layout.width - 24));
          if (innerWidth !== stageWidth) setStageWidth(innerWidth);
        }}
      >
        {/* Layer 1: Pure Client Root Node */}
        <View className="items-center">
          <View
            className="flex-row items-center gap-2.5 rounded-2xl border px-3.5 py-2.5"
            style={{
              backgroundColor: palette.surfaceSubtle,
              borderColor: palette.blueBorder,
            }}
          >
            <View
              className="size-8 items-center justify-center rounded-[10px] border"
              style={{ backgroundColor: palette.blueSoft, borderColor: palette.blueBorder }}
            >
              <SymbolView
                name="iphone"
                size={15}
                tintColorClassName="accent-primary"
                type="monochrome"
                weight="semibold"
              />
            </View>
            <View>
              <Text className="text-sm font-t3-bold text-foreground">{clientTitle}</Text>
              <Text className="text-2xs text-foreground-muted">
                <T>Client only · No local server</T>
              </Text>
            </View>
          </View>
        </View>

        {/* Layer 2: Spine Bus + Full-Width Host Cards + Right Peer-Link Rail */}
        {visibleHosts.length === 0 ? (
          <View className="mt-5 items-center py-4">
            <Text className="text-xs text-foreground-muted">
              <T>No peer-linked machines yet.</T>
            </Text>
          </View>
        ) : (
          <View
            className="relative"
            style={{ marginTop: topGap, paddingLeft: spineLeftWidth, paddingRight: peerRailWidth }}
            onLayout={(event) => {
              const nextHeight = Math.round(event.nativeEvent.layout.height);
              if (nextHeight !== bodyHeight) setBodyHeight(nextHeight);
            }}
          >
            {stageWidth > 0 && bodyHeight > 0 ? (
              <Svg
                pointerEvents="none"
                width={stageWidth}
                height={svgHeight}
                style={{ position: "absolute", top: -topGap, left: 0 }}
              >
                {/* Main vertical spine from client root to last host */}
                {lastHostY > topGap ? (
                  <Path
                    d={`M ${trunkCenterX} 0 L ${trunkCenterX} 6 Q ${trunkCenterX} 12 ${Math.max(18, trunkCenterX - 6)} 12 L 16 12 Q 8 12 8 20 L 8 ${lastHostY - 6}`}
                    fill="none"
                    stroke={palette.spine}
                    strokeWidth={1.6}
                  />
                ) : null}

                {/* Individual host branches */}
                {visibleHosts.map((host) => {
                  const mid = cardMidY[host.environmentId];
                  if (mid === undefined) return null;
                  const y = mid + topGap;
                  const wireColor = routeColor(host.primaryRoute, host, palette);
                  const isSelected = selectedHost?.environmentId === host.environmentId;
                  const dashed = !host.enabled || host.phase !== "connected";
                  return (
                    <Path
                      key={`branch:${host.environmentId}`}
                      d={`M 8 ${y - 6} Q 8 ${y} 14 ${y} L ${spineLeftWidth} ${y}`}
                      fill="none"
                      stroke={wireColor}
                      strokeWidth={isSelected ? 2.4 : 1.8}
                      strokeDasharray={dashed ? "4 3" : undefined}
                    />
                  );
                })}
                {visibleHosts.map((host) => {
                  const mid = cardMidY[host.environmentId];
                  if (mid === undefined) return null;
                  const y = mid + topGap;
                  const wireColor = routeColor(host.primaryRoute, host, palette);
                  return (
                    <Circle
                      key={`dot:${host.environmentId}`}
                      cx={8}
                      cy={y - 6}
                      r={selectedHost?.environmentId === host.environmentId ? 3 : 2.3}
                      fill={wireColor}
                    />
                  );
                })}

                {/* Right-side Peer-Link Rail */}
                {internalVisiblePeers.map((edge, idx) => {
                  const yFromRaw = cardMidY[edge.fromId];
                  const yToRaw = cardMidY[edge.toId];
                  if (yFromRaw === undefined || yToRaw === undefined) return null;
                  const offset = (idx % 2 === 0 ? -5 : 5);
                  const yFrom = yFromRaw + topGap + offset;
                  const yTo = yToRaw + topGap + offset;
                  const railX = Math.min(stageWidth - 5, cardRightEdgeX + 12 + edge.laneIndex * 10);
                  const stroke = peerEdgeColor(edge, palette);
                  const focused =
                    selectedHost === null ||
                    selectedHost.environmentId === edge.fromId ||
                    selectedHost.environmentId === edge.toId;
                  const topY = Math.min(yFrom, yTo);
                  const bottomY = Math.max(yFrom, yTo);
                  const r = Math.min(7, (bottomY - topY) / 2);
                  const d = `M ${cardRightEdgeX} ${topY} L ${railX - r} ${topY} Q ${railX} ${topY} ${railX} ${topY + r} L ${railX} ${bottomY - r} Q ${railX} ${bottomY} ${railX - r} ${bottomY} L ${cardRightEdgeX} ${bottomY}`;
                  return (
                    <Path
                      key={edge.id}
                      d={d}
                      fill="none"
                      stroke={stroke}
                      strokeWidth={focused ? 2.2 : 1.4}
                      strokeOpacity={focused ? 1 : 0.35}
                      strokeDasharray={edge.needsAttention ? "4 3" : undefined}
                    />
                  );
                })}
                {internalVisiblePeers.map((edge, idx) => {
                  const yFromRaw = cardMidY[edge.fromId];
                  const yToRaw = cardMidY[edge.toId];
                  if (yFromRaw === undefined || yToRaw === undefined) return null;
                  const offset = idx % 2 === 0 ? -5 : 5;
                  const yFrom = yFromRaw + topGap + offset;
                  const yTo = yToRaw + topGap + offset;
                  const stroke = peerEdgeColor(edge, palette);
                  if (edge.bidirectional) {
                    return (
                      <Circle
                        key={`pdot-a:${edge.id}`}
                        cx={cardRightEdgeX + 1}
                        cy={yFrom}
                        r={2.8}
                        fill={stroke}
                      />
                    );
                  }
                  return (
                    <Polygon
                      key={`parrow:${edge.id}`}
                      points={`${cardRightEdgeX},${yTo} ${cardRightEdgeX + 6},${yTo - 3.5} ${cardRightEdgeX + 6},${yTo + 3.5}`}
                      fill={stroke}
                    />
                  );
                })}
              </Svg>
            ) : null}

            <View className="gap-2.5">
              {visibleHosts.map((host) => {
                const isSelected = selectedHost?.environmentId === host.environmentId;
                const isNeighbor =
                  selectedHost !== null &&
                  !isSelected &&
                  model.peerEdges.some(
                    (edge) =>
                      (edge.fromId === selectedHost.environmentId &&
                        edge.toId === host.environmentId) ||
                      (edge.toId === selectedHost.environmentId &&
                        edge.fromId === host.environmentId),
                  );
                const dimmed = selectedHost !== null && !isSelected && !isNeighbor && model.peerEdges.length > 0;
                return (
                  <View
                    key={host.environmentId}
                    onLayout={(event) => onCardLayout(host.environmentId, event)}
                  >
                    <HostTopologyCard
                      host={host}
                      selected={isSelected}
                      dimmed={dimmed}
                      palette={palette}
                      onPress={() => onSelectHost(host.environmentId)}
                    />
                  </View>
                );
              })}
            </View>
          </View>
        )}

        {/* Offered (Unadded) T4 Connect Machines */}
        {model.offered.length > 0 && filterMode === "all" ? (
          <View className="mt-3.5 gap-2 border-t border-border/50 pt-3">
            <Text className="px-1 text-2xs font-t3-semibold uppercase tracking-wide text-foreground-muted">
              <T>Available on T4 Connect</T>
            </Text>
            {model.offered.map((offered) => (
              <OfferedHostRow
                key={offered.environmentId}
                offered={offered}
                onConnect={() => onConnectOffered(offered.environmentId)}
              />
            ))}
          </View>
        ) : null}

        {/* Legend Strip */}
        <MapLegend palette={palette} compact />
      </View>

      {/* Bottom Focused Inspector Card */}
      {selectedHost !== null ? (
        <HostInspectorCard
          host={selectedHost}
          peerEdges={peerEdgesForHost(model.peerEdges, selectedHost.environmentId)}
          palette={palette}
          onOpenEnvironment={() => onOpenEnvironment(selectedHost.environmentId)}
          onReconnect={() => onReconnectEnvironment(selectedHost.environmentId)}
          onStartLink={() => onStartLink(selectedHost.environmentId)}
        />
      ) : null}
    </View>
  );
}

function WideSplitMapLayout({
  model,
  containerWidth,
  isTablet,
  clientTitle,
  palette,
  selectedHost,
  onSelectHost,
  onConnectOffered,
  onOpenEnvironment,
  onReconnectEnvironment,
  onStartLink,
  bottomInset,
}: {
  readonly model: MobileEnvironmentMapModel;
  readonly containerWidth: number;
  readonly isTablet: boolean;
  readonly clientTitle: string;
  readonly palette: MapPalette;
  readonly selectedHost: MobileMapHostNode | null;
  readonly onSelectHost: (id: EnvironmentId) => void;
  readonly onConnectOffered: (id: EnvironmentId) => void;
  readonly onOpenEnvironment: (id: EnvironmentId) => void;
  readonly onReconnectEnvironment: (id: EnvironmentId) => void;
  readonly onStartLink: (id: EnvironmentId) => void;
  readonly bottomInset: number;
}) {
  const gt = useGT();
  const [viewportWidth, setViewportWidth] = useState(0);
  const [zoomOverride, setZoomOverride] = useState<number | null>(null);

  const sideBySide = containerWidth >= SIDE_BY_SIDE_BREAKPOINT;

  const clientW = 128;
  const clientH = 62;
  const clientX = 16;
  const hostX = 240;
  const hostW = 192;
  const hostH = 66;
  const rowStep = 78;
  const topPad = 40;

  const totalRows = model.hosts.length + model.offered.length;
  const canvasHeight = Math.max(240, topPad + Math.max(1, totalRows) * rowStep + 18);
  const clientY = Math.max(
    topPad,
    Math.round(topPad + ((Math.max(1, totalRows) - 1) * rowStep + hostH) / 2 - clientH / 2),
  );
  const clientCenterY = clientY + clientH / 2;

  const internalPeers = model.peerEdges.filter((edge) => edge.internal);
  const maxLane = internalPeers.reduce((acc, edge) => Math.max(acc, edge.laneIndex), -1);
  const peerBaseReach = 74;
  const peerLaneStep = 56;
  const peerAreaWidth =
    internalPeers.length > 0 ? 156 + Math.max(0, maxLane) * peerLaneStep : 24;
  const canvasWidth = hostX + hostW + peerAreaWidth;

  const estimatedViewportW = Math.max(
    320,
    sideBySide ? containerWidth - 356 : containerWidth - 34,
  );
  const effectiveViewportW = viewportWidth > 0 ? viewportWidth : estimatedViewportW;
  const fitScale = Math.min(1, Math.max(0.55, (effectiveViewportW - 8) / canvasWidth));
  const zoom = zoomOverride ?? fitScale;
  const scaledW = Math.round(canvasWidth * zoom);
  const scaledH = Math.round(canvasHeight * zoom);
  const needsHorizontalScroll = scaledW > effectiveViewportW + 2;
  const maxStageHeight = sideBySide ? 540 : 440;
  const needsVerticalScroll = scaledH > maxStageHeight;

  const hostIndexById = new Map(model.hosts.map((host, index) => [host.environmentId, index]));

  const canvasStage = (
    <View
      style={{
        width: scaledW,
        height: scaledH,
        overflow: "hidden",
      }}
    >
      <View
        style={{
          position: "absolute",
          width: canvasWidth,
          height: canvasHeight,
          left: (scaledW - canvasWidth) / 2,
          top: (scaledH - canvasHeight) / 2,
          transform: [{ scale: zoom }],
        }}
      >
        {/* Column Labels */}
        <Text
          className="text-2xs font-t3-semibold uppercase tracking-wider text-foreground-muted"
          style={{ position: "absolute", top: 14, left: clientX }}
        >
          <T>This client</T>
        </Text>
        <Text
          className="text-2xs font-t3-semibold uppercase tracking-wider text-foreground-muted"
          style={{ position: "absolute", top: 14, left: hostX }}
        >
          <T>Environments</T>
        </Text>
        {internalPeers.length > 0 ? (
          <Text
            className="text-2xs font-t3-semibold uppercase tracking-wider text-foreground-muted"
            style={{ position: "absolute", top: 14, left: hostX + hostW + 16 }}
          >
            <T>Peer links</T>
          </Text>
        ) : null}

        {/* Edges SVG */}
        <Svg
          pointerEvents="none"
          width={canvasWidth}
          height={canvasHeight}
          style={{ position: "absolute", top: 0, left: 0 }}
        >
          {model.hosts.map((host, index) => {
            const targetY = topPad + index * rowStep + hostH / 2;
            const startX = clientX + clientW;
            const midX = (startX + hostX) / 2;
            const wireColor = routeColor(host.primaryRoute, host, palette);
            const isSelected = selectedHost?.environmentId === host.environmentId;
            const dashed = !host.enabled || host.phase !== "connected";
            return (
              <Path
                key={`route:${host.environmentId}`}
                d={`M ${startX} ${clientCenterY} C ${midX} ${clientCenterY}, ${midX} ${targetY}, ${hostX} ${targetY}`}
                fill="none"
                stroke={wireColor}
                strokeWidth={isSelected ? 2.5 : 1.8}
                strokeDasharray={dashed ? "5 4" : undefined}
              />
            );
          })}

          {model.offered.map((offered, index) => {
            const rowIndex = model.hosts.length + index;
            const targetY = topPad + rowIndex * rowStep + hostH / 2;
            const startX = clientX + clientW;
            const midX = (startX + hostX) / 2;
            return (
              <Path
                key={`offered:${offered.environmentId}`}
                d={`M ${startX} ${clientCenterY} C ${midX} ${clientCenterY}, ${midX} ${targetY}, ${hostX} ${targetY}`}
                fill="none"
                stroke={palette.mutedWire}
                strokeWidth={1.4}
                strokeDasharray="4 4"
              />
            );
          })}

          {internalPeers.map((edge) => {
            const fromIdx = hostIndexById.get(edge.fromId);
            const toIdx = hostIndexById.get(edge.toId);
            if (fromIdx === undefined || toIdx === undefined) return null;
            const y1 = topPad + fromIdx * rowStep + hostH / 2 + (edge.laneIndex % 2 === 0 ? -5 : 5);
            const y2 = topPad + toIdx * rowStep + hostH / 2 + (edge.laneIndex % 2 === 0 ? -5 : 5);
            const startX = hostX + hostW;
            const ctrlX = startX + peerBaseReach + edge.laneIndex * peerLaneStep;
            const stroke = peerEdgeColor(edge, palette);
            const focused =
              selectedHost === null ||
              selectedHost.environmentId === edge.fromId ||
              selectedHost.environmentId === edge.toId;
            return (
              <Path
                key={`arc:${edge.id}`}
                d={`M ${startX} ${y1} C ${ctrlX} ${y1}, ${ctrlX} ${y2}, ${startX} ${y2}`}
                fill="none"
                stroke={stroke}
                strokeWidth={focused ? 2.4 : 1.5}
                strokeOpacity={focused ? 1 : 0.35}
                strokeDasharray={edge.needsAttention ? "6 4" : undefined}
              />
            );
          })}
          {internalPeers.map((edge) => {
            const fromIdx = hostIndexById.get(edge.fromId);
            const toIdx = hostIndexById.get(edge.toId);
            if (fromIdx === undefined || toIdx === undefined) return null;
            const y1 = topPad + fromIdx * rowStep + hostH / 2 + (edge.laneIndex % 2 === 0 ? -5 : 5);
            const y2 = topPad + toIdx * rowStep + hostH / 2 + (edge.laneIndex % 2 === 0 ? -5 : 5);
            const startX = hostX + hostW;
            const stroke = peerEdgeColor(edge, palette);
            if (edge.bidirectional) {
              return (
                <Circle
                  key={`arcdot:${edge.id}`}
                  cx={startX + 1}
                  cy={y1}
                  r={3.2}
                  fill={stroke}
                />
              );
            }
            return (
              <Polygon
                key={`arcarrow:${edge.id}`}
                points={`${startX},${y2} ${startX + 8},${y2 - 4} ${startX + 8},${y2 + 4}`}
                fill={stroke}
              />
            );
          })}
        </Svg>

        {/* Client Root Node */}
        <View
          className="flex-row items-center gap-2 rounded-2xl border px-2.5 py-2.5"
          style={{
            position: "absolute",
            left: clientX,
            top: clientY,
            width: clientW,
            height: clientH,
            backgroundColor: palette.cardBg,
            borderColor: palette.blueBorder,
          }}
        >
          <View
            className="size-8 shrink-0 items-center justify-center rounded-[10px] border"
            style={{ backgroundColor: palette.blueSoft, borderColor: palette.blueBorder }}
          >
            <SymbolView
              name={isTablet ? "ipad" : "iphone"}
              size={15}
              tintColorClassName="accent-primary"
              type="monochrome"
              weight="semibold"
            />
          </View>
          <View className="min-w-0 flex-1">
            <Text className="text-sm font-t3-bold text-foreground" numberOfLines={1}>
              {clientTitle}
            </Text>
            <Text className="text-2xs text-foreground-muted" numberOfLines={1}>
              <T>Client only</T>
            </Text>
          </View>
        </View>

        {/* Route Transport Pills placed along each wire's Bézier at t=0.64 to avoid vertical overlap */}
        {model.hosts.map((host, index) => {
          const startX = clientX + clientW;
          const midX = (startX + hostX) / 2;
          const targetY = topPad + index * rowStep + hostH / 2;
          const t = 0.64;
          const u = 1 - t;
          const pillX =
            u * u * u * startX +
            3 * u * u * t * midX +
            3 * u * t * t * midX +
            t * t * t * hostX;
          const pillY = (u * u * u + 3 * u * u * t) * clientCenterY + (3 * u * t * t + t * t * t) * targetY;
          const wireColor = routeColor(host.primaryRoute, host, palette);
          const label =
            host.primaryRoute?.label ?? (host.isRelayManaged ? "T4 Connect" : gt("Direct"));
          return (
            <View
              key={`rpill:${host.environmentId}`}
              pointerEvents="none"
              className="rounded-full border px-2 py-0.5"
              style={{
                position: "absolute",
                left: Math.max(startX + 4, Math.min(hostX - 76, pillX - 36)),
                top: pillY - 10,
                backgroundColor: palette.pillBg,
                borderColor: wireColor,
              }}
            >
              <Text className="text-2xs font-t3-semibold" style={{ color: wireColor }} numberOfLines={1}>
                {label}
              </Text>
            </View>
          );
        })}

        {/* Peer-Link Pills on Arcs */}
        {internalPeers.map((edge) => {
          const fromIdx = hostIndexById.get(edge.fromId);
          const toIdx = hostIndexById.get(edge.toId);
          if (fromIdx === undefined || toIdx === undefined) return null;
          const y1 = topPad + fromIdx * rowStep + hostH / 2;
          const y2 = topPad + toIdx * rowStep + hostH / 2;
          const midY = (y1 + y2) / 2;
          const arcApexX = hostX + hostW + (peerBaseReach + edge.laneIndex * peerLaneStep) * 0.75;
          const stroke = peerEdgeColor(edge, palette);
          const healthText = peerHealthSummary(edge, gt);
          const pillText = `${edge.bidirectional ? "⇄" : "→"} ${healthText ?? accessDisplayLabel(edge.access, gt)}`;
          return (
            <View
              key={`ppill:${edge.id}`}
              pointerEvents="none"
              className="rounded-full border px-2 py-0.5"
              style={{
                position: "absolute",
                left: Math.max(hostX + hostW + 8, Math.min(canvasWidth - 92, arcApexX - 32)),
                top: midY - 10,
                backgroundColor: palette.pillBg,
                borderColor: stroke,
              }}
            >
              <Text className="text-2xs font-t3-semibold" style={{ color: stroke }} numberOfLines={1}>
                {pillText}
              </Text>
            </View>
          );
        })}

        {/* Host Nodes */}
        {model.hosts.map((host, index) => {
          const y = topPad + index * rowStep;
          const isSelected = selectedHost?.environmentId === host.environmentId;
          return (
            <Pressable
              key={host.environmentId}
              accessibilityRole="button"
              accessibilityState={{ selected: isSelected }}
              onPress={() => onSelectHost(host.environmentId)}
              className="flex-row items-center gap-2.5 rounded-2xl border px-3 py-2 active:opacity-80"
              style={{
                position: "absolute",
                left: hostX,
                top: y,
                width: hostW,
                height: hostH,
                backgroundColor: isSelected ? palette.emeraldSoft : palette.cardBg,
                borderColor: isSelected ? palette.emeraldBorder : palette.cardBorder,
              }}
            >
              <View className="size-8 shrink-0 items-center justify-center rounded-[10px] bg-subtle">
                <EnvironmentMachineSymbol
                  kind={host.machine}
                  size={15}
                  tintColorClassName="accent-foreground"
                />
              </View>
              <View className="min-w-0 flex-1 gap-0.5">
                <View className="flex-row items-center gap-1.5">
                  <Text className="shrink text-sm font-t3-bold text-foreground" numberOfLines={1}>
                    {host.label}
                  </Text>
                  <ConnectionStatusDot
                    state={host.enabled ? host.phase : "available"}
                    pulse={
                      host.enabled &&
                      (host.phase === "connecting" || host.phase === "reconnecting")
                    }
                    size={7}
                  />
                </View>
                <Text className="text-2xs text-foreground-muted" numberOfLines={1}>
                  {host.peerCount > 0
                    ? gt("{routes} routes · {peers} links", {
                        routes: host.routes.length,
                        peers: host.peerCount,
                      })
                    : (host.primaryRoute?.label ?? (host.isRelayManaged ? "T4 Connect" : gt("Direct")))}
                </Text>
              </View>
            </Pressable>
          );
        })}

        {/* Offered T4 Connect Nodes */}
        {model.offered.map((offered, index) => {
          const rowIndex = model.hosts.length + index;
          const y = topPad + rowIndex * rowStep;
          return (
            <Pressable
              key={offered.environmentId}
              accessibilityRole="button"
              onPress={() => onConnectOffered(offered.environmentId)}
              className="flex-row items-center gap-2.5 rounded-2xl border border-dashed border-border px-3 py-2 active:opacity-75"
              style={{
                position: "absolute",
                left: hostX,
                top: y,
                width: hostW,
                height: hostH,
                backgroundColor: palette.surfaceSubtle,
              }}
            >
              <View className="size-8 shrink-0 items-center justify-center rounded-[10px] bg-subtle">
                <EnvironmentMachineSymbol
                  kind={offered.machine}
                  size={15}
                  tintColorClassName="accent-foreground-muted"
                />
              </View>
              <View className="min-w-0 flex-1 gap-0.5">
                <Text className="text-sm font-t3-semibold text-foreground-muted" numberOfLines={1}>
                  {offered.label}
                </Text>
                <Text className="text-2xs text-primary" numberOfLines={1}>
                  <T>T4 Connect · Tap to add</T>
                </Text>
              </View>
            </Pressable>
          );
        })}
      </View>
    </View>
  );

  return (
    <View
      className={cn(sideBySide ? "flex-row items-start gap-4 px-5" : "gap-3 px-4")}
      style={{ paddingBottom: bottomInset }}
    >
      {/* Full-Width Horizontal Topology Canvas */}
      <View
        className={cn(
          "overflow-hidden rounded-[24px] border border-border/70 bg-grouped-card",
          sideBySide && "min-w-0 flex-1",
        )}
        onLayout={(event) => {
          const nextW = Math.round(event.nativeEvent.layout.width);
          if (nextW > 0 && nextW !== viewportWidth) {
            setViewportWidth(nextW);
          }
        }}
      >
        {needsHorizontalScroll ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{ flexGrow: 1, justifyContent: "center" }}
          >
            {needsVerticalScroll ? (
              <ScrollView
                showsVerticalScrollIndicator={false}
                style={{ maxHeight: maxStageHeight }}
              >
                {canvasStage}
              </ScrollView>
            ) : (
              canvasStage
            )}
          </ScrollView>
        ) : needsVerticalScroll ? (
          <ScrollView
            showsVerticalScrollIndicator={false}
            style={{ maxHeight: maxStageHeight }}
            contentContainerStyle={{ alignItems: "center" }}
          >
            {canvasStage}
          </ScrollView>
        ) : (
          <View className="items-center">{canvasStage}</View>
        )}

        {/* Bottom Controls & Legend */}
        <View className="flex-row flex-wrap items-center justify-between gap-2 border-t border-border/50 px-3.5 py-2.5">
          <View className="flex-row items-center gap-1 rounded-full border border-border bg-subtle px-2 py-1">
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt("Zoom out")}
              onPress={() =>
                setZoomOverride(Math.max(0.55, Math.round((zoom - 0.15) * 100) / 100))
              }
              className="px-2 py-0.5 active:opacity-60"
            >
              <Text className="text-xs font-t3-bold text-foreground">−</Text>
            </Pressable>
            <Text className="min-w-[38px] text-center text-2xs font-t3-semibold text-foreground-muted">
              {`${Math.round(zoom * 100)}%`}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt("Zoom in")}
              onPress={() =>
                setZoomOverride(Math.min(1.4, Math.round((zoom + 0.15) * 100) / 100))
              }
              className="px-2 py-0.5 active:opacity-60"
            >
              <Text className="text-xs font-t3-bold text-foreground">+</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={() => setZoomOverride(null)}
              className="ml-1 border-l border-border pl-2 pr-1 active:opacity-60"
            >
              <Text className="text-2xs font-t3-semibold text-foreground-muted">
                <T>Fit</T>
              </Text>
            </Pressable>
          </View>
          <MapLegend palette={palette} />
        </View>
      </View>

      {/* Focused Host Inspector (Side panel on ultra-wide fullscreen, sleek horizontal bar below on iPad sheet) */}
      {selectedHost !== null ? (
        <View className={sideBySide ? "w-[300px] shrink-0" : undefined}>
          <HostInspectorCard
            host={selectedHost}
            peerEdges={peerEdgesForHost(model.peerEdges, selectedHost.environmentId)}
            palette={palette}
            layout={sideBySide ? "vertical" : "horizontal"}
            onOpenEnvironment={() => onOpenEnvironment(selectedHost.environmentId)}
            onReconnect={() => onReconnectEnvironment(selectedHost.environmentId)}
            onStartLink={() => onStartLink(selectedHost.environmentId)}
          />
        </View>
      ) : null}
    </View>
  );
}

function HostTopologyCard({
  host,
  selected,
  dimmed,
  palette,
  onPress,
}: {
  readonly host: MobileMapHostNode;
  readonly selected: boolean;
  readonly dimmed: boolean;
  readonly palette: MapPalette;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const showSystemName = host.systemLabel !== "" && host.systemLabel !== host.label;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      onPress={onPress}
      className="gap-2 rounded-2xl border p-3 active:opacity-80"
      style={{
        backgroundColor: selected ? palette.emeraldSoft : palette.cardBg,
        borderColor: selected ? palette.emeraldBorder : palette.cardBorder,
        opacity: dimmed ? 0.68 : 1,
      }}
    >
      <View className="flex-row items-center gap-2.5">
        <View className="size-8 shrink-0 items-center justify-center rounded-[10px] bg-subtle">
          <EnvironmentMachineSymbol
            kind={host.machine}
            size={15}
            tintColorClassName="accent-foreground"
          />
        </View>
        <View className="min-w-0 flex-1 gap-0.5">
          <View className="flex-row items-center gap-1.5">
            <Text className="shrink text-sm font-t3-bold text-foreground" numberOfLines={1}>
              {host.label}
            </Text>
            <ConnectionStatusDot
              state={host.enabled ? host.phase : "available"}
              pulse={host.enabled && (host.phase === "connecting" || host.phase === "reconnecting")}
              size={7}
            />
          </View>
          <Text className="text-2xs text-foreground-muted" numberOfLines={1}>
            {showSystemName
              ? host.systemLabel
              : !host.enabled
                ? gt("Off", { $context: "environment is switched off" })
                : host.phase === "connected"
                  ? gt("Connected")
                  : host.phase === "connecting" || host.phase === "reconnecting"
                    ? gt("Connecting…")
                    : gt("Offline")}
          </Text>
        </View>

        {host.peerCount > 0 ? (
          <View
            className="rounded-full border px-2 py-0.5"
            style={{
              backgroundColor: host.hasAttentionPeer ? palette.amberSoft : palette.purpleSoft,
              borderColor: host.hasAttentionPeer ? palette.amberBorder : palette.purpleBorder,
            }}
          >
            <Text
              className="text-2xs font-t3-bold"
              style={{ color: host.hasAttentionPeer ? palette.amber : palette.purple }}
            >
              {host.hasAttentionPeer ? `⇄ ${host.peerCount} !` : `⇄ ${host.peerCount}`}
            </Text>
          </View>
        ) : null}
      </View>

      {host.routes.length > 0 ? (
        <View className="flex-row flex-wrap items-center gap-1.5">
          {host.routes.map((route) => {
            const isInUse = route.state === "in-use";
            const isLanLike = route.kind === "lan" || route.kind === "tailnet" || route.kind === "vpn";
            const accent = isInUse
              ? isLanLike
                ? { bg: palette.blueSoft, border: palette.blueBorder, text: palette.blue }
                : { bg: palette.emeraldSoft, border: palette.emeraldBorder, text: palette.emerald }
              : route.state === "refused"
                ? { bg: "transparent", border: palette.red, text: palette.red }
                : { bg: "transparent", border: palette.cardBorder, text: undefined };
            return (
              <View
                key={route.id}
                className={cn(
                  "flex-row items-center gap-1 rounded-full border px-2 py-0.5",
                  !isInUse && "border-dashed",
                )}
                style={{ backgroundColor: accent.bg, borderColor: accent.border }}
              >
                {isInUse ? (
                  <View
                    className="size-1.5 rounded-full"
                    style={{ backgroundColor: accent.text }}
                  />
                ) : null}
                <Text
                  className={cn(
                    "text-2xs font-t3-semibold",
                    accent.text === undefined && "text-foreground-muted",
                  )}
                  style={accent.text ? { color: accent.text } : undefined}
                  numberOfLines={1}
                >
                  {isInUse
                    ? `${route.label}${route.address && route.kind === "lan" ? ` · ${route.address}` : ""}`
                    : `${route.label} · ${route.state === "standby" ? gt("Standby", { $context: "a network route that is saved but not carrying traffic" }) : route.state === "refused" ? gt("Refused") : gt("Idle")}`}
                </Text>
              </View>
            );
          })}
        </View>
      ) : null}
    </Pressable>
  );
}

function OfferedHostRow({
  offered,
  onConnect,
}: {
  readonly offered: MobileMapOfferedHost;
  readonly onConnect: () => void;
}) {
  const gt = useGT();
  return (
    <View className="flex-row items-center gap-2.5 rounded-2xl border border-dashed border-border px-3 py-2.5">
      <View className="size-8 shrink-0 items-center justify-center rounded-[10px] bg-subtle">
        <EnvironmentMachineSymbol
          kind={offered.machine}
          size={15}
          tintColorClassName="accent-foreground-muted"
        />
      </View>
      <View className="min-w-0 flex-1">
        <Text className="text-sm font-t3-semibold text-foreground" numberOfLines={1}>
          {offered.label}
        </Text>
        <Text className="text-2xs text-foreground-muted" numberOfLines={1}>
          {offered.availability === "online"
            ? gt("Online on T4 Connect")
            : offered.availability === "checking"
              ? gt("Checking status…")
              : gt("Offline on T4 Connect")}
        </Text>
      </View>
      <Pressable
        accessibilityRole="button"
        onPress={onConnect}
        className="rounded-full bg-primary/15 px-3 py-1.5 active:opacity-75"
      >
        <Text className="text-xs font-t3-semibold text-primary">
          <T>Add</T>
        </Text>
      </Pressable>
    </View>
  );
}

function HostInspectorCard({
  host,
  peerEdges,
  palette,
  layout = "vertical",
  onOpenEnvironment,
  onReconnect,
  onStartLink,
}: {
  readonly host: MobileMapHostNode;
  readonly peerEdges: ReadonlyArray<MobileMapPeerEdge>;
  readonly palette: MapPalette;
  readonly layout?: "vertical" | "horizontal";
  readonly onOpenEnvironment: () => void;
  readonly onReconnect: () => void;
  readonly onStartLink: () => void;
}) {
  const gt = useGT();
  const statusPill = !host.enabled
    ? { pillClassName: "bg-subtle", textClassName: "text-foreground-muted", label: gt("Off", { $context: "environment is switched off" }) }
    : host.phase === "connected"
      ? { ...connectionTone("connected"), label: gt("Connected") }
      : host.phase === "connecting" || host.phase === "reconnecting"
        ? { ...connectionTone("connecting"), label: gt("Connecting") }
        : { ...connectionTone("error"), label: gt("Offline") };

  const horizontal = layout === "horizontal";

  return (
    <View className="gap-3 rounded-[22px] border border-border/80 bg-grouped-card p-4">
      <View className="flex-row flex-wrap items-center justify-between gap-2">
        <View className="min-w-0 flex-1 flex-row items-center gap-2">
          <Text className="shrink text-base font-t3-bold text-foreground" numberOfLines={1}>
            {host.label}
          </Text>
          <StatusPill {...statusPill} size="compact" />
          {horizontal && host.serverVersion ? (
            <Text className="text-xs text-foreground-muted" numberOfLines={1}>
              {`· v${host.serverVersion}`}
            </Text>
          ) : null}
        </View>

        <View className="flex-row items-center gap-2">
          {horizontal ? (
            <>
              {host.canLink ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={onStartLink}
                  className="flex-row items-center gap-1 rounded-full bg-primary/15 px-3 py-1.5 active:opacity-75"
                >
                  <SymbolView
                    name="plus"
                    size={11}
                    tintColorClassName="accent-primary"
                    type="monochrome"
                    weight="bold"
                  />
                  <Text className="text-xs font-t3-semibold text-primary" numberOfLines={1}>
                    <T>Link machines</T>
                  </Text>
                </Pressable>
              ) : null}

              <Pressable
                accessibilityRole="button"
                disabled={!host.enabled}
                onPress={onReconnect}
                className={cn(
                  "flex-row items-center gap-1 rounded-full bg-subtle px-3 py-1.5 active:opacity-75",
                  !host.enabled && "opacity-40",
                )}
              >
                <SymbolView
                  name="arrow.clockwise"
                  size={11}
                  tintColorClassName="accent-foreground"
                  type="monochrome"
                  weight="semibold"
                />
                <Text className="text-xs font-t3-semibold text-foreground" numberOfLines={1}>
                  <T>Reconnect</T>
                </Text>
              </Pressable>
            </>
          ) : null}

          <Pressable
            accessibilityRole="button"
            onPress={onOpenEnvironment}
            className="flex-row items-center gap-0.5 py-1 pl-2 active:opacity-70"
          >
            <Text className="text-xs font-t3-semibold text-primary">
              <T>Details</T>
            </Text>
            <SymbolView
              name="chevron.right"
              size={11}
              tintColorClassName="accent-primary"
              type="monochrome"
              weight="semibold"
            />
          </Pressable>
        </View>
      </View>

      {!horizontal && host.serverVersion ? (
        <Text className="text-xs text-foreground-muted">
          {`T4 Code v${host.serverVersion}`}
        </Text>
      ) : null}

      {/* Peer Links Breakdown */}
      <View className="gap-1.5">
        <Text className="text-2xs font-t3-semibold uppercase tracking-wide text-foreground-muted">
          <T>Peer links</T>
        </Text>
        {peerEdges.length === 0 ? (
          <View className="rounded-xl bg-subtle/60 px-3 py-2.5">
            <Text className="text-xs text-foreground-muted">
              <T>No machines linked to this environment yet.</T>
            </Text>
          </View>
        ) : (
          <View className={horizontal ? "flex-row flex-wrap gap-2" : "gap-1.5"}>
            {peerEdges.map((edge) => {
              const peerLabel = edge.fromId === host.environmentId ? edge.toLabel : edge.fromLabel;
              const direction = edge.bidirectional
                ? "⇄"
                : edge.fromId === host.environmentId
                  ? "→"
                  : "←";
              const color = peerEdgeColor(edge, palette);
              const healthText = peerHealthSummary(edge, gt);
              return (
                <View
                  key={edge.id}
                  className={cn(
                    "flex-row items-center justify-between gap-2.5 rounded-xl bg-subtle/60 px-3 py-2",
                    horizontal && "min-w-[200px] grow",
                  )}
                >
                  <View className="min-w-0 flex-1 flex-row items-center gap-2">
                    <Text className="text-sm font-t3-bold" style={{ color }}>
                      {direction}
                    </Text>
                    <Text
                      className="min-w-0 flex-1 text-xs font-t3-semibold text-foreground"
                      numberOfLines={1}
                    >
                      {peerLabel}
                    </Text>
                  </View>
                  <View className="shrink-0 flex-row items-center gap-2">
                    <Text
                      className="text-2xs font-t3-medium"
                      style={{ color: healthText ? color : undefined }}
                    >
                      {healthText ?? accessDisplayLabel(edge.access, gt)}
                    </Text>
                    <AccessMeterBars level={edge.accessLevel} color={color} />
                  </View>
                </View>
              );
            })}
          </View>
        )}
      </View>

      {/* Quick Actions (Vertical layout only; horizontal layout renders them inline in the header) */}
      {!horizontal ? (
        <View className="flex-row items-center gap-2 pt-0.5">
          {host.canLink ? (
            <Pressable
              accessibilityRole="button"
              onPress={onStartLink}
              className="min-h-[38px] flex-1 flex-row items-center justify-center gap-1.5 rounded-xl bg-primary/15 px-3 py-2 active:opacity-75"
            >
              <SymbolView
                name="plus"
                size={12}
                tintColorClassName="accent-primary"
                type="monochrome"
                weight="bold"
              />
              <Text className="text-xs font-t3-semibold text-primary" numberOfLines={1}>
                <T>Link machines</T>
              </Text>
            </Pressable>
          ) : null}

          <Pressable
            accessibilityRole="button"
            disabled={!host.enabled}
            onPress={onReconnect}
            className={cn(
              "min-h-[38px] flex-1 flex-row items-center justify-center gap-1.5 rounded-xl bg-subtle px-3 py-2 active:opacity-75",
              !host.enabled && "opacity-40",
            )}
          >
            <SymbolView
              name="arrow.clockwise"
              size={12}
              tintColorClassName="accent-foreground"
              type="monochrome"
              weight="semibold"
            />
            <Text className="text-xs font-t3-semibold text-foreground" numberOfLines={1}>
              <T>Reconnect</T>
            </Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

function AccessMeterBars({
  level,
  color,
}: {
  readonly level: 1 | 2 | 3 | 4 | 5;
  readonly color: string;
}) {
  return (
    <View className="flex-row items-end gap-[2px]" style={{ height: 11 }}>
      {[1, 2, 3, 4, 5].map((step) => (
        <View
          key={step}
          className={cn("w-[3px] rounded-[1px]", step > level && "bg-subtle-strong")}
          style={{
            height: 2 + step * 1.8,
            ...(step <= level ? { backgroundColor: color } : {}),
          }}
        />
      ))}
    </View>
  );
}

function MapLegend({
  palette,
  compact,
}: {
  readonly palette: MapPalette;
  readonly compact?: boolean;
}) {
  return (
    <View
      className={cn(
        "flex-row flex-wrap items-center justify-center gap-x-3.5 gap-y-1",
        compact ? "mt-3 border-t border-border/40 pt-2.5" : "",
      )}
    >
      <LegendItem color={palette.emerald} label={<T>Relay</T>} />
      <LegendItem color={palette.blue} label={<T>LAN / Tailscale</T>} />
      <LegendItem color={palette.purple} label={<T>Peer link</T>} />
      <LegendItem color={palette.amber} dashed label={<T>Attention</T>} />
    </View>
  );
}

function LegendItem({
  color,
  dashed,
  label,
}: {
  readonly color: string;
  readonly dashed?: boolean;
  readonly label: React.ReactNode;
}) {
  return (
    <View className="flex-row items-center gap-1.5">
      <View
        style={{
          width: 12,
          height: dashed ? 0 : 2,
          borderRadius: 2,
          backgroundColor: dashed ? "transparent" : color,
          borderTopWidth: dashed ? 2 : 0,
          borderStyle: dashed ? "dashed" : "solid",
          borderColor: color,
        }}
      />
      <Text className="text-2xs text-foreground-muted">{label}</Text>
    </View>
  );
}
