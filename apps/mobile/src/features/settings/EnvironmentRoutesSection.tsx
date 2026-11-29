import { msg, T, useGT, useMessages } from "gt-react-native";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { useAtomValue } from "@effect/atom-react";
import {
  AVAILABLE_CONNECTION_STATE,
  canRemoveRoute,
  type ConnectionRoute,
  type ConnectionRouteKind,
  type ConnectionRouteOutcome,
  connectionRouteAddress,
  connectionRouteId,
  connectionRouteKind,
  connectionRouteLabelText,
  connectionRoutes,
  isLearned,
  pendingRouteOrder,
  offTailnetHint,
  routeOutcomeText,
  unusedWithTailnetSignIn,
} from "@t3tools/client-runtime/connection";
import { type EnvironmentId, sessionGrantsScope } from "@t3tools/contracts";
import {
  AUTH_SCOPE_OPTIONS,
  sessionPermissionsUnavailableMessage,
} from "@t3tools/shared/authScopeOptions";
import { AsyncResult } from "effect/reactivity";
import * as Option from "effect/Option";
import { useState } from "react";
import { Pressable, View } from "react-native";
import Reanimated, { ReduceMotion, useAnimatedStyle, withTiming } from "react-native-reanimated";

import { type AppSymbolName, SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ListDivider } from "../../components/ui/ListDivider";
import { SettingsIconTile } from "../../components/ui/SettingsIconTile";
import { environmentCatalog } from "../../connection/catalog";
import { cn } from "../../lib/cn";
import { environmentPresentations } from "../../state/presentation";
import { environmentSession } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { SettingsDragHandle } from "./components/SettingsDragHandle";
import { SettingsSection } from "./components/SettingsSection";

const ICON_SIZE = 16;
const UNUSED_WITH_TAILNET_SIGN_IN = msg("Not used with Tailscale sign-in");
const REMOVE_SIZE = 20;

const ROUTE_ICONS: Record<ConnectionRouteKind, AppSymbolName> = {
  relay: "cloud",
  loopback: "desktopcomputer",
  lan: "wifi",
  tailnet: "point.3.connected.trianglepath.dotted",
  vpn: { ios: "lock.shield", android: "lock" },
  public: "globe",
  ssh: "terminal",
};

export function EnvironmentRoutesSection({
  environmentId,
  connected,
  onAddRoute,
}: {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  readonly onAddRoute: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const entry = useAtomValue(environmentCatalog.catalogValueAtom).entries.get(environmentId);
  const prepared = useAtomValue(environmentSession.preparedConnectionValueAtom(environmentId));
  const refusedRouteIds =
    useAtomValue(environmentPresentations.presentationAtom(environmentId))?.refusedRouteIds ?? [];
  const sessionResult = useAtomValue(environmentSession.sessionStateAtom(environmentId));
  const session = AsyncResult.getOrElse(sessionResult, () => null);
  const connectionState = AsyncResult.getOrElse(
    useAtomValue(environmentCatalog.stateAtom(environmentId)),
    () => AVAILABLE_CONNECTION_STATE,
  );
  const [permissionsOpen, setPermissionsOpen] = useState(false);
  const reorder = useAtomCommand(environmentCatalog.reorderRoutes, "route reorder");
  const removeRoute = useAtomCommand(environmentCatalog.removeRoute, "route removal");
  const [editing, setEditing] = useState(false);
  const saved = entry === undefined ? [] : connectionRoutes(entry);
  const savedIds = saved.map((route) => connectionRouteId(route.target));
  const [pending, setPending] = useState<ReadonlyArray<string> | null>(null);
  const shownPending = pendingRouteOrder(pending, savedIds);
  // Dropped during render so a stale order never outlives the save it was for.
  if (pending !== null && shownPending === null) setPending(null);
  const order = shownPending ?? savedIds;
  const [drag, setDrag] = useState<{ readonly id: string; readonly translation: number } | null>(
    null,
  );
  const [heights, setHeights] = useState<ReadonlyMap<string, number>>(() => new Map());
  // Remount dropped rows so data order and cleared drag offsets change together without flashing.
  const [drops, setDrops] = useState(0);
  if (entry === undefined) return null;

  const byId = new Map(saved.map((route) => [connectionRouteId(route.target), route]));
  const routes = order.flatMap((id) => byId.get(id) ?? []);
  const activeRouteId =
    connected && Option.isSome(prepared) ? connectionRouteId(prepared.value.target) : null;
  const outcomes = new Map(connectionState.routes.map((outcome) => [outcome.routeId, outcome]));
  const hint = offTailnetHint(connectionState, messages);

  const commit = (next: ReadonlyArray<string>) => {
    setPending(next);
    void reorder({ environmentId, routeIds: next }).then((result) => {
      if (result._tag === "Failure") setPending(null);
    });
  };
  const move = (from: number, to: number) => {
    if (to < 0 || to >= order.length || from === to) return;
    const next = [...order];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved!);
    commit(next);
  };
  const dropIndex = (from: number, translation: number) => {
    const step = translation > 0 ? 1 : -1;
    let to = from;
    let remaining = Math.abs(translation);
    while (to + step >= 0 && to + step < order.length) {
      const next = heights.get(order[to + step]!) ?? 0;
      if (next === 0 || remaining < next / 2) break;
      remaining -= next;
      to += step;
    }
    return to;
  };
  const confirmRemove = (route: ConnectionRoute) =>
    Dialog.alert(
      gt("Remove {route}?", { route: connectionRouteLabelText(route, messages) }),
      connectionRouteAddress(route) ?? undefined,
      [
        { text: gt("Cancel"), style: "cancel" },
        {
          text: gt("Remove"),
          style: "destructive",
          onPress: () =>
            void removeRoute({ environmentId, routeId: connectionRouteId(route.target) }),
        },
      ],
    );

  const dragFrom = drag === null ? -1 : order.indexOf(drag.id);
  const dragTo = drag === null ? -1 : dropIndex(dragFrom, drag.translation);
  const permissionsAuthenticated =
    activeRouteId !== null &&
    sessionResult._tag !== "Failure" &&
    !sessionResult.waiting &&
    session?.authenticated === true;
  const grantedScopeCount = permissionsAuthenticated
    ? AUTH_SCOPE_OPTIONS.filter(({ scope }) => sessionGrantsScope(session, scope)).length
    : 0;
  const permissionsSummary = permissionsAuthenticated
    ? grantedScopeCount === AUTH_SCOPE_OPTIONS.length
      ? gt("Full access")
      : gt("{granted}/{total}", {
          granted: grantedScopeCount,
          total: AUTH_SCOPE_OPTIONS.length,
        })
    : null;

  return (
    <SettingsSection
      title={gt("Routes")}
      trailing={
        routes.length > 1 ? (
          <Button
            label={editing ? gt("Done") : gt("Edit")}
            tone="text"
            onPress={() => setEditing((value) => !value)}
          />
        ) : undefined
      }
    >
      {routes.map((route, index) => {
        const id = connectionRouteId(route.target);
        const lifted = drag === null ? 0 : (heights.get(drag.id) ?? 0);
        const shift =
          dragFrom === -1 || index === dragFrom
            ? 0
            : dragFrom < dragTo && index > dragFrom && index <= dragTo
              ? -lifted
              : dragFrom > dragTo && index < dragFrom && index >= dragTo
                ? lifted
                : 0;
        return (
          <View key={`${id}:${drops}`}>
            {index > 0 ? <ListDivider inset="tile" /> : null}
            <RouteRow
              route={route}
              position={index + 1}
              count={routes.length}
              inUse={id === activeRouteId}
              refused={refusedRouteIds.includes(id)}
              outcome={outcomes.get(id)}
              unused={unusedWithTailnetSignIn(entry, route)}
              editing={editing}
              offset={index === dragFrom ? (drag?.translation ?? 0) : shift}
              lifted={index === dragFrom}
              onHeight={(height) =>
                setHeights((current) =>
                  current.get(id) === height ? current : new Map(current).set(id, height),
                )
              }
              onDragStart={() => setDrag({ id, translation: 0 })}
              onDragMove={(translation) => setDrag({ id, translation })}
              onDragEnd={(translation, cancelled) => {
                setDrag(null);
                setDrops((count) => count + 1);
                if (!cancelled) move(index, dropIndex(index, translation));
              }}
              onStep={(direction) => move(index, direction === "up" ? index - 1 : index + 1)}
              onRemove={canRemoveRoute(routes, route) ? () => confirmRemove(route) : undefined}
            />
          </View>
        );
      })}
      {hint !== null ? (
        <>
          <ListDivider inset="text" />
          <View className="px-4 py-2.5">
            <Text className="text-xs leading-relaxed text-foreground-muted">{hint}</Text>
          </View>
        </>
      ) : null}
      <View>
        {routes.length > 0 || hint !== null ? <ListDivider inset="tile" /> : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt("Your permissions")}
          accessibilityState={{ expanded: permissionsOpen }}
          className="min-h-[52px] flex-row items-center gap-3.5 px-4 py-3 active:opacity-70"
          onPress={() => setPermissionsOpen((open) => !open)}
        >
          <SettingsIconTile icon={{ ios: "lock.shield", android: "lock" }} tone="neutral" />
          <Text textRole="body" className="min-w-0 flex-1 text-foreground">
            <T>Your permissions</T>
          </Text>
          {permissionsSummary !== null ? (
            <Text className="text-sm tabular-nums text-foreground-muted">{permissionsSummary}</Text>
          ) : null}
          <SymbolView
            name="chevron.down"
            size={12}
            tintColorClassName="accent-chevron"
            type="monochrome"
            weight="semibold"
            style={{ transform: [{ rotate: permissionsOpen ? "180deg" : "0deg" }] }}
          />
        </Pressable>
        {permissionsOpen ? (
          <>
            <ListDivider inset="text" />
            <View className="gap-2.5 px-4 py-3">
              {permissionsAuthenticated && session ? (
                <>
                  <Text className="text-xs leading-relaxed text-foreground-muted">
                    <T>
                      Applies to the route marked In use. Other routes may have different
                      permissions and have not been checked.
                    </T>
                  </Text>
                  <View className="gap-1.5">
                    {AUTH_SCOPE_OPTIONS.map(({ scope, title }) => {
                      const granted = sessionGrantsScope(session, scope);
                      return (
                        <View
                          key={scope}
                          className="flex-row items-center justify-between gap-2 py-0.5"
                        >
                          <View className="min-w-0 flex-1 flex-row items-center gap-2">
                            <SymbolView
                              name={granted ? "checkmark.circle" : "xmark.circle.fill"}
                              size={14}
                              tintColorClassName={
                                granted ? "accent-success-foreground" : "accent-foreground-muted"
                              }
                              type="monochrome"
                            />
                            <Text
                              className="min-w-0 flex-1 text-sm text-foreground"
                              numberOfLines={1}
                            >
                              {messages(title)}
                            </Text>
                          </View>
                          <Text
                            className={cn(
                              "text-xs font-t3-medium",
                              granted ? "text-success-foreground" : "text-foreground-muted",
                            )}
                          >
                            {granted ? gt("Allowed") : gt("Not granted")}
                          </Text>
                        </View>
                      );
                    })}
                  </View>
                </>
              ) : (
                <Text className="text-xs leading-relaxed text-foreground-muted">
                  {sessionPermissionsUnavailableMessage(
                    {
                      connected: activeRouteId !== null,
                      failed: sessionResult._tag === "Failure",
                      rejected:
                        sessionResult._tag !== "Failure" &&
                        !sessionResult.waiting &&
                        session?.authenticated === false,
                    },
                    messages,
                  )}
                </Text>
              )}
            </View>
          </>
        ) : null}
      </View>
      <ListDivider inset="tile" />
      <SettingsActionRow
        icon="plus"
        iconTileTone="neutral"
        tone="primary"
        label={gt("Add route")}
        onPress={onAddRoute}
      />
    </SettingsSection>
  );
}

function RouteRow(props: {
  readonly route: ConnectionRoute;
  readonly position: number;
  readonly count: number;
  readonly inUse: boolean;
  readonly refused: boolean;
  readonly outcome: ConnectionRouteOutcome | undefined;
  readonly unused: boolean;
  readonly editing: boolean;
  readonly offset: number;
  readonly lifted: boolean;
  readonly onHeight: (height: number) => void;
  readonly onDragStart: () => void;
  readonly onDragMove: (translation: number) => void;
  readonly onDragEnd: (translation: number, cancelled: boolean) => void;
  readonly onStep: (direction: "up" | "down") => void;
  readonly onRemove: (() => void) | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { route, lifted, offset } = props;
  const label = connectionRouteLabelText(route, messages);
  const address = connectionRouteAddress(route);
  const refusedHint =
    props.refused && address !== null
      ? gt("The host refused this device's sign-in. Pair this address again with Add route.")
      : null;
  const status = props.inUse
    ? gt("In use")
    : props.refused
      ? gt("Sign-in refused")
      : props.unused
        ? messages(UNUSED_WITH_TAILNET_SIGN_IN)
        : props.outcome
          ? routeOutcomeText(props.outcome, messages)
          : null;
  const style = useAnimatedStyle(() => ({
    transform: [
      {
        translateY: lifted
          ? offset
          : withTiming(offset, { duration: 160, reduceMotion: ReduceMotion.System }),
      },
    ],
    zIndex: lifted ? 1 : 0,
  }));
  return (
    <Reanimated.View
      style={style}
      onLayout={(event) => props.onHeight(event.nativeEvent.layout.height)}
      className={cn("flex-row items-center gap-4 pl-4", lifted && "bg-grouped-card shadow-md")}
    >
      {props.editing && props.onRemove ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt("Remove {route} route", { route: label })}
          hitSlop={8}
          onPress={props.onRemove}
          className="active:opacity-70"
        >
          <SymbolView
            name="xmark.circle.fill"
            size={REMOVE_SIZE}
            tintColorClassName="accent-danger-foreground"
            type="monochrome"
          />
        </Pressable>
      ) : props.editing ? (
        <View style={{ width: REMOVE_SIZE }} />
      ) : null}
      <View
        accessible
        accessibilityLabel={[
          label,
          address,
          isLearned(route) ? gt("Found automatically") : null,
          status,
          gt("Route {position} of {count}", { position: props.position, count: props.count }),
          refusedHint,
        ]
          .filter((part) => part !== null)
          .join(", ")}
        className={cn(
          "min-h-[52px] min-w-0 flex-1 flex-row items-center gap-3.5 py-3",
          address !== null && "min-h-16",
          !props.editing && "pr-4",
        )}
      >
        <SettingsIconTile
          icon={ROUTE_ICONS[connectionRouteKind(route)]}
          iconSize={ICON_SIZE}
          tone="neutral"
        />
        <View className="min-w-0 flex-1 gap-0.5">
          <Text textRole="body" numberOfLines={1} className="text-foreground">
            {label}
          </Text>
          {address !== null ? (
            <Text textRole="footnote" numberOfLines={1} className="text-foreground-muted">
              {isLearned(route) ? gt("{address} · found automatically", { address }) : address}
            </Text>
          ) : null}
          {refusedHint !== null ? (
            <Text textRole="footnote" className="text-foreground-muted">
              {refusedHint}
            </Text>
          ) : null}
        </View>
        {props.inUse ? (
          <View className="shrink-0 flex-row items-center gap-1.5">
            <View className="size-1.5 rounded-full bg-success-foreground" />
            <Text className="text-sm font-t3-medium text-success-foreground">{gt("In use")}</Text>
          </View>
        ) : props.refused ? (
          <Text className="shrink-0 text-sm font-t3-medium text-danger-foreground">
            {gt("Sign-in refused")}
          </Text>
        ) : props.unused ? (
          <Text
            textRole="footnote"
            className="max-w-[44%] shrink text-right text-foreground-muted"
            numberOfLines={1}
          >
            {messages(UNUSED_WITH_TAILNET_SIGN_IN)}
          </Text>
        ) : props.outcome ? (
          <Text
            textRole="footnote"
            numberOfLines={1}
            className={cn(
              "max-w-[44%] shrink text-right",
              props.outcome.result === "answered"
                ? "text-foreground-muted"
                : "text-danger-foreground",
            )}
          >
            {routeOutcomeText(props.outcome, messages)}
          </Text>
        ) : null}
      </View>
      {props.editing ? (
        <SettingsDragHandle
          title={label}
          canMoveUp={props.position > 1}
          canMoveDown={props.position < props.count}
          onStart={props.onDragStart}
          onMove={props.onDragMove}
          onEnd={props.onDragEnd}
          onStep={props.onStep}
        />
      ) : null}
    </Reanimated.View>
  );
}
