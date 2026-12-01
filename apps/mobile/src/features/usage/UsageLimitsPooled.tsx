import { useAtomValue } from "@effect/atom-react";
import { useIsFocused, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  EnvironmentId,
  type ServerProviderUsageWindow,
  type UsageLimitsCardDisplayPreference,
} from "@t3tools/contracts";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  collectMergedMagpieQuotaGroups,
  collectMergedUsageLimitBalances,
  displayLimitWindows,
  isAntigravityThirdPartyWindow,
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
  moveUsageLimitCard,
  nativeUsageLimitCardKey,
  orderUsageLimitCards,
  parseBalanceSplitSegments,
  resolveUsageCardAccounts,
  resolveVisibleAccountWindows,
  sanitizeUsageAccountLabel,
  sortAccountUsageWindows,
} from "@t3tools/shared/usageLimitsDisplay";
import { AsyncResult } from "effect/reactivity";
import { collectLimitNotices, cursorUsageWindowDetails } from "@t3tools/shared/usageLimitsCopy";
import { msg, T, useGT, useLocale, useMessages, Var } from "gt-react-native";
import { Fragment, type ReactNode, useId, useState } from "react";
import { Pressable, View } from "react-native";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { Defs, Path, Pattern, Rect, Svg } from "react-native-svg";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ProviderIcon } from "../../components/ProviderIcon";
import type { MessageResolver } from "../../i18n/messages";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { environmentPresentations } from "../../state/presentation";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { UsageBrandIcon } from "./UsageBrandIcon";
import { refillLabel, ResetCredits, resetLabels, useRefreshLimits } from "./UsageLimitsSection";
import { usageProviderKind, useProviderColors } from "./usageProviders";
import { useSyncedUsageLimitsDisplay } from "./useSyncedUsageLimitsDisplay";

const PACE_LABEL = {
  ahead: msg("Ahead of pace"),
  on: msg("On pace"),
  under: msg("Under pace"),
} as const;

function emailInitials(email: string) {
  const [local = "", domain = ""] = email.split("@");
  return `${local[0] ?? ""}${domain[0] ?? ""}`.toUpperCase();
}

function accountName(
  account: LimitAccount,
  resolve: MessageResolver,
  aliasByKey?: ReadonlyMap<string, string>,
) {
  const alias = aliasByKey?.get(account.key)?.trim();
  if (alias) return alias;
  if (account.displayName) return account.displayName;
  if (!account.email) return providerClients.get(account.driver)?.label ?? account.driver;
  return (
    emailInitials(account.email) || resolve(msg("Account", { $context: "fallback account name" }))
  );
}

function labelInitials(label: string) {
  const trimmed = label.trim();
  if (!trimmed) return "?";
  if (trimmed.includes("@")) {
    return emailInitials(trimmed) || "?";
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
function AccountChip({ email }: { readonly email: string }) {
  const hue = accountHue(email);
  return (
    <View
      className="size-5 items-center justify-center rounded-full"
      style={{ backgroundColor: `hsl(${hue}, 45%, 82%)` }}
    >
      <Text className="text-[9px] font-t3-bold" style={{ color: `hsl(${hue}, 45%, 28%)` }}>
        {emailInitials(email)}
      </Text>
    </View>
  );
}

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
  children,
}: {
  readonly timeLeft: number | null;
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
          className="absolute top-0.5 bottom-0.5 w-0.5 rounded-full bg-foreground"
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

function PoolWindowCard({
  pool,
  color,
  now,
  environmentIds,
  aliasByKey,
  label,
  description,
  wide,
}: {
  readonly pool: LimitPoolWindow;
  readonly color: string;
  readonly now: number;
  readonly environmentIds: readonly string[] | null;
  readonly aliasByKey?: ReadonlyMap<string, string> | undefined;
  readonly label?: string | null;
  readonly description?: string;
  readonly wide: boolean;
}) {
  const navigation = useNavigation();
  const gt = useGT();
  const m = useMessages();
  const [barWidth, setBarWidth] = useState(0);
  // Each segment needs room for its account, percent and reset to label itself.
  const segmentWidth = barWidth / Math.max(pool.columns.length, 1);
  const inlineLabels = wide && segmentWidth >= 96;
  const inlineReset = wide && segmentWidth >= 150;
  const inlineName = wide && segmentWidth >= 220;
  const nextRefill = pool.resets.find((reset) => reset.at > now && reset.restoresPercent > 0);
  const openAccount = (account: LimitAccount) =>
    navigation.navigate("SettingsUsageAccount", {
      accountKey: account.key,
      windowId: pool.id,
      windowKind: pool.kind,
      environmentIds,
    });
  const activeColumns = pool.columns.filter(
    (column): column is typeof column & { readonly window: NonNullable<typeof column.window> } =>
      column.window !== null,
  );
  const singleAccount = activeColumns.length === 1 ? activeColumns[0] : undefined;
  const defaultAccount = singleAccount?.account ?? activeColumns[0]?.account;
  const singleReset = singleAccount ? resetLabels(singleAccount.window, now, m) : null;
  const singleCredits = singleAccount?.account.limits.resetCredits?.availableCount ?? 0;

  const summary = wide ? (
    <>
      <View className="gap-1">
        <View className="gap-0.5">
          {label !== null ? (
            <Text className="text-sm font-t3-medium text-foreground">{label ?? pool.label}</Text>
          ) : null}
          <View className="flex-row items-baseline gap-1.5">
            <Text className="text-sm leading-[38px] text-foreground-muted">
              <T>
                <Text className="text-3xl leading-[38px] font-t3-bold tabular-nums text-foreground">
                  <Var>{pool.remainingPercent}</Var>%
                </Text>{" "}
                left
              </T>
            </Text>
          </View>
        </View>
        {pool.pace ? (
          <Text className="text-xs text-foreground-tertiary">{m(PACE_LABEL[pool.pace])}</Text>
        ) : null}
      </View>
      {description ? <Text className="text-xs text-foreground-muted">{description}</Text> : null}
      {nextRefill ? (
        <Text className="text-xs tabular-nums text-foreground-muted">
          {refillLabel(nextRefill.member.window, now, nextRefill.restoresPercent, m)}
        </Text>
      ) : null}
    </>
  ) : (
    <View className="gap-0.5">
      <View className="flex-row items-baseline justify-between gap-2">
        <View className="min-w-0 flex-1 flex-row items-baseline gap-1.5">
          {label !== null ? (
            <Text numberOfLines={1} className="shrink text-xs font-t3-medium text-foreground-muted">
              {label ?? pool.label}
            </Text>
          ) : null}
          {pool.pace ? (
            <Text numberOfLines={1} className="shrink-0 text-[11px] text-foreground-tertiary">
              {m(PACE_LABEL[pool.pace])}
            </Text>
          ) : null}
        </View>
        <View className="shrink-0 flex-row items-baseline gap-2">
          {singleReset?.compact ? (
            <View className="flex-row items-center gap-0.5">
              <SymbolView
                name="arrow.clockwise"
                size={10}
                tintColorClassName="accent-foreground-muted"
              />
              <Text className="text-[11px] tabular-nums text-foreground-muted">
                {singleReset.compact}
              </Text>
            </View>
          ) : null}
          {singleCredits > 0 ? (
            <View className="flex-row items-center gap-0.5">
              <SymbolView name="ticket" size={11} tintColorClassName="accent-icon" />
              <Text className="text-[11px] font-t3-medium tabular-nums text-foreground">
                {singleCredits}
              </Text>
            </View>
          ) : null}
          <Text className="text-base font-t3-bold tabular-nums text-foreground">
            {pool.remainingPercent}%
          </Text>
        </View>
      </View>
      {description ? (
        <Text numberOfLines={2} className="text-[11px] text-foreground-muted">
          {description}
        </Text>
      ) : null}
      {!singleAccount && nextRefill ? (
        <Text numberOfLines={1} className="text-[11px] tabular-nums text-foreground-muted">
          {refillLabel(nextRefill.member.window, now, nextRefill.restoresPercent, m)}
        </Text>
      ) : null}
    </View>
  );
  const compactBarHeightClass = singleAccount ? "h-3.5" : "h-5";
  const bar = (
    <View
      className="flex-row gap-1"
      onLayout={(event) => setBarWidth(event.nativeEvent.layout.width)}
    >
      {pool.columns.map((member, index) => {
        if (!member.window)
          return (
            <View
              key={member.account.key}
              className={wide ? "h-9 min-w-0 flex-1" : `${compactBarHeightClass} min-w-0 flex-1`}
            />
          );
        const { account, window } = member;
        const resolvedName = accountName(account, m, aliasByKey);
        const hasCustomLabel = Boolean(aliasByKey?.get(account.key)?.trim() || account.displayName);
        const timeLeft = paceRemainingPercent(window, now);
        const credits = account.limits.resetCredits?.availableCount ?? 0;
        const resetsIn = resetLabels(window, now, m)?.compact;
        const segmentClassName = wide
          ? "h-9 min-w-0 flex-1 rounded-md"
          : `${compactBarHeightClass} min-w-0 flex-1 rounded-md`;
        const segmentBody = (
          <>
            <PaceGap timeLeft={timeLeft}>
              <View className="absolute inset-0 rounded-md bg-subtle" />
              <View className="absolute inset-0 overflow-hidden rounded-md">
                <AccountSegment
                  remaining={remainingPercent(window)}
                  color={normalizeProviderAccentColor(account.accentColor) ?? color}
                  refillPercent={window.resetsAt ? member.refillPercent : 0}
                />
              </View>
            </PaceGap>
            {inlineLabels ? (
              <View
                pointerEvents="none"
                className="absolute inset-0 flex-row items-center justify-between gap-2 overflow-hidden rounded-md px-2"
              >
                <View className="min-w-0 shrink flex-row items-center gap-1.5">
                  {account.email ? <AccountChip email={account.email} /> : null}
                  {account.email && !(hasCustomLabel && inlineName) ? null : (
                    <Text
                      numberOfLines={1}
                      className="min-w-0 shrink text-xs font-t3-medium text-foreground"
                    >
                      {resolvedName}
                    </Text>
                  )}
                  <Text className="text-sm font-t3-bold tabular-nums text-foreground">
                    {remainingPercent(window)}%
                  </Text>
                </View>
                {inlineReset && (resetsIn || credits) ? (
                  <View className="shrink-0 flex-row items-center gap-1 rounded bg-grouped-card/85 px-1.5 py-0.5">
                    {resetsIn ? (
                      <>
                        <SymbolView
                          name="arrow.clockwise"
                          size={11}
                          tintColorClassName="accent-foreground-muted"
                        />
                        <Text className="text-xs tabular-nums text-foreground-muted">
                          {resetsIn}
                        </Text>
                      </>
                    ) : null}
                    {credits ? (
                      <>
                        <SymbolView name="ticket" size={12} tintColorClassName="accent-icon" />
                        <Text className="text-xs font-t3-medium tabular-nums text-foreground">
                          {credits}
                        </Text>
                      </>
                    ) : null}
                  </View>
                ) : null}
              </View>
            ) : singleAccount ? null : (
              <View
                pointerEvents="none"
                className="absolute inset-0 items-center justify-center overflow-hidden rounded-md"
              >
                <Text
                  numberOfLines={1}
                  className="max-w-full shrink text-[11px] font-t3-medium tabular-nums text-foreground"
                >
                  {index + 1}
                </Text>
              </View>
            )}
          </>
        );
        if (singleAccount) {
          return (
            <View key={account.key} className={segmentClassName}>
              {segmentBody}
            </View>
          );
        }
        return (
          <Pressable
            key={account.key}
            accessibilityRole="button"
            accessibilityLabel={
              timeLeft === null
                ? gt("Segment {index}, {account}, {remaining}% left", {
                    index: index + 1,
                    account: resolvedName,
                    remaining: remainingPercent(window),
                  })
                : gt(
                    "Segment {index}, {account}, {remaining}% left, {timeLeft}% of the window left",
                    {
                      index: index + 1,
                      account: resolvedName,
                      remaining: remainingPercent(window),
                      timeLeft,
                    },
                  )
            }
            accessibilityHint={gt("Show account details")}
            hitSlop={4}
            onPress={() => openAccount(account)}
            className={segmentClassName}
          >
            {segmentBody}
          </Pressable>
        );
      })}
    </View>
  );
  const legend = (
    <View className={wide ? undefined : "gap-0.5 pt-0.5"}>
      {pool.columns.map(({ account, window }, index) => {
        if (!window) return null;
        const resolvedName = accountName(account, m, aliasByKey);
        const segmentColor = normalizeProviderAccentColor(account.accentColor) ?? color;
        const credits = account.limits.resetCredits?.availableCount ?? 0;
        const reset = resetLabels(window, now, m);
        const resetsIn = reset?.full;
        return (
          <Pressable
            key={account.key}
            accessibilityRole="button"
            accessibilityLabel={
              resetsIn && credits
                ? gt(
                    "Segment {index}, {account}, {remaining}% left, {resetsIn}, {credits, plural, other {{credits} reset credits banked}}",
                    {
                      index: index + 1,
                      account: resolvedName,
                      remaining: remainingPercent(window),
                      resetsIn,
                      credits,
                    },
                  )
                : resetsIn
                  ? gt("Segment {index}, {account}, {remaining}% left, {resetsIn}", {
                      index: index + 1,
                      account: resolvedName,
                      remaining: remainingPercent(window),
                      resetsIn,
                    })
                  : credits
                    ? gt(
                        "Segment {index}, {account}, {remaining}% left, {credits, plural, other {{credits} reset credits banked}}",
                        {
                          index: index + 1,
                          account: resolvedName,
                          remaining: remainingPercent(window),
                          credits,
                        },
                      )
                    : gt("Segment {index}, {account}, {remaining}% left", {
                        index: index + 1,
                        account: resolvedName,
                        remaining: remainingPercent(window),
                      })
            }
            accessibilityHint={gt("Show account details")}
            onPress={() => openAccount(account)}
            className={
              wide
                ? "min-h-[44px] flex-row items-center gap-2 active:opacity-60"
                : "min-h-[28px] flex-row items-center gap-1.5 py-0.5 active:opacity-60"
            }
          >
            <View
              className={
                wide
                  ? "relative size-5 items-center justify-center overflow-hidden rounded-md bg-subtle-strong"
                  : "relative size-4 items-center justify-center overflow-hidden rounded bg-subtle-strong"
              }
            >
              <View
                pointerEvents="none"
                className="absolute inset-0"
                style={{ backgroundColor: segmentColor, opacity: 0.35 }}
              />
              <Text
                className={
                  wide
                    ? "text-xs font-t3-medium tabular-nums text-foreground"
                    : "text-[10px] font-t3-medium tabular-nums text-foreground"
                }
              >
                {index + 1}
              </Text>
            </View>
            <Text
              numberOfLines={1}
              className={
                wide
                  ? "min-w-0 flex-1 text-sm font-t3-medium text-foreground"
                  : "min-w-0 flex-1 text-xs font-t3-medium text-foreground"
              }
            >
              {resolvedName}
            </Text>
            <Text
              className={
                wide
                  ? "text-sm font-t3-medium tabular-nums text-foreground"
                  : "text-xs font-t3-semibold tabular-nums text-foreground"
              }
            >
              {remainingPercent(window)}%
            </Text>
            <View className="flex-row items-center gap-1">
              {resetsIn ? (
                <>
                  <SymbolView
                    name="arrow.clockwise"
                    size={wide ? 12 : 10}
                    tintColorClassName="accent-foreground-muted"
                  />
                  <Text
                    className={
                      wide
                        ? "text-xs tabular-nums text-foreground-muted"
                        : "text-[11px] tabular-nums text-foreground-muted"
                    }
                  >
                    {reset?.compact}
                  </Text>
                </>
              ) : null}
              {credits ? (
                <>
                  {resetsIn ? <Text className="text-xs text-foreground-tertiary">·</Text> : null}
                  <SymbolView
                    name="ticket"
                    size={wide ? 13 : 11}
                    tintColorClassName="accent-icon"
                  />
                  <Text
                    className={
                      wide
                        ? "text-xs font-t3-medium tabular-nums text-foreground"
                        : "text-[11px] font-t3-medium tabular-nums text-foreground"
                    }
                  >
                    {credits}
                  </Text>
                </>
              ) : null}
            </View>
          </Pressable>
        );
      })}
    </View>
  );
  if (wide) {
    const content = (
      <>
        <View className="w-44 gap-1">{summary}</View>
        <View className="min-w-0 flex-1 gap-1">
          {bar}
          {inlineLabels ? null : legend}
        </View>
      </>
    );
    if (!defaultAccount) {
      return (
        <View className="flex-row items-center gap-6 rounded-[24px] border-continuous bg-grouped-card p-4">
          {content}
        </View>
      );
    }
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityHint={gt("Show account details")}
        onPress={() => openAccount(defaultAccount)}
        className="flex-row items-center gap-6 rounded-[24px] border-continuous bg-grouped-card p-4 active:opacity-80"
      >
        {content}
      </Pressable>
    );
  }
  if (!defaultAccount) {
    return (
      <View className="gap-1.5">
        {summary}
        {bar}
        {singleAccount ? null : legend}
      </View>
    );
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityHint={gt("Show account details")}
      hitSlop={{ top: 4, bottom: 4, left: 14, right: 14 }}
      onPress={() => openAccount(defaultAccount)}
      className="gap-1.5 py-0.5 active:opacity-75"
    >
      {summary}
      {bar}
      {singleAccount ? null : legend}
    </Pressable>
  );
}

function MobileMetricRow({
  window,
  label,
  description,
  color,
  now,
}: {
  readonly window: ServerProviderUsageWindow;
  readonly label: string;
  readonly description?: string | undefined;
  readonly color: string;
  readonly now: number;
}) {
  const m = useMessages();
  const remaining = remainingPercent(window);
  const timeLeft = paceRemainingPercent(window, now);
  const pace = paceOf(window, now);
  const reset = resetLabels(window, now, m)?.compact;

  return (
    <View className="gap-1.5">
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
          <Text className="text-base font-t3-bold tabular-nums text-foreground">{remaining}%</Text>
        </View>
      </View>
      <View className="h-3.5 w-full rounded-md">
        <PaceGap timeLeft={timeLeft}>
          <View className="absolute inset-0 rounded-md bg-subtle" />
          <View className="absolute inset-0 overflow-hidden rounded-md">
            <AccountSegment
              remaining={remaining}
              color={color}
              refillPercent={window.resetsAt ? window.usedPercent : 0}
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

function buildFilteredNativePool(
  pool: LimitPool,
  cardPref: UsageLimitsCardDisplayPreference | undefined,
  legacyHiddenSet: ReadonlySet<string>,
  fallbackTitle: string,
  now: number,
): {
  readonly pool: LimitPool | null;
  readonly visibleAccountCount: number;
  readonly aliasByKey: ReadonlyMap<string, string>;
} {
  const accountInputs = pool.accounts.map((account) => ({
    key: account.key,
    defaultLabel: defaultNativeAccountLabel(account, fallbackTitle),
    account,
  }));
  const { visible: visibleAccounts } = resolveUsageCardAccounts(accountInputs, cardPref);
  const aliasByKey = new Map<string, string>();
  for (const entry of visibleAccounts) {
    if (entry.alias) {
      aliasByKey.set(entry.key, entry.alias);
    }
  }
  if (visibleAccounts.length === 0) {
    return { pool: null, visibleAccountCount: 0, aliasByKey };
  }

  const filteredAccounts = visibleAccounts
    .map((entry) => {
      const { account } = entry.account;
      const accountPref = cardPref?.accounts?.[entry.key];
      const filteredWindows = resolveVisibleAccountWindows(
        account.limits.windows,
        accountPref,
        legacyHiddenSet,
        String(pool.driver),
      );
      if (filteredWindows.length === 0) return null;
      return filteredWindows.length === account.limits.windows.length
        ? account
        : { ...account, limits: { ...account.limits, windows: filteredWindows } };
    })
    .filter((account): account is LimitAccount => account !== null);

  if (filteredAccounts.length === 0) {
    return { pool: null, visibleAccountCount: visibleAccounts.length, aliasByKey };
  }

  const rebuilt = collectLimitPools(filteredAccounts, now)[0];
  if (!rebuilt) {
    return { pool: null, visibleAccountCount: visibleAccounts.length, aliasByKey };
  }

  if (!cardPref?.accountOrder || cardPref.accountOrder.length === 0) {
    return { pool: rebuilt, visibleAccountCount: visibleAccounts.length, aliasByKey };
  }

  const rankByKey = new Map(visibleAccounts.map((entry, idx) => [entry.key, idx]));
  const orderedAccounts = [...rebuilt.accounts].sort(
    (left, right) =>
      (rankByKey.get(left.key) ?? Number.MAX_SAFE_INTEGER) -
      (rankByKey.get(right.key) ?? Number.MAX_SAFE_INTEGER),
  );
  const orderedWindows = rebuilt.windows.map((window) => ({
    ...window,
    columns: [...window.columns].sort(
      (left, right) =>
        (rankByKey.get(left.account.key) ?? Number.MAX_SAFE_INTEGER) -
        (rankByKey.get(right.account.key) ?? Number.MAX_SAFE_INTEGER),
    ),
  }));
  return {
    pool: {
      ...rebuilt,
      accounts: orderedAccounts,
      windows: orderedWindows,
    },
    visibleAccountCount: visibleAccounts.length,
    aliasByKey,
  };
}

export function UsageLimitsSection({
  now,
  failedLabels,
  selectedEnvironmentIds,
  wide = false,
  viewMode = "compact",
}: {
  readonly now: number;
  readonly failedLabels: readonly string[];
  readonly selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null;
  readonly wide?: boolean;
  readonly viewMode?: UsageLimitsViewMode;
}) {
  const compactGrid = wide && viewMode === "compact";
  const detailedWide = wide && viewMode === "standard";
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
  const includeAntigravityThirdParty =
    AsyncResult.isSuccess(preferencesResult) &&
    preferencesResult.value.antigravityIncludeThirdPartyLimits === true;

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

  const handleMoveCard = (index: number, delta: -1 | 1) => {
    const nextOrder = moveUsageLimitCard(visibleCards, displayPreferences.cardOrder, index, delta);
    if (nextOrder) {
      patchDisplayPreferences({ cardOrder: nextOrder });
    }
  };

  const handleRestoreCard = (cardKey: string) => {
    const existing = displayPreferences.cards?.[cardKey];
    if (!existing) return;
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
    readonly cardKey: string;
    readonly title: string;
    readonly driver?: string | undefined;
    readonly providerHint?: string | undefined;
    readonly accountCount?: number | undefined;
    readonly subtitle?: string | undefined;
    readonly index: number;
    readonly customized: boolean;
    readonly antigravityToggle?: boolean | undefined;
    readonly onPageBackground?: boolean | undefined;
    readonly onTitlePress?: (() => void) | undefined;
  }) => {
    const buttonBg = opts.onPageBackground ? "bg-grouped-card" : "bg-subtle";
    const titleContent = (
      <>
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
              {gt("{count} accounts", { count: opts.accountCount })}
            </Text>
          </View>
        ) : null}
      </>
    );

    return (
      <View
        className={
          opts.onPageBackground
            ? "flex-row items-center justify-between gap-2 px-1"
            : "flex-row items-center justify-between gap-2"
        }
      >
        {opts.onTitlePress ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={opts.title}
            accessibilityHint={gt("Show account details")}
            hitSlop={{ top: 10, bottom: 6, left: 14, right: 8 }}
            onPress={opts.onTitlePress}
            className="min-w-0 flex-1 flex-row items-center gap-2 active:opacity-70"
          >
            {titleContent}
          </Pressable>
        ) : (
          <View className="min-w-0 flex-1 flex-row items-center gap-2">{titleContent}</View>
        )}
        <View className="shrink-0 flex-row items-center gap-1.5">
          {opts.subtitle ? (
            <Text numberOfLines={1} className="mr-1 max-w-[104px] text-xs text-foreground-muted">
              {opts.subtitle}
            </Text>
          ) : null}
          {opts.antigravityToggle ? (
            <Pressable
              accessibilityRole="switch"
              accessibilityState={{ checked: includeAntigravityThirdParty }}
              accessibilityLabel={gt("Show Claude and GPT limits in Antigravity")}
              hitSlop={4}
              onPress={() =>
                void saveLocalPreferences({
                  antigravityIncludeThirdPartyLimits: !includeAntigravityThirdParty,
                })
              }
              className={`${
                detailedWide ? "h-8 px-2.5" : "h-6 px-2"
              } flex-row items-center rounded-full active:opacity-60 ${
                includeAntigravityThirdParty ? "bg-subtle-strong" : buttonBg
              }`}
            >
              <Text
                numberOfLines={1}
                className={`${detailedWide ? "text-xs" : "text-[11px]"} font-t3-medium ${
                  includeAntigravityThirdParty ? "text-foreground" : "text-foreground-muted"
                }`}
              >
                {includeAntigravityThirdParty ? gt("All models") : gt("Gemini only")}
              </Text>
            </Pressable>
          ) : null}
          {visibleCards.length > 1 ? (
            <View className="flex-row items-center gap-1">
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt("Move {label} up", { label: opts.title })}
                disabled={opts.index === 0}
                hitSlop={6}
                onPress={() => handleMoveCard(opts.index, -1)}
                className={`${
                  detailedWide ? `size-8 ${buttonBg}` : `size-6 ${buttonBg}`
                } items-center justify-center rounded-full active:opacity-60 disabled:opacity-35`}
              >
                <SymbolView
                  name="arrow.up"
                  size={detailedWide ? 13 : 11}
                  tintColorClassName="accent-foreground-muted"
                  type="monochrome"
                  weight="semibold"
                />
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt("Move {label} down", { label: opts.title })}
                disabled={opts.index === visibleCards.length - 1}
                hitSlop={6}
                onPress={() => handleMoveCard(opts.index, 1)}
                className={`${
                  detailedWide ? `size-8 ${buttonBg}` : `size-6 ${buttonBg}`
                } items-center justify-center rounded-full active:opacity-60 disabled:opacity-35`}
              >
                <SymbolView
                  name="arrow.down"
                  size={detailedWide ? 13 : 11}
                  tintColorClassName="accent-foreground-muted"
                  type="monochrome"
                  weight="semibold"
                />
              </Pressable>
            </View>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt("Manage {label}", { label: opts.title })}
            hitSlop={6}
            onPress={() => openCardDetail(opts.cardKey)}
            className={`${
              detailedWide ? `size-8 ${buttonBg}` : `size-6 ${buttonBg}`
            } relative items-center justify-center rounded-full active:opacity-60`}
          >
            <SymbolView
              name="ellipsis"
              size={detailedWide ? 13 : 11}
              tintColorClassName="accent-foreground-muted"
              type="monochrome"
              weight="semibold"
            />
            {opts.customized ? (
              <View className="absolute top-0.5 right-0.5 size-1.5 rounded-full bg-primary" />
            ) : null}
          </Pressable>
        </View>
      </View>
    );
  };

  const renderUnifiedCard = (card: UnifiedMobileCard, index: number) => {
    const cardPref = displayPreferences.cards?.[card.cardKey];

    if (card.kind === "native") {
      const { pool } = card;
      const color = colors[usageProviderKind(pool.driver) ?? "codex"];
      const hasAntigravityThirdParty =
        pool.driver === "antigravity" &&
        pool.windows.some(isAntigravityThirdPartyWindow) &&
        pool.windows.some((window) => !isAntigravityThirdPartyWindow(window));

      const {
        pool: effectivePool,
        visibleAccountCount,
        aliasByKey,
      } = buildFilteredNativePool(pool, cardPref, legacyHiddenSet, card.title, now);
      const windows = effectivePool
        ? displayLimitWindows(effectivePool, {
            antigravityOwnModelsOnly: !includeAntigravityThirdParty,
          })
        : [];
      const primaryWindow = windows.find((window) =>
        window.columns.some((column) => column.window !== null),
      );
      const primaryAccount = primaryWindow?.columns.find(
        (column) => column.window !== null,
      )?.account;
      const openPrimaryAccount =
        primaryWindow && primaryAccount
          ? () =>
              navigation.navigate("SettingsUsageAccount", {
                accountKey: primaryAccount.key,
                windowId: primaryWindow.id,
                windowKind: primaryWindow.kind,
                environmentIds: environmentIdList,
              })
          : null;

      const header = renderCardHeader({
        cardKey: card.cardKey,
        title: card.title,
        driver: String(pool.driver),
        index,
        customized: Boolean(cardPref),
        antigravityToggle: hasAntigravityThirdParty,
        onPageBackground: detailedWide,
        onTitlePress: detailedWide ? (openPrimaryAccount ?? undefined) : undefined,
      });

      const windowCards =
        visibleAccountCount === 0 ? (
          <Text className="py-1 text-xs text-foreground-muted">
            <T>All accounts hidden. Tap to manage.</T>
          </Text>
        ) : windows.length === 0 ? (
          <Text className="py-1 text-xs text-foreground-muted">
            <T>All quota windows hidden.</T>
          </Text>
        ) : (
          windows.map((window, windowIndex) => {
            const details =
              pool.driver === "cursor"
                ? cursorUsageWindowDetails(window.id, effectivePool ?? pool, m)
                : undefined;
            return (
              <Fragment key={`${window.kind}:${window.id}`}>
                {!detailedWide && windowIndex > 0 ? (
                  <View className="my-0.5 h-px bg-border-subtle/50" />
                ) : null}
                <PoolWindowCard
                  pool={window}
                  color={color}
                  now={now}
                  environmentIds={environmentIdList}
                  aliasByKey={aliasByKey}
                  label={details?.label}
                  description={details?.description}
                  wide={detailedWide}
                />
              </Fragment>
            );
          })
        );

      if (detailedWide) {
        return (
          <View key={card.cardKey} className="gap-3">
            {header}
            {visibleAccountCount === 0 || windows.length === 0 ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={card.title}
                accessibilityHint={gt("Open card settings and account details")}
                onPress={() => openCardDetail(card.cardKey)}
                className="rounded-[24px] border-continuous bg-grouped-card p-4 active:opacity-80"
              >
                {windowCards}
              </Pressable>
            ) : (
              windowCards
            )}
          </View>
        );
      }

      const cardBody = (
        <>
          {header}
          <View className={compactGrid ? "gap-2" : "gap-1.5"}>{windowCards}</View>
        </>
      );

      if (!openPrimaryAccount) {
        return (
          <Pressable
            key={card.cardKey}
            accessibilityRole="button"
            accessibilityLabel={card.title}
            accessibilityHint={gt("Open card settings and account details")}
            onPress={() => openCardDetail(card.cardKey)}
            className={`${cardShellClassName} active:opacity-80`}
          >
            {cardBody}
          </Pressable>
        );
      }

      return (
        <Pressable
          key={card.cardKey}
          accessibilityRole="button"
          accessibilityLabel={card.title}
          accessibilityHint={gt("Show account details")}
          onPress={openPrimaryAccount}
          className={`${cardShellClassName} active:opacity-80`}
        >
          {cardBody}
        </Pressable>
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

      return (
        <Pressable
          key={card.cardKey}
          accessibilityRole="button"
          accessibilityLabel={group.label}
          accessibilityHint={gt("Open card settings and account details")}
          onPress={() => openCardDetail(card.cardKey)}
          className={`${cardShellClassName} active:opacity-85`}
        >
          {renderCardHeader({
            cardKey: card.cardKey,
            title: group.label,
            accountCount: visibleAccounts.length,
            subtitle: singleSubtitle,
            index,
            customized: Boolean(cardPref),
          })}
          {visibleAccounts.length === 0 ? (
            <Text className="py-1 text-xs text-foreground-muted">
              <T>All accounts hidden. Tap to manage.</T>
            </Text>
          ) : (
            <View className={compactGrid ? "gap-2.5" : "gap-2"}>
              {visibleAccounts.map((entry, accountIndex) => {
                const { account } = entry.account;
                const accountPref = cardPref?.accounts?.[entry.key];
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
        </Pressable>
      );
    }

    const { balance } = card;
    const { entry } = balance;
    const splitSegments = parseBalanceSplitSegments(entry.split);

    return (
      <Pressable
        key={card.cardKey}
        accessibilityRole="button"
        accessibilityLabel={entry.label}
        accessibilityHint={gt("Open card settings")}
        onPress={() => openCardDetail(card.cardKey)}
        className={`${cardShellClassName} active:opacity-85`}
      >
        {renderCardHeader({
          cardKey: card.cardKey,
          title: entry.label,
          providerHint: entry.provider,
          index,
          customized: Boolean(cardPref),
        })}
        <Text className="text-xl font-t3-bold tabular-nums text-foreground">{entry.balance}</Text>
        {splitSegments.length >= 2 ? (
          <View className="h-1.5 flex-row gap-0.5 overflow-hidden rounded-full bg-subtle">
            {splitSegments.map((segment, segIndex) => (
              <View
                key={`${segment.label}:${segment.text}`}
                className={
                  segIndex === 0
                    ? "h-full rounded-full bg-foreground/30"
                    : "h-full rounded-full bg-foreground/75"
                }
                style={{ flex: Math.max(segment.ratio, 0.03) }}
              />
            ))}
          </View>
        ) : null}
        {entry.split && entry.split.length > 0 ? (
          <View className="gap-1 border-t border-border-subtle/50 pt-1.5">
            {entry.split.map((part) => (
              <View key={`${part.label}:${part.text}`} className="flex-row justify-between gap-2">
                <Text className="shrink text-xs text-foreground-muted">{part.label}</Text>
                <Text className="text-xs font-t3-medium tabular-nums text-foreground">
                  {part.text}
                </Text>
              </View>
            ))}
          </View>
        ) : null}
      </Pressable>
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
            ? gt("Select an environment to see limits.")
            : gt("No provider on the selected environments reports subscription limits.")}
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
        <View className="gap-2 rounded-2xl border border-dashed border-border-subtle/80 px-3.5 py-3">
          <Text className="text-xs font-t3-medium text-foreground-muted">
            <T>Hidden cards</T>
          </Text>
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
                      {gt("{remaining}% left", { remaining: remainingPercent(window) })}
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
              {gt("{count, plural, one {Show {count} notice} other {Show {count} notices}}", {
                count: activeNoticeKeys.length,
              })}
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
              accessibilityLabel={gt("Dismiss notices")}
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
            accessibilityLabel={gt("Refresh")}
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
      title={gt("Account", { $context: "screen title" })}
      actions={[
        {
          accessibilityLabel: gt("Refresh"),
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
                      revealed ? gt("Hide account email") : gt("Reveal account email")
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
                    ? gt("Signed in", {
                        $context: "heading for environments signed in to the account",
                      })
                    : gt("Source", { $context: "heading for where account limits come from" })}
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
                        {gt("{count} available", { count: availableCredits })}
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
