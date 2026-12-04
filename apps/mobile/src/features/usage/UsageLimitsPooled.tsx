import { useAtomValue } from "@effect/atom-react";
import { useIsFocused, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { EnvironmentId, type ServerProviderUsageWindow } from "@t3tools/contracts";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  collectMergedMagpieQuotaGroups,
  collectMergedUsageLimitBalances,
  displayLimitWindows,
  paceOf,
  paceRemainingPercent,
  remainingPercent,
  resetCountdown,
  type LimitAccount,
  type LimitPool,
  type LimitPoolWindow,
  type MergedExtraQuotaGroup,
  type MergedUsageLimitBalance,
} from "@t3tools/shared/usageLimits";
import {
  balanceUsageLimitCardKey,
  magpieUsageLimitCardKey,
  nativeUsageAccountLegacyKeys,
  nativeUsageAccountPreferenceKey,
  nativeUsageLimitCardKey,
  orderUsageLimitCards,
  parseBalanceSplitSegments,
  reorderUsageLimitCard,
  resolveUsageCardAccounts,
  resolveVisibleAccountWindows,
  sanitizeUsageAccountLabel,
  sortAccountUsageWindows,
} from "@t3tools/shared/usageLimitsDisplay";
import { AsyncResult } from "effect/reactivity";
import { collectLimitNotices, cursorUsageWindowDetails } from "@t3tools/shared/usageLimitsCopy";
import * as Haptics from "expo-haptics";
import { msg, T, useGT, useLocale, useMessages, Var, part, plural } from "gt-react-native";
import { Fragment, type ReactNode, useEffectEvent, useId, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { ReduceMotion, useAnimatedStyle, withTiming } from "react-native-reanimated";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { Defs, Path, Pattern, Rect, Svg } from "react-native-svg";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ProviderIcon } from "../../components/ProviderIcon";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { environmentPresentations } from "../../state/presentation";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { UsageBrandIcon } from "./UsageBrandIcon";
import { ResetCredits, resetLabels, useRefreshLimits } from "./UsageLimitsSection";
import { usageProviderKind, useProviderColors } from "./usageProviders";
import { useSyncedUsageLimitsDisplay } from "./useSyncedUsageLimitsDisplay";

const PACE_LABEL = {
  ahead: msg("Ahead of pace"),
  on: msg("On pace"),
  under: msg("Under pace"),
} as const;

function labelInitials(label: string) {
  const trimmed = label.trim();
  if (!trimmed) return "?";
  if (trimmed.includes("@")) {
    const [local = "", domain = ""] = trimmed.split("@");
    return `${local[0] ?? ""}${domain[0] ?? ""}`.toUpperCase() || "?";
  }
  const ascii = trimmed.replace(/[^A-Za-z0-9]/g, "");
  if (ascii.length >= 2 && /^[\x00-\x7F\s._-]+$/.test(trimmed)) {
    return ascii.slice(0, 2).toUpperCase();
  }
  return Array.from(trimmed)[0]?.toUpperCase() ?? "?";
}

function accountHue(seed: string) {
  let hash = 0;
  for (let index = 0; index < seed.length; index += 1) {
    hash = (hash * 31 + seed.charCodeAt(index)) | 0;
  }
  return Math.abs(hash) % 360;
}

// Same hashed hue as the web account chip, so an account keeps its color across clients.
function AccountBadge({ label, hueSeed }: { readonly label: string; readonly hueSeed: string }) {
  const hue = accountHue(hueSeed);
  return (
    <View
      className="size-4.5 items-center justify-center rounded-full"
      style={{ backgroundColor: `hsl(${hue}, 45%, 82%)` }}
    >
      <Text className="text-[9px] font-t3-bold" style={{ color: `hsl(${hue}, 45%, 28%)` }}>
        {labelInitials(label)}
      </Text>
    </View>
  );
}

// Same gap-and-tick as the Limits rows: two clipped copies of the segment leave a see-through gap.
function PaceGap({
  timeLeft,
  dimmed = false,
  children,
}: {
  readonly timeLeft: number | null;
  readonly dimmed?: boolean;
  readonly children: ReactNode;
}) {
  const [width, setWidth] = useState(0);
  const tickX =
    timeLeft === null || timeLeft <= 0 || timeLeft >= 100 || width < 12
      ? null
      : Math.min(Math.max((width * timeLeft) / 100, 6), width - 6);
  return (
    <View
      pointerEvents="none"
      className="absolute inset-0"
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
    >
      {tickX === null
        ? children
        : (
            [
              [0, tickX - 3],
              [tickX + 3, width],
            ] as const
          ).map(([start, end]) => (
            <View
              key={start}
              className="absolute top-0 bottom-0 overflow-hidden"
              style={{ left: start, width: end - start }}
            >
              <View className="absolute top-0 bottom-0" style={{ left: -start, width }}>
                {children}
              </View>
            </View>
          ))}
      {tickX !== null ? (
        <View
          className={`absolute top-0.5 bottom-0.5 w-0.5 rounded-full ${
            dimmed ? "bg-foreground-tertiary" : "bg-foreground"
          }`}
          style={{ left: tickX - 1 }}
        />
      ) : null}
    </View>
  );
}

function AccountSegment({
  remaining,
  color,
  refillPercent,
  fillOpacity = 0.35,
}: {
  readonly remaining: number;
  readonly color: string;
  readonly refillPercent: number;
  readonly fillOpacity?: number;
}) {
  const patternId = useId().replace(/:/g, "");
  const [size, setSize] = useState({ width: 0, height: 0 });
  const hatchOpacity = fillOpacity > 0.5 ? 0.3 : 0.22;
  return (
    <View
      pointerEvents="none"
      className="absolute inset-0"
      onLayout={(event) => {
        const { width, height } = event.nativeEvent.layout;
        setSize((previous) =>
          previous.width === width && previous.height === height ? previous : { width, height },
        );
      }}
    >
      {size.width > 0 && size.height > 0 ? (
        // Numeric canvas dimensions clear Android SVG geometry cached before a segment resized.
        <Svg width={size.width} height={size.height} accessible={false}>
          <Defs>
            <Pattern id={patternId} width={6} height={6} patternUnits="userSpaceOnUse">
              <Path
                d="M-1 1L1 -1M0 6L6 0M5 7L7 5"
                stroke={color}
                strokeWidth={1}
                opacity={hatchOpacity}
              />
            </Pattern>
          </Defs>
          {refillPercent > 0 ? (
            <Rect
              x={`${100 - Math.min(100 - remaining, refillPercent)}%`}
              width={`${Math.min(100 - remaining, refillPercent)}%`}
              height="100%"
              fill={`url(#${patternId})`}
            />
          ) : null}
          <Rect width={`${remaining}%`} height="100%" fill={color} opacity={fillOpacity} />
        </Svg>
      ) : null}
    </View>
  );
}

export function MobileMetricRow({
  window,
  label,
  description,
  color,
  now,
  dimmed = false,
}: {
  readonly window: ServerProviderUsageWindow;
  readonly label: string;
  readonly description?: string | undefined;
  readonly color: string;
  readonly now: number;
  readonly dimmed?: boolean;
}) {
  const m = useMessages();
  const remaining = remainingPercent(window);
  const timeLeft = paceRemainingPercent(window, now);
  const pace = paceOf(window, now);
  const reset = resetLabels(window, now, m)?.compact;
  const barColor = dimmed ? "#a1a1aa" : color;
  const fillOpacity = dimmed ? 0.22 : 0.35;

  return (
    <View className={dimmed ? "gap-1.5 opacity-40" : "gap-1.5"}>
      <View className="flex-row items-baseline justify-between gap-2">
        <View className="min-w-0 flex-1 flex-row items-baseline gap-1.5">
          <Text numberOfLines={1} className="shrink text-xs font-t3-medium text-foreground-muted">
            {label}
          </Text>
          {pace ? (
            <Text numberOfLines={1} className="shrink-0 text-[11px] text-foreground-tertiary">
              {m(PACE_LABEL[pace])}
            </Text>
          ) : null}
        </View>
        <View className="shrink-0 flex-row items-baseline gap-2">
          {reset ? (
            <View className="flex-row items-center gap-0.5">
              <SymbolView
                name="arrow.clockwise"
                size={10}
                tintColorClassName="accent-foreground-muted"
              />
              <Text className="text-[11px] tabular-nums text-foreground-muted">{reset}</Text>
            </View>
          ) : null}
          <Text
            className={`text-base font-t3-bold tabular-nums ${
              dimmed ? "text-foreground-tertiary" : "text-foreground"
            }`}
          >
            {remaining}%
          </Text>
        </View>
      </View>
      <View className="h-3.5 w-full rounded-md">
        <PaceGap timeLeft={timeLeft} dimmed={dimmed}>
          <View className="absolute inset-0 rounded-md bg-subtle" />
          <View className="absolute inset-0 overflow-hidden rounded-md">
            <AccountSegment
              remaining={remaining}
              color={barColor}
              refillPercent={window.resetsAt ? window.usedPercent : 0}
              fillOpacity={fillOpacity}
            />
          </View>
        </PaceGap>
      </View>
      {description ? (
        <Text numberOfLines={2} className="text-[11px] text-foreground-muted">
          {description}
        </Text>
      ) : null}
    </View>
  );
}

function DraggableUsageLimitCard(props: {
  readonly draggable: boolean;
  readonly lifted: boolean;
  readonly offset: number;
  readonly title: string;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
  readonly accessibilityHint: string;
  readonly className: string;
  readonly onHeight: (height: number) => void;
  readonly onDragStart: () => void;
  readonly onDragMove: (translationY: number) => void;
  readonly onDragEnd: (translationY: number, cancelled: boolean) => void;
  readonly onStep: (direction: "up" | "down") => void;
  readonly onPress: () => void;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const { lifted, offset } = props;
  const activeRef = useRef(false);
  const suppressPressRef = useRef(false);
  const onDragStart = useEffectEvent(() => {
    activeRef.current = true;
    suppressPressRef.current = true;
    props.onDragStart();
  });
  const onDragMove = useEffectEvent((translationY: number) => {
    if (!activeRef.current) return;
    props.onDragMove(translationY);
  });
  const onDragEnd = useEffectEvent((translationY: number, cancelled: boolean) => {
    if (!activeRef.current) return;
    activeRef.current = false;
    props.onDragEnd(translationY, cancelled);
    setTimeout(() => {
      suppressPressRef.current = false;
    }, 150);
  });
  // Long-press activation lets vertical scrolling and taps pass straight through until held.
  const [gesture] = useState(() =>
    Gesture.Pan()
      .activateAfterLongPress(260)
      .shouldCancelWhenOutside(false)
      .runOnJS(true)
      .onStart(() => onDragStart())
      .onUpdate((event) => onDragMove(event.translationY))
      .onFinalize((event, success) => onDragEnd(event.translationY, !success)),
  );
  const animatedStyle = useAnimatedStyle(() => ({
    transform: [
      {
        translateY: lifted
          ? offset
          : withTiming(offset, { duration: 180, reduceMotion: ReduceMotion.System }),
      },
      {
        scale: withTiming(lifted ? 1.02 : 1, {
          duration: 160,
          reduceMotion: ReduceMotion.System,
        }),
      },
    ],
    zIndex: lifted ? 20 : 0,
    shadowOpacity: lifted ? 0.16 : 0,
    shadowRadius: lifted ? 14 : 0,
    shadowOffset: { width: 0, height: lifted ? 8 : 0 },
    elevation: lifted ? 8 : 0,
  }));

  const pressable = (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.title}
      accessibilityHint={props.accessibilityHint}
      accessibilityActions={[
        ...(props.canMoveUp ? [{ name: "decrement", label: gt`Move up` }] : []),
        ...(props.canMoveDown ? [{ name: "increment", label: gt`Move down` }] : []),
      ]}
      onAccessibilityAction={({ nativeEvent }) => {
        if (nativeEvent.actionName === "decrement" && props.canMoveUp) props.onStep("up");
        if (nativeEvent.actionName === "increment" && props.canMoveDown) props.onStep("down");
      }}
      onPress={() => {
        if (suppressPressRef.current) return;
        props.onPress();
      }}
      className={`${props.className} active:opacity-85`}
    >
      {props.children}
    </Pressable>
  );

  if (!props.draggable) {
    return pressable;
  }

  return (
    <GestureDetector gesture={gesture}>
      <Animated.View
        collapsable={false}
        style={animatedStyle}
        onLayout={(event) => props.onHeight(event.nativeEvent.layout.height)}
      >
        {pressable}
      </Animated.View>
    </GestureDetector>
  );
}

export type UsageLimitsViewMode = "compact" | "standard";

function chunkPairs<T>(items: readonly T[]): Array<readonly [T] | readonly [T, T]> {
  const rows: Array<readonly [T] | readonly [T, T]> = [];
  for (let index = 0; index < items.length; index += 2) {
    const first = items[index]!;
    const second = items[index + 1];
    rows.push(second === undefined ? [first] : [first, second]);
  }
  return rows;
}

type UnifiedMobileCard =
  | {
      readonly kind: "native";
      readonly cardKey: string;
      readonly title: string;
      readonly pool: LimitPool;
    }
  | {
      readonly kind: "magpie";
      readonly cardKey: string;
      readonly title: string;
      readonly group: MergedExtraQuotaGroup;
    }
  | {
      readonly kind: "balance";
      readonly cardKey: string;
      readonly title: string;
      readonly balance: MergedUsageLimitBalance;
    };

function defaultNativeAccountLabel(account: LimitAccount, fallbackLabel: string): string {
  if (account.displayName?.trim()) return sanitizeUsageAccountLabel(account.displayName);
  if (account.email?.trim()) return account.email.trim();
  return fallbackLabel;
}

export function UsageLimitsSection({
  now,
  failedLabels,
  selectedEnvironmentIds,
  wide = false,
  viewMode = "compact",
  onDraggingChange,
}: {
  readonly now: number;
  readonly failedLabels: readonly string[];
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly wide?: boolean;
  readonly viewMode?: UsageLimitsViewMode;
  readonly onDraggingChange?: (dragging: boolean) => void;
}) {
  const compactGrid = wide && viewMode === "compact";
  const detailedWide = wide && viewMode === "standard";
  const cardGap = detailedWide ? 16 : 12;
  const navigation = useNavigation();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const saveLocalPreferences = useAtomCommand(saveMobilePreferences, "usage limits preferences");
  const hiddenWindowKeys = AsyncResult.isSuccess(preferencesResult)
    ? (preferencesResult.value.hiddenUsageLimitWindows ?? [])
    : [];
  const legacyHiddenSet = new Set(hiddenWindowKeys);
  const dismissedNoticeKeys = AsyncResult.isSuccess(preferencesResult)
    ? (preferencesResult.value.dismissedUsageLimitNotices ?? [])
    : [];
  const dismissedNoticeSet = new Set(dismissedNoticeKeys);

  const selected =
    selectedEnvironmentIds === null
      ? presentations
      : new Map([...presentations].filter(([id]) => selectedEnvironmentIds.has(id)));

  const { displayPreferences, patchDisplayPreferences } = useSyncedUsageLimitsDisplay(selected);
  const pools = collectLimitPools(collectLimitAccounts(selected), now);
  const httpQuotaSources = collectHttpQuotaSources(selected).filter(
    (source) => source.kind === "http",
  );
  const magpieQuotaGroups = collectMergedMagpieQuotaGroups(selected);
  const mergedBalances = collectMergedUsageLimitBalances(selected);
  const m = useMessages();
  const notices = collectLimitNotices(selected, m);
  const activeNoticeKeys = [
    ...notices,
    ...(failedLabels.length > 0 ? [`refresh-failed:${failedLabels.join(",")}`] : []),
  ];
  const noticesCollapsed =
    activeNoticeKeys.length > 0 && activeNoticeKeys.every((key) => dismissedNoticeSet.has(key));
  const dismissNotices = () => {
    void saveLocalPreferences({ dismissedUsageLimitNotices: activeNoticeKeys });
  };
  const expandNotices = () => {
    void saveLocalPreferences({ dismissedUsageLimitNotices: [] });
  };
  const colors = useProviderColors();
  const gt = useGT();

  const environmentIdList = selectedEnvironmentIds === null ? null : [...selectedEnvironmentIds];
  const openCardDetail = (cardKey: string) =>
    navigation.navigate("SettingsUsageCard", {
      cardKey,
      environmentIds: environmentIdList,
    });

  const allCards: readonly UnifiedMobileCard[] = orderUsageLimitCards(
    [
      ...pools.map((pool): UnifiedMobileCard => ({
        kind: "native",
        cardKey: nativeUsageLimitCardKey(String(pool.driver)),
        title: providerClients.get(pool.driver)?.label ?? String(pool.driver),
        pool,
      })),
      ...magpieQuotaGroups.map((group): UnifiedMobileCard => ({
        kind: "magpie",
        cardKey: magpieUsageLimitCardKey(group.key),
        title: group.label,
        group,
      })),
      ...mergedBalances.map((balance): UnifiedMobileCard => ({
        kind: "balance",
        cardKey: balanceUsageLimitCardKey(balance.key),
        title: balance.entry.label,
        balance,
      })),
    ],
    displayPreferences.cardOrder,
  );

  const visibleCards = allCards.filter(
    (card) => displayPreferences.cards?.[card.cardKey]?.hidden !== true,
  );
  const hiddenCards = allCards.filter(
    (card) => displayPreferences.cards?.[card.cardKey]?.hidden === true,
  );

  const [hiddenCardsExpanded, setHiddenCardsExpanded] = useState(false);
  const [drag, setDrag] = useState<{ readonly key: string; readonly translation: number } | null>(
    null,
  );
  const [cardHeights, setCardHeights] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [drops, setDrops] = useState(0);
  const lastHoverIndexRef = useRef(-1);

  const visibleCardKeys = visibleCards.map((card) => card.cardKey);
  const dropIndex = (from: number, translation: number) => {
    const step = translation > 0 ? 1 : -1;
    let to = from;
    let remaining = Math.abs(translation);
    while (to + step >= 0 && to + step < visibleCardKeys.length) {
      const nextSpan = (cardHeights.get(visibleCardKeys[to + step]!) ?? 140) + cardGap;
      if (nextSpan <= 0 || remaining < nextSpan / 2) break;
      remaining -= nextSpan;
      to += step;
    }
    return to;
  };
  const dragFrom = drag === null ? -1 : visibleCardKeys.indexOf(drag.key);
  const dragTo = drag === null ? -1 : dropIndex(dragFrom, drag.translation);
  const liftedSpan = drag === null ? 0 : (cardHeights.get(drag.key) ?? 140) + cardGap;

  const handleReorderCard = (fromIndex: number, toIndex: number) => {
    const nextOrder = reorderUsageLimitCard(
      visibleCards,
      displayPreferences.cardOrder,
      fromIndex,
      toIndex,
    );
    if (nextOrder) {
      patchDisplayPreferences({ cardOrder: nextOrder });
    }
  };

  const handleRestoreCard = (cardKey: string) => {
    const existing = displayPreferences.cards?.[cardKey];
    if (!existing) return;
    if (hiddenCards.length <= 1) {
      setHiddenCardsExpanded(false);
    }
    const { hidden: _hidden, ...rest } = existing;
    patchDisplayPreferences({
      cards: {
        [cardKey]: Object.keys(rest).length > 0 ? rest : null,
      },
    });
  };

  const cardShellClassName = compactGrid
    ? "min-w-0 flex-1 gap-2.5 rounded-[20px] border-continuous bg-grouped-card px-4 py-3.5"
    : detailedWide
      ? "gap-3 rounded-[24px] border-continuous bg-grouped-card p-4"
      : "gap-2 rounded-2xl border-continuous bg-grouped-card px-3.5 py-3";

  const renderCardHeader = (opts: {
    readonly title: string;
    readonly driver?: string | undefined;
    readonly providerHint?: string | undefined;
    readonly accountCount?: number | undefined;
    readonly subtitle?: string | undefined;
  }) => (
    <View className="flex-row items-center justify-between gap-2">
      <View className="min-w-0 flex-1 flex-row items-center gap-2">
        <UsageBrandIcon
          driver={opts.driver}
          label={opts.title}
          providerHint={opts.providerHint}
          size={detailedWide ? 18 : 16}
        />
        <Text
          numberOfLines={1}
          className={
            detailedWide
              ? "shrink text-base font-t3-medium text-foreground"
              : "shrink text-sm font-t3-semibold text-foreground"
          }
        >
          {opts.title}
        </Text>
        {opts.accountCount !== undefined && opts.accountCount > 1 ? (
          <View className="rounded-full bg-subtle px-1.5 py-0.5">
            <Text className="text-[10px] text-foreground-muted tabular-nums">
              {gt`${{ count: opts.accountCount }} accounts`}
            </Text>
          </View>
        ) : null}
      </View>
      {opts.subtitle ? (
        <Text numberOfLines={1} className="shrink-0 max-w-[140px] text-xs text-foreground-muted">
          {opts.subtitle}
        </Text>
      ) : null}
    </View>
  );

  const renderUnifiedCard = (card: UnifiedMobileCard, index: number) => {
    const cardPref = displayPreferences.cards?.[card.cardKey];
    const draggable = !compactGrid && visibleCards.length > 1;
    const lifted = draggable && index === dragFrom;
    const shift =
      !draggable || dragFrom === -1 || index === dragFrom
        ? 0
        : dragFrom < dragTo && index > dragFrom && index <= dragTo
          ? -liftedSpan
          : dragFrom > dragTo && index < dragFrom && index >= dragTo
            ? liftedSpan
            : 0;
    const cardOffset = lifted ? (drag?.translation ?? 0) : shift;
    const wrapCard = (title: string, accessibilityHint: string, content: ReactNode) => (
      <DraggableUsageLimitCard
        key={draggable ? `${card.cardKey}:${drops}` : card.cardKey}
        draggable={draggable}
        lifted={lifted}
        offset={cardOffset}
        title={title}
        canMoveUp={index > 0}
        canMoveDown={index < visibleCards.length - 1}
        accessibilityHint={accessibilityHint}
        className={cardShellClassName}
        onHeight={(height) =>
          setCardHeights((current) =>
            current.get(card.cardKey) === height
              ? current
              : new Map(current).set(card.cardKey, height),
          )
        }
        onDragStart={() => {
          lastHoverIndexRef.current = index;
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
          setDrag({ key: card.cardKey, translation: 0 });
          onDraggingChange?.(true);
        }}
        onDragMove={(translation) => {
          const nextTarget = dropIndex(index, translation);
          if (nextTarget !== lastHoverIndexRef.current) {
            lastHoverIndexRef.current = nextTarget;
            void Haptics.selectionAsync();
          }
          setDrag({ key: card.cardKey, translation });
        }}
        onDragEnd={(translation, cancelled) => {
          const target = dropIndex(index, translation);
          lastHoverIndexRef.current = -1;
          setDrag(null);
          onDraggingChange?.(false);
          if (!cancelled && target !== index) {
            setDrops((count) => count + 1);
            handleReorderCard(index, target);
          }
        }}
        onStep={(direction) => {
          const target = direction === "up" ? index - 1 : index + 1;
          if (target < 0 || target >= visibleCards.length) return;
          void Haptics.selectionAsync();
          handleReorderCard(index, target);
        }}
        onPress={() => openCardDetail(card.cardKey)}
      >
        {content}
      </DraggableUsageLimitCard>
    );

    if (card.kind === "native") {
      const { pool } = card;
      const color = colors[usageProviderKind(pool.driver) ?? "codex"];

      const accountInputs = pool.accounts.map((account) => ({
        key: nativeUsageAccountPreferenceKey(account),
        legacyKeys: nativeUsageAccountLegacyKeys(account),
        defaultLabel: defaultNativeAccountLabel(account, card.title),
        account,
      }));
      const { visible: visibleAccounts } = resolveUsageCardAccounts(accountInputs, cardPref);
      const singleVisible = visibleAccounts.length === 1 ? visibleAccounts[0] : undefined;
      const showAccountSubHeaders = visibleAccounts.length > 1;
      const singleSubtitle =
        singleVisible &&
        (singleVisible.alias ||
          (singleVisible.account.account.displayName &&
            singleVisible.displayLabel.toLowerCase() !== card.title.toLowerCase()))
          ? singleVisible.displayLabel
          : undefined;

      return wrapCard(
        card.title,
        gt`Open card settings and account details`,
        <>
          {renderCardHeader({
            title: card.title,
            driver: String(pool.driver),
            accountCount: visibleAccounts.length,
            subtitle: singleSubtitle,
          })}
          {visibleAccounts.length === 0 ? (
            <Text className="py-1 text-xs text-foreground-muted">
              <T>All accounts hidden. Tap to manage.</T>
            </Text>
          ) : (
            <View className={compactGrid ? "gap-2.5" : "gap-2"}>
              {visibleAccounts.map((entry, accountIndex) => {
                const { account } = entry.account;
                const accountPref = entry.pref;
                const sortedWindows = sortAccountUsageWindows(
                  account.limits.windows,
                  String(pool.driver),
                  { antigravityOwnModelsOnly: false },
                );
                const windows = resolveVisibleAccountWindows(
                  sortedWindows,
                  accountPref,
                  legacyHiddenSet,
                  String(pool.driver),
                );
                const accent = normalizeProviderAccentColor(account.accentColor) ?? color;
                const credits = account.limits.resetCredits?.availableCount ?? 0;

                return (
                  <Fragment key={entry.key}>
                    {accountIndex > 0 ? <View className="my-0.5 h-px bg-border-subtle/50" /> : null}
                    <View className="gap-1.5">
                      {showAccountSubHeaders || credits > 0 ? (
                        <View className="flex-row items-center justify-between gap-2">
                          {showAccountSubHeaders ? (
                            <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
                              <AccountBadge
                                label={entry.displayLabel}
                                hueSeed={account.email ?? account.key}
                              />
                              <Text
                                numberOfLines={1}
                                className="shrink text-xs font-t3-semibold text-foreground"
                              >
                                {entry.displayLabel}
                              </Text>
                              {account.plan ? (
                                <View className="rounded bg-subtle px-1.5 py-0.5">
                                  <Text className="text-[10px] text-foreground-muted">
                                    {account.plan}
                                  </Text>
                                </View>
                              ) : null}
                            </View>
                          ) : (
                            <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
                              {account.plan ? (
                                <View className="rounded bg-subtle px-1.5 py-0.5">
                                  <Text className="text-[10px] text-foreground-muted">
                                    {account.plan}
                                  </Text>
                                </View>
                              ) : null}
                            </View>
                          )}
                          {credits > 0 ? (
                            <View className="flex-row items-center gap-0.5">
                              <SymbolView
                                name="ticket"
                                size={11}
                                tintColorClassName="accent-icon"
                              />
                              <Text className="text-[11px] font-t3-medium tabular-nums text-foreground">
                                {credits}
                              </Text>
                            </View>
                          ) : null}
                        </View>
                      ) : null}
                      {windows.length === 0 ? (
                        <Text className="text-[11px] text-foreground-muted">
                          <T>All quota windows hidden.</T>
                        </Text>
                      ) : (
                        windows.map((window) => {
                          const details =
                            pool.driver === "cursor"
                              ? cursorUsageWindowDetails(window.id, pool, m)
                              : undefined;
                          return (
                            <MobileMetricRow
                              key={`${window.kind}:${window.id}`}
                              window={window}
                              label={details?.label ?? window.label}
                              description={details?.description}
                              color={accent}
                              now={now}
                            />
                          );
                        })
                      )}
                    </View>
                  </Fragment>
                );
              })}
            </View>
          )}
        </>,
      );
    }

    if (card.kind === "magpie") {
      const { group } = card;
      const accountInputs = group.accounts.map((account) => ({
        key: account.key,
        defaultLabel: sanitizeUsageAccountLabel(account.accountLabel ?? account.label),
        account,
      }));
      const { visible: visibleAccounts } = resolveUsageCardAccounts(accountInputs, cardPref);
      const singleVisible = visibleAccounts.length === 1 ? visibleAccounts[0] : undefined;
      const showAccountSubHeaders = visibleAccounts.length > 1;
      const singleSubtitle =
        singleVisible &&
        (singleVisible.alias ||
          (singleVisible.account.account.accountLabel &&
            singleVisible.displayLabel.toLowerCase() !== group.label.toLowerCase()))
          ? singleVisible.displayLabel
          : undefined;

      return wrapCard(
        group.label,
        gt`Open card settings and account details`,
        <>
          {renderCardHeader({
            title: group.label,
            accountCount: visibleAccounts.length,
            subtitle: singleSubtitle,
          })}
          {visibleAccounts.length === 0 ? (
            <Text className="py-1 text-xs text-foreground-muted">
              <T>All accounts hidden. Tap to manage.</T>
            </Text>
          ) : (
            <View className={compactGrid ? "gap-2.5" : "gap-2"}>
              {visibleAccounts.map((entry, accountIndex) => {
                const { account } = entry.account;
                const accountPref = entry.pref;
                const sortedWindows = sortAccountUsageWindows(account.windows);
                const windows = resolveVisibleAccountWindows(sortedWindows, accountPref);

                return (
                  <Fragment key={entry.key}>
                    {accountIndex > 0 ? <View className="my-0.5 h-px bg-border-subtle/50" /> : null}
                    <View className="gap-1.5">
                      {showAccountSubHeaders ? (
                        <View className="flex-row items-center gap-1.5">
                          <AccountBadge label={entry.displayLabel} hueSeed={account.key} />
                          <Text
                            numberOfLines={1}
                            className="shrink text-xs font-t3-semibold text-foreground"
                          >
                            {entry.displayLabel}
                          </Text>
                        </View>
                      ) : null}
                      {windows.length === 0 ? (
                        <Text className="text-[11px] text-foreground-muted">
                          <T>All quota windows hidden.</T>
                        </Text>
                      ) : (
                        windows.map((window) => (
                          <MobileMetricRow
                            key={`${window.kind}:${window.id}`}
                            window={window}
                            label={window.label}
                            color={colors.codex}
                            now={now}
                          />
                        ))
                      )}
                    </View>
                  </Fragment>
                );
              })}
            </View>
          )}
        </>,
      );
    }

    const { balance } = card;
    const { entry } = balance;
    const splitSegments = parseBalanceSplitSegments(entry.split);

    return wrapCard(
      entry.label,
      gt`Open card settings`,
      <>
        {renderCardHeader({
          title: entry.label,
          providerHint: entry.provider,
        })}
        <Text className="text-xl font-t3-bold tabular-nums text-foreground">{entry.balance}</Text>
        {splitSegments.length >= 2 ? (
          <View className="h-3.5 flex-row gap-1">
            {splitSegments.map((segment, segIndex) => (
              <View
                key={`${segment.label}:${segment.text}`}
                className="h-full rounded-md"
                style={{
                  flex: Math.max(segment.ratio, 0.03),
                  backgroundColor: colors.codex,
                  opacity:
                    segment.isGranted ||
                    (segIndex > 0 && !splitSegments.some((item) => item.isGranted))
                      ? 0.16
                      : 0.35,
                }}
              />
            ))}
          </View>
        ) : null}
        {entry.split && entry.split.length > 0 ? (
          <View className="gap-1 border-t border-border-subtle/50 pt-1.5">
            {(splitSegments.length >= 2 ? splitSegments : entry.split).map((part) => (
              <View key={`${part.label}:${part.text}`} className="flex-row justify-between gap-2">
                <Text className="shrink text-xs text-foreground-muted">{part.label}</Text>
                <Text className="text-xs font-t3-medium tabular-nums text-foreground">
                  {part.text}
                </Text>
              </View>
            ))}
          </View>
        ) : null}
      </>,
    );
  };

  return (
    <View className={detailedWide ? "gap-4" : compactGrid ? "gap-3.5" : "gap-3"}>
      {allCards.length === 0 &&
      notices.length === 0 &&
      failedLabels.length === 0 &&
      httpQuotaSources.length === 0 ? (
        <Text className="py-12 text-center text-base text-foreground-muted">
          {selected.size === 0
            ? gt`Select an environment to see limits.`
            : gt`No provider on the selected environments reports subscription limits.`}
        </Text>
      ) : null}

      {compactGrid
        ? chunkPairs(visibleCards.map((card, index) => ({ card, index }))).map((pair) => (
            <View
              key={pair.map((entry) => entry.card.cardKey).join("|")}
              className="flex-row items-stretch gap-3.5"
            >
              {pair.map(({ card, index }) => renderUnifiedCard(card, index))}
              {pair.length === 1 ? <View className="flex-1" /> : null}
            </View>
          ))
        : visibleCards.map((card, index) => renderUnifiedCard(card, index))}

      {hiddenCards.length > 0 ? (
        hiddenCardsExpanded || visibleCards.length === 0 ? (
          <View className="gap-2 rounded-2xl border border-dashed border-border-subtle/80 py-3 pr-2.5 pl-3.5">
            <View className="flex-row items-center justify-between gap-2">
              <Text className="text-xs font-t3-medium text-foreground-muted">
                <T>Hidden cards</T>
              </Text>
              {visibleCards.length > 0 ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt`Collapse hidden cards`}
                  hitSlop={10}
                  onPress={() => setHiddenCardsExpanded(false)}
                  className="size-6 shrink-0 items-center justify-center rounded-full active:opacity-60"
                >
                  <SymbolView
                    name="xmark"
                    size={11}
                    tintColorClassName="accent-foreground-tertiary"
                    type="monochrome"
                    weight="semibold"
                  />
                </Pressable>
              ) : null}
            </View>
            <View className="flex-row flex-wrap gap-2">
              {hiddenCards.map((card) => (
                <Pressable
                  key={card.cardKey}
                  accessibilityRole="button"
                  onPress={() => handleRestoreCard(card.cardKey)}
                  className="flex-row items-center gap-1.5 rounded-full bg-grouped-card px-3 py-1.5 active:opacity-70"
                >
                  <SymbolView
                    name="eye"
                    size={12}
                    tintColorClassName="accent-foreground-muted"
                    type="monochrome"
                  />
                  <Text className="text-xs font-t3-medium text-foreground">{card.title}</Text>
                </Pressable>
              ))}
            </View>
          </View>
        ) : (
          <Pressable
            accessibilityRole="button"
            hitSlop={8}
            onPress={() => setHiddenCardsExpanded(true)}
            className="flex-row items-center justify-center gap-1.5 self-center px-3 py-1.5 active:opacity-60"
          >
            <SymbolView
              name="eye.slash"
              size={11}
              tintColorClassName="accent-foreground-tertiary"
              type="monochrome"
            />
            <Text className="text-xs text-foreground-tertiary">
              {gt`${plural({ count: hiddenCards.length }, { one: part`Show ${{ count: hiddenCards.length }} hidden card`, other: part`Show ${{ count: hiddenCards.length }} hidden cards` })}`}
            </Text>
            <SymbolView
              name="chevron.down"
              size={10}
              tintColorClassName="accent-foreground-tertiary"
              type="monochrome"
              weight="semibold"
            />
          </Pressable>
        )
      ) : null}

      {httpQuotaSources.map((source) => (
        <View
          key={source.key}
          className={
            detailedWide
              ? "gap-3 rounded-[24px] bg-grouped-card p-4"
              : "gap-2 rounded-2xl border-continuous bg-grouped-card px-3.5 py-2.5"
          }
        >
          <Text
            className={
              detailedWide
                ? "text-base font-t3-medium text-foreground"
                : "text-sm font-t3-semibold text-foreground"
            }
          >
            {source.label}
          </Text>
          {source.quotaAccounts?.map((account) => (
            <View key={account.id} className="gap-1">
              <Text className="text-xs font-t3-medium text-foreground">
                {sanitizeUsageAccountLabel(account.label)}
              </Text>
              {sortAccountUsageWindows(account.windows).map((window) => {
                const reset = resetLabels(window, now, m);
                return (
                  <View key={window.id} className="flex-row justify-between gap-3">
                    <Text className="shrink text-xs text-foreground-muted">{window.label}</Text>
                    <Text className="text-xs tabular-nums text-foreground-muted">
                      {gt`${{ remaining: remainingPercent(window) }}% left`}
                      {reset ? ` · ${reset.compact}` : ""}
                    </Text>
                  </View>
                );
              })}
            </View>
          ))}
        </View>
      ))}

      {activeNoticeKeys.length > 0 ? (
        noticesCollapsed ? (
          <Pressable
            accessibilityRole="button"
            hitSlop={8}
            onPress={expandNotices}
            className="flex-row items-center justify-center gap-1.5 self-center px-3 py-1.5 active:opacity-60"
          >
            <SymbolView
              name="exclamationmark.triangle"
              size={11}
              tintColorClassName="accent-foreground-tertiary"
              type="monochrome"
            />
            <Text className="text-xs text-foreground-tertiary">
              {gt`${plural({ count: activeNoticeKeys.length }, { one: part`Show ${{ count: activeNoticeKeys.length }} notice`, other: part`Show ${{ count: activeNoticeKeys.length }} notices` })}`}
            </Text>
            <SymbolView
              name="chevron.down"
              size={10}
              tintColorClassName="accent-foreground-tertiary"
              type="monochrome"
              weight="semibold"
            />
          </Pressable>
        ) : (
          <View
            accessibilityRole="alert"
            accessibilityLiveRegion="polite"
            className="flex-row items-start gap-2 rounded-xl border border-warning-border bg-warning py-3 pr-2.5 pl-3.5"
          >
            <View className="pt-0.5">
              <SymbolView
                name="exclamationmark.triangle"
                size={16}
                tintColorClassName="accent-warning-foreground"
              />
            </View>
            <View className="min-w-0 flex-1 gap-0.5">
              {notices.map((notice) => (
                <Text key={notice} className="text-sm font-t3-medium text-warning-foreground">
                  {notice}
                </Text>
              ))}
              {failedLabels.length > 0 ? (
                <Text className="text-sm font-t3-medium text-warning-foreground">
                  <T>
                    <Var>{failedLabels.join(", ")}</Var> could not refresh limits. Showing the last
                    known values.
                  </T>
                </Text>
              ) : null}
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Dismiss notices`}
              hitSlop={10}
              onPress={dismissNotices}
              className="size-6 shrink-0 items-center justify-center rounded-full active:opacity-60"
            >
              <SymbolView
                name="xmark"
                size={12}
                tintColorClassName="accent-warning-foreground"
                type="monochrome"
                weight="semibold"
              />
            </Pressable>
          </View>
        )
      ) : null}
    </View>
  );
}

type AccountScreenProps = StaticScreenProps<{
  accountKey: string;
  windowId: string;
  windowKind: LimitPoolWindow["kind"];
  environmentIds: readonly string[] | null;
}>;

function formatResetDateTime(resetsAt: string, now: number, locale: string): string {
  const date = new Date(resetsAt);
  if (Number.isNaN(date.getTime())) return resetsAt;
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  try {
    return new Intl.DateTimeFormat(
      locale,
      sameYear
        ? { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }
        : { dateStyle: "medium", timeStyle: "short" },
    ).format(date);
  } catch {
    return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  }
}

function AccountQuotaWindowCard({
  poolWindow,
  member,
  reset,
  label,
  description,
  barColor,
  now,
  locale,
  onRefresh,
}: {
  readonly poolWindow: LimitPoolWindow;
  readonly member: LimitPoolWindow["members"][number];
  readonly reset: LimitPoolWindow["resets"][number] | undefined;
  readonly label?: string | null;
  readonly description?: string;
  readonly barColor: string;
  readonly now: number;
  readonly locale: string;
  readonly onRefresh: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { window } = member;
  const countdown = resetCountdown(window, now);
  const isResetDue = countdown?.kind === "now";
  const evenPace = !isResetDue ? paceRemainingPercent(window, now) : null;
  const pace = !isResetDue ? paceOf(window, now) : null;
  const showPoolRecovery = Boolean(
    poolWindow.members.length > 1 && reset && reset.restoresPercent > 0,
  );
  const remaining = remainingPercent(window);
  const resetInfo = resetLabels(window, now, m);

  return (
    <View className="gap-3.5 rounded-[22px] border border-border-subtle/70 border-continuous bg-grouped-card p-4">
      <View className="flex-row items-center justify-between gap-2">
        <View className="min-w-0 flex-1 gap-0.5">
          <Text numberOfLines={1} className="text-sm font-t3-semibold text-foreground-muted">
            {label ?? window.label}
          </Text>
          {description ? (
            <Text className="text-xs text-foreground-tertiary">{description}</Text>
          ) : null}
        </View>
        {pace ? (
          <View
            className="shrink-0 flex-row items-center gap-1.5 rounded-full px-2.5 py-0.5"
            style={{
              backgroundColor: pace === "ahead" ? "rgba(245, 158, 11, 0.14)" : `${barColor}1E`,
            }}
          >
            <View
              className="size-1.5 rounded-full"
              style={{
                backgroundColor: pace === "ahead" ? "#F59E0B" : barColor,
              }}
            />
            <Text
              className="text-[11px] font-t3-semibold"
              style={{
                color: pace === "ahead" ? "#F59E0B" : barColor,
              }}
            >
              {m(PACE_LABEL[pace])}
            </Text>
          </View>
        ) : null}
      </View>

      <View className="flex-row items-end justify-between gap-3">
        <Text className="text-sm leading-[42px] text-foreground-muted">
          <T>
            <Text className="text-[34px] leading-[42px] font-t3-bold tabular-nums text-foreground">
              <Var>{remaining}</Var>%
            </Text>{" "}
            left
          </T>
        </Text>
        {resetInfo?.compact ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Refresh`}
            hitSlop={6}
            onPress={onRefresh}
            className="mb-1 flex-row items-center gap-1 rounded-full bg-subtle px-2.5 py-1 active:opacity-60"
          >
            <SymbolView
              name="arrow.clockwise"
              size={11}
              tintColorClassName="accent-foreground-muted"
              type="monochrome"
            />
            <Text className="text-xs font-t3-medium tabular-nums text-foreground-muted">
              {resetInfo.full}
            </Text>
          </Pressable>
        ) : null}
      </View>

      <View className="h-3.5 w-full rounded-full">
        <PaceGap timeLeft={evenPace}>
          <View className="absolute inset-0 rounded-full bg-subtle" />
          <View className="absolute inset-0 overflow-hidden rounded-full">
            <AccountSegment
              remaining={remaining}
              color={barColor}
              refillPercent={window.resetsAt && !isResetDue ? member.refillPercent : 0}
              fillOpacity={0.82}
            />
          </View>
        </PaceGap>
      </View>

      {window.resetsAt || evenPace !== null || showPoolRecovery ? (
        <View className="border-t border-border-subtle/60 pt-1">
          {window.resetsAt ? (
            <View className="flex-row items-center justify-between gap-3 py-2">
              <Text className="text-sm text-foreground-muted">
                <T>Resets</T>
              </Text>
              <Text selectable className="text-sm font-t3-medium tabular-nums text-foreground">
                {formatResetDateTime(window.resetsAt, now, locale)}
              </Text>
            </View>
          ) : null}
          {evenPace !== null ? (
            <View
              className={
                window.resetsAt
                  ? "flex-row items-center justify-between gap-3 border-t border-border-subtle/40 py-2"
                  : "flex-row items-center justify-between gap-3 py-2"
              }
            >
              <Text className="text-sm text-foreground-muted">
                <T>Even pace</T>
              </Text>
              <Text className="text-sm font-t3-medium tabular-nums text-foreground">
                <T>
                  <Var>{evenPace}</Var>% left by now
                </T>
              </Text>
            </View>
          ) : null}
          {showPoolRecovery && reset ? (
            <View
              className={
                window.resetsAt || evenPace !== null
                  ? "flex-row items-center justify-between gap-3 border-t border-border-subtle/40 py-2"
                  : "flex-row items-center justify-between gap-3 py-2"
              }
            >
              <Text className="text-sm text-foreground-muted">
                <T>Reset recovery</T>
              </Text>
              <Text className="text-sm font-t3-medium tabular-nums text-foreground">
                <T>
                  Restores <Var>{reset.restoresPercent}</Var>% of the pool
                </T>
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

export function UsageLimitAccountScreen({ route }: AccountScreenProps) {
  const insets = useSafeAreaInsets();
  const isFocused = useIsFocused();
  const locale = useLocale();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const { accountKey, environmentIds } = route.params;
  const selectedIds =
    environmentIds === null ? null : new Set(environmentIds.map((id) => EnvironmentId.make(id)));
  const { now, refreshing, refresh } = useRefreshLimits(selectedIds, isFocused);
  const selected =
    selectedIds === null
      ? presentations
      : new Map([...presentations].filter(([id]) => selectedIds.has(id)));
  const accounts = collectLimitAccounts(selected);
  const initialAccount = accounts.find((candidate) => candidate.key === accountKey);
  const providerAccounts = initialAccount
    ? accounts.filter((candidate) => candidate.driver === initialAccount.driver)
    : [];
  const [activeAccountKey, setActiveAccountKey] = useState(accountKey);
  const account =
    providerAccounts.find((candidate) => candidate.key === activeAccountKey) ?? initialAccount;
  const providerPool = account
    ? collectLimitPools(accounts, now).find((candidate) => candidate.driver === account.driver)
    : undefined;
  const m = useMessages();
  const accountWindows =
    account && providerPool
      ? displayLimitWindows(providerPool, { antigravityOwnModelsOnly: false })
          .map((poolWindow) => {
            const member = poolWindow.members.find(
              (candidate) => candidate.account.key === account.key,
            );
            if (!member) return null;
            const reset = poolWindow.resets.find(
              (candidate) => candidate.member.account.key === account.key,
            );
            const details =
              providerPool.driver === "cursor"
                ? cursorUsageWindowDetails(poolWindow.id, providerPool, m)
                : undefined;
            return { poolWindow, member, reset, details };
          })
          .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
      : [];
  const [revealed, setRevealed] = useState(false);
  const colors = useProviderColors();
  const gt = useGT();

  const barColor = account
    ? (normalizeProviderAccentColor(account.accentColor) ??
      colors[usageProviderKind(account.driver) ?? "codex"])
    : colors.codex;
  const availableCredits = account?.limits.resetCredits?.availableCount ?? 0;

  return (
    <SettingsScreen
      title={gt({ context: "screen title" })`Account`}
      actions={[
        {
          accessibilityLabel: gt`Refresh`,
          icon: "arrow.clockwise",
          loading: refreshing,
          disabled: refreshing,
          onPress: () => void refresh(),
        },
      ]}
    >
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-3.5 px-4 pt-3.5"
        contentContainerStyle={{ paddingBottom: insets.bottom + 28 }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} />}
      >
        {!account || accountWindows.length === 0 ? (
          <Text className="text-base text-foreground-muted">
            <T>This account is no longer reporting limits on the selected environments.</T>
          </Text>
        ) : (
          <>
            {/* 1. Compact Profile Header Card */}
            <View className="flex-row items-center gap-3.5 rounded-[22px] border border-border-subtle/70 border-continuous bg-grouped-card px-4 py-3.5">
              <View className="size-[46px] shrink-0 items-center justify-center rounded-[14px] border border-border-subtle/70 bg-subtle">
                <ProviderIcon provider={account.driver} size={24} />
              </View>
              <View className="min-w-0 flex-1 gap-1">
                <View className="flex-row flex-wrap items-center gap-2">
                  <Text numberOfLines={1} className="shrink text-lg font-t3-bold text-foreground">
                    {account.displayName ??
                      providerClients.get(account.driver)?.label ??
                      account.driver}
                  </Text>
                  {account.plan ? (
                    <View
                      className="max-w-full rounded-full px-2.5 py-0.5"
                      style={{ backgroundColor: `${barColor}22` }}
                    >
                      <Text
                        numberOfLines={1}
                        className="text-[11px] font-t3-semibold"
                        style={{ color: barColor }}
                      >
                        {account.plan}
                      </Text>
                    </View>
                  ) : null}
                </View>
                {account.email ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={
                      revealed ? gt`Hide account email` : gt`Reveal account email`
                    }
                    hitSlop={{ top: 10, bottom: 10, left: 6, right: 12 }}
                    onPress={() => setRevealed((value) => !value)}
                    className="self-start flex-row items-center gap-1.5 active:opacity-60"
                  >
                    <Text numberOfLines={1} className="shrink text-sm text-foreground-muted">
                      {revealed ? account.email : "••••••@••••••"}
                    </Text>
                    <SymbolView
                      name={revealed ? "eye" : "eye.slash"}
                      size={13}
                      tintColorClassName="accent-foreground-tertiary"
                      type="monochrome"
                    />
                  </Pressable>
                ) : null}
              </View>
            </View>

            {providerAccounts.length > 1 ? (
              <View className="flex-row flex-wrap gap-2">
                {providerAccounts.map((candidate) => {
                  const isActive = candidate.key === account.key;
                  return (
                    <Pressable
                      key={candidate.key}
                      accessibilityRole="button"
                      accessibilityState={{ selected: isActive }}
                      onPress={() => {
                        setActiveAccountKey(candidate.key);
                        setRevealed(false);
                      }}
                      className={`rounded-full border px-3 py-1.5 active:opacity-70 ${
                        isActive
                          ? "border-foreground/20 bg-subtle-strong"
                          : "border-border-subtle/70 bg-grouped-card"
                      }`}
                    >
                      <Text
                        numberOfLines={1}
                        className={`text-xs font-t3-medium ${
                          isActive ? "text-foreground" : "text-foreground-muted"
                        }`}
                      >
                        {defaultNativeAccountLabel(
                          candidate,
                          providerClients.get(candidate.driver)?.label ?? String(candidate.driver),
                        )}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            ) : null}

            {/* 2. All Quota Window Cards for this Provider Account */}
            {accountWindows.map(({ poolWindow, member, reset, details }) => (
              <AccountQuotaWindowCard
                key={`${poolWindow.kind}:${poolWindow.id}`}
                poolWindow={poolWindow}
                member={member}
                reset={reset}
                label={details?.label}
                description={details?.description}
                barColor={barColor}
                now={now}
                locale={locale}
                onRefresh={() => void refresh()}
              />
            ))}

            {/* 3. Signed-in Environments as Compact Device Chips */}
            <View className="gap-3 rounded-[22px] border border-border-subtle/70 border-continuous bg-grouped-card p-4">
              <View className="flex-row items-center justify-between gap-2">
                <Text className="text-sm font-t3-semibold text-foreground-muted">
                  {account.environments.length
                    ? gt({
                        context: "heading for environments signed in to the account",
                      })`Signed in`
                    : gt({ context: "heading for where account limits come from" })`Source`}
                </Text>
                {account.environments.length > 0 ? (
                  <Text className="text-xs tabular-nums text-foreground-tertiary">
                    {account.environments.length}
                  </Text>
                ) : null}
              </View>
              {account.environments.length ? (
                <View className="flex-row flex-wrap gap-2">
                  {account.environments.map((environment) => (
                    <View
                      key={environment.environmentId}
                      className="flex-row items-center gap-1.5 rounded-xl border border-border-subtle/70 bg-subtle px-3 py-1.5"
                    >
                      <SymbolView
                        name="laptopcomputer"
                        size={13}
                        tintColorClassName="accent-foreground-muted"
                        type="monochrome"
                      />
                      <Text className="text-sm font-t3-medium text-foreground">
                        {environment.label}
                      </Text>
                    </View>
                  ))}
                </View>
              ) : (
                <Text className="text-sm text-foreground-muted">{account.sourceLabel}</Text>
              )}
            </View>

            {/* 4. Reset Credits with Count Pill + Hold-to-Reset Glass Button + Secondary Confirmation */}
            {account.redeem && account.limits.resetCredits ? (
              <View className="gap-3 rounded-[22px] border border-border-subtle/70 border-continuous bg-grouped-card p-4">
                <View className="flex-row items-center justify-between gap-2">
                  <Text className="text-sm font-t3-semibold text-foreground-muted">
                    <T>Reset credits</T>
                  </Text>
                  {availableCredits > 0 ? (
                    <View className="flex-row items-center gap-1 rounded-full border border-border-subtle/70 bg-subtle px-2.5 py-0.5">
                      <SymbolView
                        name="ticket"
                        size={12}
                        tintColorClassName="accent-foreground"
                        type="monochrome"
                      />
                      <Text className="text-xs font-t3-semibold tabular-nums text-foreground">
                        {gt`${{ count: availableCredits }} available`}
                      </Text>
                    </View>
                  ) : null}
                </View>
                <ResetCredits
                  key={account.key}
                  environmentId={account.redeem.environmentId}
                  input={account.redeem.input}
                  credits={account.limits.resetCredits}
                  now={now}
                  holdToConfirm
                  accentColor={barColor}
                />
              </View>
            ) : null}
          </>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}
