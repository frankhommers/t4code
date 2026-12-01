import type {
  ProviderDriverKind,
  ServerProviderUsageWindow,
  UsageLimitHistorySeries,
  UsageLimitsCardDisplayPreference,
} from "@t3tools/contracts";
import {
  CHATGPT_USAGE_URL,
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  collectMergedMagpieQuotaGroups,
  collectMergedUsageLimitBalances,
  displayLimitWindows,
  type LimitAccount,
  type LimitPool,
  type LimitPoolMember,
  type MergedExtraQuotaGroup,
  type MergedUsageLimitBalance,
  paceOf,
  paceRemainingPercent,
  remainingPercent,
  type ResetCreditChoice,
} from "@t3tools/shared/usageLimits";
import {
  balanceUsageLimitCardKey,
  magpieUsageLimitCardKey,
  moveUsageLimitCard,
  nativeUsageAccountLegacyKeys,
  nativeUsageAccountPreferenceKey,
  nativeUsageLimitCardKey,
  orderUsageLimitCards,
  parseBalanceSplitSegments,
  resolveUsageCardAccounts,
  resolveVisibleAccountWindows,
  sanitizeUsageAccountLabel,
  sortAccountUsageWindows,
} from "@t3tools/shared/usageLimitsDisplay";
import {
  collectExternalUsageLinks,
  collectLimitNotices,
  cursorUsageWindowDetails,
  formatDuration,
  formatResetsIn,
  resetCreditChoices,
} from "@t3tools/shared/usageLimitsCopy";
import type { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import { T, Var, useGT, useMessages } from "gt-react";
import {
  AlertTriangleIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  ChevronDownIcon,
  ExternalLinkIcon,
  EyeIcon,
  EyeOffIcon,
  MoreHorizontalIcon,
  TicketIcon,
  XIcon,
} from "lucide-react";
import {
  createContext,
  Fragment,
  type ReactNode,
  type RefObject,
  use,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { ensureLocalApi } from "../../localApi";
import { usePrimarySettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { OpenAI } from "../Icons";
import { providerClients } from "../settings/providerDriverMeta";
import { RedactedSensitiveText } from "../settings/RedactedSensitiveText";
import { Alert, AlertAction, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Popover, PopoverCreateHandle, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { UsageBrandIcon } from "./UsageBrandIcon";
import {
  UsageLimitCardDetailDialog,
  type DetailAccountItem,
  type UsageLimitCardDetailTarget,
} from "./UsageLimitCardDetailDialog";
import { PaceIcon, ResetCreditDialog, barColor, usePaceMark, useResetCredit } from "./UsageLimits";
import {
  appendLimitHistory,
  buildPaceCurveModel,
  clearHiddenLimitWindowsForDriver,
  limitWindowVisibilityKey,
  mergeExternalLimitHistory,
  readLimitHistory,
  recordUsageLimitHistory,
  type LimitHistoryStore,
  type PaceCurveModel,
} from "./usageLimitHistory";
import {
  saveUsagePagePreferences,
  useUsagePagePreferences,
  type UsageLimitsViewMode,
} from "./usagePagePreferences";
import { useSyncedUsageLimitsDisplay } from "./useSyncedUsageLimitsDisplay";

function labelInitials(label: string): string {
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

function accountHue(seed: string): number {
  let hash = 0;
  for (let index = 0; index < seed.length; index += 1) {
    hash = (hash * 31 + seed.charCodeAt(index)) | 0;
  }
  return Math.abs(hash) % 360;
}

function AccountBadgeAvatar({
  label,
  hueSeed,
}: {
  readonly label: string;
  readonly hueSeed: string;
}) {
  const hue = accountHue(hueSeed);
  return (
    <span
      aria-hidden="true"
      className="inline-flex size-4.5 shrink-0 items-center justify-center rounded-full text-3xs leading-none font-semibold"
      style={{ backgroundColor: `oklch(0.85 0.08 ${hue})`, color: `oklch(0.35 0.1 ${hue})` }}
    >
      {labelInitials(label)}
    </span>
  );
}

function AccountAvatar({
  account,
  className,
}: {
  readonly account: LimitAccount;
  readonly className?: string;
}) {
  if (account.redeem) {
    return (
      <ProviderInstanceIcon
        driverKind={account.driver}
        displayName={
          account.displayName ??
          providerClients.get(account.driver)?.label ??
          String(account.driver)
        }
        accentColor={account.accentColor}
        showBadge={Boolean(account.displayName)}
        indicatorBackground="var(--popover)"
        className={cn("size-5", className)}
        iconClassName="size-4 text-foreground/80"
      />
    );
  }
  const seed = account.email ?? account.displayName ?? account.key;
  return <AccountBadgeAvatar label={account.displayName ?? seed} hueSeed={seed} />;
}

function Row({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3">
      <span className="text-muted-foreground">{label}</span>
      <span className="min-w-0 text-foreground tabular-nums">{children}</span>
    </div>
  );
}

function SegmentPopover({
  account,
  displayLabel,
  window,
  now,
  redeem,
  onRedeem,
}: {
  readonly account: LimitAccount;
  readonly displayLabel: string;
  readonly window: LimitPoolMember["window"];
  readonly now: number;
  readonly redeem: ReturnType<typeof useResetCredit> | null;
  readonly onRedeem: (choice: ResetCreditChoice) => void;
}) {
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const gt = useGT();
  const m = useMessages();
  const remaining = remainingPercent(window);
  const timeLeft = paceRemainingPercent(window, now);
  const resetsIn = formatResetsIn(window, now, m, "in");
  const where =
    account.environments.length > 0
      ? account.environments.map((environment) => environment.label).join(", ")
      : account.sourceLabel;
  const choices =
    redeem && account.redeem && account.limits.resetCredits?.availableCount
      ? resetCreditChoices(account.limits.resetCredits, account.redeem.input, now, true, m)
      : [];
  return (
    <div className="flex w-72 max-w-[calc(100vw-3rem)] flex-col gap-2.5 text-xs">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="flex items-center gap-2 text-sm font-medium text-foreground">
          <AccountAvatar account={account} />
          <span className="truncate">{displayLabel}</span>
        </span>
        {account.email ? (
          <RedactedSensitiveText
            value={account.email}
            ariaLabel={gt("Toggle account email visibility")}
            revealTooltip={gt("Click to reveal email")}
            hideTooltip={gt("Click to hide email")}
            className="w-fit"
          />
        ) : null}
      </div>
      <div className="flex flex-col gap-1 border-t border-border/60 pt-2.5">
        {account.plan ? (
          <Row label={gt("Plan", { $context: "subscription plan" })}>{account.plan}</Row>
        ) : null}
        {where ? (
          <Row
            label={
              account.environments.length > 0
                ? gt("Signed in")
                : gt("Via", { $context: "signed in through a source" })
            }
          >
            {where}
          </Row>
        ) : null}
      </div>
      <div className="flex flex-col gap-1 border-t border-border/60 pt-2.5">
        <Row label={gt("Quota")}>
          <T context="remaining usage percentage">
            <Var>{remaining}</Var>% left
          </T>
        </Row>
        {timeLeft !== null ? (
          <Row label={gt("Even pace")}>
            <T context="even pace remaining percentage">
              <Var>{timeLeft}</Var>% left
            </T>
          </Row>
        ) : null}
        {resetsIn ? (
          <Row label={gt("Resets")}>
            <span className="flex flex-wrap gap-x-1.5">
              <span>{resetsIn}</span>
              {window.resetsAt ? (
                <span className="text-muted-foreground">
                  ({formatUpcomingTimestamp(window.resetsAt, timestampFormat, now)})
                </span>
              ) : null}
            </span>
          </Row>
        ) : null}
      </div>
      {choices.length > 0 ? (
        <div className="flex flex-col gap-2 border-t border-border/60 pt-2.5">
          {choices.map((choice) => (
            <div key={choice.key} className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">{choice.summary}</span>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={redeem?.busy || !redeem?.canManageProviders}
                onClick={() => onRedeem(choice)}
              >
                {choice.actionLabel}
              </Button>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

interface SegmentPayload {
  readonly account: LimitAccount;
  readonly displayLabel: string;
  readonly window: LimitPoolMember["window"];
  readonly redeem: ReturnType<typeof useResetCredit> | null;
}

const SegmentPopoverContext = createContext<ReturnType<
  typeof PopoverCreateHandle<SegmentPayload>
> | null>(null);

function ActiveSegmentPopover({
  handle,
  actions,
  payload,
  pools,
  now,
}: {
  readonly handle: ReturnType<typeof PopoverCreateHandle<SegmentPayload>>;
  readonly actions: RefObject<PopoverPrimitive.Root.Actions | null>;
  readonly payload: SegmentPayload;
  readonly pools: readonly LimitPool[];
  readonly now: number;
}) {
  const available = pools.some((pool) =>
    pool.accounts.some(
      (account) =>
        account.key === payload.account.key &&
        account.limits.windows.some(
          (window) =>
            window.id === payload.window.id &&
            window.kind === payload.window.kind &&
            Boolean(account.redeem) === Boolean(payload.redeem),
        ),
    ),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the popover handle and unmounts the Base UI popup before paint when its trigger is gone
  useLayoutEffect(() => {
    if (available) return;
    handle.close();
    actions.current?.unmount();
  }, [available, handle, actions]);
  return (
    <PopoverPopup side="top" sideOffset={6}>
      <SegmentPopover
        {...payload}
        now={now}
        onRedeem={(choice) => {
          handle.close();
          payload.redeem?.confirm(choice);
        }}
      />
    </PopoverPopup>
  );
}

function CompactPaceCurve({
  entries,
  color,
  now,
}: {
  readonly entries: ReadonlyArray<{
    readonly label: string;
    readonly model: PaceCurveModel;
  }>;
  readonly color: string;
  readonly now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const gradientId = useId();
  const primary = entries[0];
  if (!primary) return null;

  const width = 200;
  const height = 40;
  const padY = 4;
  const plotH = height - padY * 2;
  const toX = (x: number) => Math.max(0, Math.min(1, x)) * width;
  const toY = (y: number) => padY + ((100 - Math.max(0, Math.min(100, y))) / 100) * plotH;
  const polyline = (points: ReadonlyArray<{ readonly x: number; readonly y: number }>) =>
    points.map((pt) => `${toX(pt.x).toFixed(1)},${toY(pt.y).toFixed(1)}`).join(" ");

  const primaryPoints = primary.model.actualPoints;
  const lastPrimary = primaryPoints[primaryPoints.length - 1]!;
  const areaPath =
    primaryPoints.length >= 2
      ? `M ${toX(primaryPoints[0]!.x).toFixed(1)},${toY(0).toFixed(1)} ` +
        primaryPoints.map((pt) => `L ${toX(pt.x).toFixed(1)},${toY(pt.y).toFixed(1)}`).join(" ") +
        ` L ${toX(lastPrimary.x).toFixed(1)},${toY(0).toFixed(1)} Z`
      : "";

  const primaryDepletesAt = primary.model.depletesAtMs;
  const primaryDepletesIn =
    primaryDepletesAt !== null && primaryDepletesAt > now ? primaryDepletesAt - now : null;
  const statusText =
    primaryDepletesIn !== null
      ? gt("Runs out in {duration}", { duration: formatDuration(primaryDepletesIn, m) })
      : primary.model.resetsAtMs > now
        ? gt("Lasts to reset")
        : gt("Resetting");

  return (
    <div className="flex flex-col gap-1 border-t border-border/50 pt-2.5">
      <div className="flex items-center justify-between gap-2 text-2xs">
        <span className="truncate font-medium text-muted-foreground">
          {entries.length > 1 ? gt("{label} pace", { label: primary.label }) : gt("Pace curve")}
        </span>
        <span
          className={cn(
            "shrink-0 tabular-nums",
            primaryDepletesIn !== null ? "text-warning-foreground" : "text-muted-foreground",
          )}
        >
          {statusText}
        </span>
      </div>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
        className="h-10 w-full overflow-visible"
        aria-hidden
      >
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity={0.22} />
            <stop offset="100%" stopColor={color} stopOpacity={0.0} />
          </linearGradient>
        </defs>
        <line
          x1={0}
          y1={toY(100)}
          x2={width}
          y2={toY(0)}
          stroke="currentColor"
          strokeOpacity={0.22}
          strokeWidth={1}
          strokeDasharray="3 3"
          vectorEffect="non-scaling-stroke"
        />
        {entries[1] ? (
          <polyline
            fill="none"
            stroke="currentColor"
            strokeOpacity={0.35}
            strokeWidth={1.25}
            vectorEffect="non-scaling-stroke"
            points={polyline(entries[1].model.actualPoints)}
          />
        ) : null}
        <path d={areaPath} fill={`url(#${gradientId})`} />
        <polyline
          fill="none"
          stroke={color}
          strokeWidth={1.75}
          strokeLinecap="round"
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
          points={polyline(primaryPoints)}
        />
        <line
          x1={toX(lastPrimary.x)}
          y1={toY(lastPrimary.y)}
          x2={toX(primary.model.projectedEnd.x)}
          y2={toY(primary.model.projectedEnd.y)}
          stroke={color}
          strokeOpacity={0.55}
          strokeWidth={1.25}
          strokeDasharray="3 3"
          vectorEffect="non-scaling-stroke"
        />
        <circle cx={toX(lastPrimary.x)} cy={toY(lastPrimary.y)} r={2.25} fill={color} />
      </svg>
    </div>
  );
}

function MetricProgressBar({
  remaining,
  timeLeft,
  refillPercent,
  fillColor,
  standard,
}: {
  readonly remaining: number;
  readonly timeLeft: number | null;
  readonly refillPercent: number;
  readonly fillColor?: string | undefined;
  readonly standard: boolean;
}) {
  const [trackRef, paceMark] = usePaceMark(timeLeft);
  const barColorValue = fillColor ?? "var(--foreground)";

  return (
    <div
      ref={trackRef}
      className={cn("relative w-full bg-muted", standard ? "h-5 rounded-md" : "h-2 rounded-full")}
      style={paceMark?.gappedTrack}
    >
      <div
        aria-hidden
        className={cn("absolute inset-0 overflow-hidden", standard ? "rounded-md" : "rounded-full")}
      >
        <div className="absolute inset-0" style={paceMark?.gap}>
          <div
            aria-hidden
            className={cn(
              "absolute inset-y-0 left-0",
              standard ? "rounded-md opacity-35" : "rounded-full opacity-80",
            )}
            style={{ width: `${remaining}%`, backgroundColor: barColorValue }}
          />
          {remaining < 100 && refillPercent > 0 ? (
            <div
              aria-hidden
              className="absolute inset-y-0 right-0 opacity-25"
              style={{
                width: `${Math.min(100 - remaining, refillPercent)}%`,
                // A bare 45° gradient repeats every 5√2px, so some stripes rasterize thinner; a whole-pixel tile doesn't.
                backgroundImage: `repeating-linear-gradient(135deg, transparent 0 1px, ${barColorValue} 1px 2px, transparent 2px 50%)`,
                backgroundSize: "7px 7px",
              }}
            />
          ) : null}
        </div>
      </div>
      {paceMark ? (
        <span
          aria-hidden="true"
          className={cn(
            "absolute w-0.5 -translate-x-1/2 rounded-full bg-foreground",
            standard ? "inset-y-0.5" : "-inset-y-0.5",
          )}
          style={paceMark.tick}
        />
      ) : null}
    </div>
  );
}

function NativeWindowMetricRow({
  account,
  displayLabel,
  window,
  label,
  description,
  color,
  now,
  standard,
}: {
  readonly account: LimitAccount;
  readonly displayLabel: string;
  readonly window: ServerProviderUsageWindow;
  readonly label: string;
  readonly description?: string | undefined;
  readonly color: string;
  readonly now: number;
  readonly standard: boolean;
}) {
  const popover = use(SegmentPopoverContext);
  const m = useMessages();
  const redeem = account.redeem ? (
    <RedeemableWindowMetricRow
      account={account}
      redeemAt={account.redeem}
      displayLabel={displayLabel}
      window={window}
      label={label}
      description={description}
      color={color}
      now={now}
      standard={standard}
    />
  ) : null;
  if (redeem) return redeem;

  return (
    <WindowMetricRowBody
      window={window}
      label={label}
      description={description}
      color={color}
      now={now}
      standard={standard}
      popover={popover}
      payload={{ account, displayLabel, window, redeem: null }}
      m={m}
    />
  );
}

function RedeemableWindowMetricRow({
  account,
  redeemAt,
  displayLabel,
  window,
  label,
  description,
  color,
  now,
  standard,
}: {
  readonly account: LimitAccount;
  readonly redeemAt: NonNullable<LimitAccount["redeem"]>;
  readonly displayLabel: string;
  readonly window: ServerProviderUsageWindow;
  readonly label: string;
  readonly description?: string | undefined;
  readonly color: string;
  readonly now: number;
  readonly standard: boolean;
}) {
  const popover = use(SegmentPopoverContext);
  const m = useMessages();
  const gt = useGT();
  const redeem = useResetCredit(redeemAt.environmentId);
  return (
    <>
      <WindowMetricRowBody
        window={window}
        label={label}
        description={description}
        color={color}
        now={now}
        standard={standard}
        popover={popover}
        payload={{ account, displayLabel, window, redeem }}
        m={m}
      />
      <ResetCreditDialog
        open={redeem.confirming}
        onOpenChange={redeem.setConfirming}
        choice={redeem.choice}
        onConfirm={() => void redeem.redeem()}
        disabled={!redeem.canManageProviders}
      />
      {redeem.busy || redeem.status ? (
        <span role="status" className="text-2xs text-muted-foreground">
          {redeem.busy ? gt("Using reset credit…") : redeem.status}
        </span>
      ) : null}
    </>
  );
}

function WindowMetricRowBody({
  window,
  label,
  description,
  color,
  now,
  standard,
  popover,
  payload,
  m,
}: {
  readonly window: ServerProviderUsageWindow;
  readonly label: string;
  readonly description?: string | undefined;
  readonly color?: string | undefined;
  readonly now: number;
  readonly standard: boolean;
  readonly popover?: ReturnType<typeof PopoverCreateHandle<SegmentPayload>> | null | undefined;
  readonly payload?: SegmentPayload | undefined;
  readonly m: ReturnType<typeof useMessages>;
}) {
  const gt = useGT();
  const remaining = remainingPercent(window);
  const timeLeft = paceRemainingPercent(window, now);
  const pace = paceOf(window, now);
  const resetCompact = formatResetsIn(window, now, m, "in");

  const bar = (
    <MetricProgressBar
      remaining={remaining}
      timeLeft={timeLeft}
      refillPercent={window.resetsAt ? window.usedPercent : 0}
      fillColor={color}
      standard={standard}
    />
  );

  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-2">
        <div className="flex min-w-0 items-baseline gap-1.5">
          <span className="truncate text-xs font-medium text-foreground/90">{label}</span>
          {pace === "ahead" ? (
            <span className="shrink-0 text-2xs text-muted-foreground">{gt("Ahead of pace")}</span>
          ) : standard && pace ? (
            <PaceIcon pace={pace} />
          ) : null}
        </div>
        <div className="flex shrink-0 items-baseline gap-2 tabular-nums">
          {resetCompact ? (
            <span className="text-2xs text-muted-foreground">↻ {resetCompact}</span>
          ) : null}
          <span className="text-xs font-semibold text-foreground">{remaining}%</span>
        </div>
      </div>
      {popover && payload ? (
        <PopoverTrigger
          handle={popover}
          payload={payload}
          openOnHover
          render={
            <button
              type="button"
              aria-label={gt("{account}, {window}, {remaining}% left", {
                account: payload.displayLabel,
                window: label,
                remaining,
              })}
              className="block w-full cursor-pointer rounded-md text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            />
          }
        >
          {bar}
        </PopoverTrigger>
      ) : (
        bar
      )}
      {description ? <p className="text-2xs text-muted-foreground">{description}</p> : null}
    </div>
  );
}

function CardHeader({
  driver,
  label,
  providerHint,
  accountCount,
  rightSubtitle,
  sourceBadge,
  canMoveUp,
  canMoveDown,
  onMoveUp,
  onMoveDown,
  onOpenDetail,
  customized,
}: {
  readonly driver?: ProviderDriverKind | undefined;
  readonly label: string;
  readonly providerHint?: string | undefined;
  readonly accountCount?: number | undefined;
  readonly rightSubtitle?: string | undefined;
  readonly sourceBadge?: string | undefined;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
  readonly onMoveUp?: (() => void) | undefined;
  readonly onMoveDown?: (() => void) | undefined;
  readonly onOpenDetail: () => void;
  readonly customized: boolean;
}) {
  const gt = useGT();
  return (
    <div className="flex items-center justify-between gap-2">
      <button
        type="button"
        onClick={onOpenDetail}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md text-start transition-opacity hover:opacity-80 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <UsageBrandIcon driver={driver} label={label} providerHint={providerHint} size="sm" />
        <span className="truncate text-sm font-medium text-foreground">{label}</span>
        {accountCount !== undefined && accountCount > 1 ? (
          <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-3xs font-normal text-muted-foreground tabular-nums">
            {gt("{count} accounts", { count: accountCount })}
          </span>
        ) : null}
        {sourceBadge ? (
          <span className="shrink-0 rounded-full bg-muted/70 px-1.5 py-0.5 text-3xs font-normal text-muted-foreground">
            {sourceBadge}
          </span>
        ) : null}
      </button>
      <div className="flex shrink-0 items-center gap-0.5">
        {rightSubtitle ? (
          <span className="mr-1 max-w-32 truncate text-2xs text-muted-foreground">
            {rightSubtitle}
          </span>
        ) : null}
        {onMoveUp || onMoveDown ? (
          <>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost-muted"
              disabled={!canMoveUp}
              onClick={onMoveUp}
              aria-label={gt("Move {label} up", { label })}
            >
              <ArrowUpIcon className="size-3.5" aria-hidden="true" />
            </Button>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost-muted"
              disabled={!canMoveDown}
              onClick={onMoveDown}
              aria-label={gt("Move {label} down", { label })}
            >
              <ArrowDownIcon className="size-3.5" aria-hidden="true" />
            </Button>
          </>
        ) : null}
        <Button
          type="button"
          size="icon-xs"
          variant="ghost-muted"
          onClick={onOpenDetail}
          aria-label={gt("Manage {label}", { label })}
          className="relative"
        >
          <MoreHorizontalIcon className="size-3.5" aria-hidden="true" />
          {customized ? (
            <span
              aria-hidden
              className="absolute top-0.5 right-0.5 size-1.5 rounded-full bg-primary"
            />
          ) : null}
        </Button>
      </div>
    </div>
  );
}

function defaultNativeAccountLabel(account: LimitAccount, fallbackLabel: string): string {
  if (account.displayName?.trim()) return sanitizeUsageAccountLabel(account.displayName);
  if (account.email?.trim()) return account.email.trim();
  return fallbackLabel;
}

function UnifiedNativePoolCard({
  pool,
  cardPref,
  legacyHiddenWindowKeys,
  now,
  viewMode,
  canMoveUp,
  canMoveDown,
  onMoveUp,
  onMoveDown,
  onOpenDetail,
  history,
}: {
  readonly pool: LimitPool;
  readonly cardPref: UsageLimitsCardDisplayPreference | undefined;
  readonly legacyHiddenWindowKeys: ReadonlySet<string>;
  readonly now: number;
  readonly viewMode: UsageLimitsViewMode;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
  readonly onMoveUp?: (() => void) | undefined;
  readonly onMoveDown?: (() => void) | undefined;
  readonly onOpenDetail: () => void;
  readonly history: LimitHistoryStore;
}) {
  const gt = useGT();
  const m = useMessages();
  const label = providerClients.get(pool.driver)?.label ?? String(pool.driver);
  const color = barColor(pool.driver);

  const accountInputs = pool.accounts.map((account) => ({
    key: nativeUsageAccountPreferenceKey(account),
    legacyKeys: nativeUsageAccountLegacyKeys(account),
    defaultLabel: defaultNativeAccountLabel(account, label),
    account,
  }));
  const { visible: visibleAccounts } = resolveUsageCardAccounts(accountInputs, cardPref);
  const singleVisible = visibleAccounts.length === 1 ? visibleAccounts[0] : undefined;
  const showAccountSubHeaders = visibleAccounts.length > 1;

  // Compact pace curves still use pooled history for the card's primary timed windows.
  const allPoolWindows = displayLimitWindows(pool);
  const visiblePoolWindows = allPoolWindows.filter(
    (window) =>
      !legacyHiddenWindowKeys.has(limitWindowVisibilityKey(String(pool.driver), window.id)),
  );
  const timedCurveEntries =
    viewMode === "compact"
      ? [
          ...visiblePoolWindows.filter((window) => window.kind === "weekly"),
          ...visiblePoolWindows.filter((window) => window.kind !== "weekly"),
        ]
          .map((window) => {
            const key = limitWindowVisibilityKey(String(pool.driver), window.id);
            const model = buildPaceCurveModel(window, history[key], now);
            if (!model) return null;
            const details =
              pool.driver === "cursor" ? cursorUsageWindowDetails(window.id, pool, m) : undefined;
            return { label: details?.label ?? window.label, model };
          })
          .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
          .slice(0, 2)
      : [];

  const singleSubtitle =
    singleVisible &&
    (singleVisible.alias ||
      (singleVisible.account.account.displayName &&
        singleVisible.displayLabel.toLowerCase() !== label.toLowerCase()))
      ? singleVisible.displayLabel
      : undefined;

  return (
    <section
      className={cn(
        "flex min-w-0 flex-col justify-between gap-3 rounded-xl border border-border/60 bg-card/40",
        viewMode === "compact" ? "p-3.5" : "p-4",
      )}
    >
      <div className="flex flex-col gap-3">
        <CardHeader
          driver={pool.driver}
          label={label}
          accountCount={visibleAccounts.length}
          rightSubtitle={singleSubtitle}
          canMoveUp={canMoveUp}
          canMoveDown={canMoveDown}
          onMoveUp={onMoveUp}
          onMoveDown={onMoveDown}
          onOpenDetail={onOpenDetail}
          customized={Boolean(cardPref)}
        />

        {visibleAccounts.length === 0 ? (
          <div className="flex items-center justify-between gap-2 rounded-lg border border-dashed border-border/60 px-3 py-2 text-xs text-muted-foreground">
            <span>
              <T>All accounts hidden.</T>
            </span>
            <Button type="button" size="xs" variant="ghost" onClick={onOpenDetail}>
              <T>Manage</T>
            </Button>
          </div>
        ) : (
          <div className="flex flex-col gap-2.5">
            {visibleAccounts.map((entry, accountIndex) => {
              const { account } = entry.account;
              const accountPref = entry.pref;
              const sortedWindows = sortAccountUsageWindows(account.limits.windows, pool.driver);
              const windows = resolveVisibleAccountWindows(
                sortedWindows,
                accountPref,
                legacyHiddenWindowKeys,
                String(pool.driver),
              );
              const accent = normalizeProviderAccentColor(account.accentColor) ?? color;
              const credits = account.limits.resetCredits?.availableCount ?? 0;

              return (
                <Fragment key={entry.key}>
                  {accountIndex > 0 ? <div className="h-px bg-border/40" /> : null}
                  <div className="flex flex-col gap-2">
                    {showAccountSubHeaders || credits > 0 ? (
                      <div className="flex items-center justify-between gap-2">
                        {showAccountSubHeaders ? (
                          <div className="flex min-w-0 items-center gap-1.5">
                            <AccountBadgeAvatar
                              label={entry.displayLabel}
                              hueSeed={account.email ?? account.key}
                            />
                            <span className="truncate text-xs font-medium text-foreground">
                              {entry.displayLabel}
                            </span>
                            {account.plan ? (
                              <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-3xs text-muted-foreground">
                                {account.plan}
                              </span>
                            ) : null}
                          </div>
                        ) : (
                          <div className="flex min-w-0 items-center gap-1.5">
                            {account.plan ? (
                              <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-3xs text-muted-foreground">
                                {account.plan}
                              </span>
                            ) : null}
                          </div>
                        )}
                        {credits > 0 ? (
                          <span
                            className="inline-flex shrink-0 items-center gap-1 text-2xs text-muted-foreground tabular-nums"
                            aria-label={gt("{count} reset credits", { count: credits })}
                          >
                            <TicketIcon className="size-3" aria-hidden="true" />
                            {credits}
                          </span>
                        ) : null}
                      </div>
                    ) : null}
                    {windows.length === 0 ? (
                      <div className="flex items-center justify-between gap-2 rounded-lg border border-dashed border-border/60 px-2.5 py-1.5 text-2xs text-muted-foreground">
                        <span>
                          <T>All quota windows hidden.</T>
                        </span>
                        <Button type="button" size="xs" variant="ghost" onClick={onOpenDetail}>
                          <T>Manage</T>
                        </Button>
                      </div>
                    ) : (
                      windows.map((window) => {
                        const details =
                          pool.driver === "cursor"
                            ? cursorUsageWindowDetails(window.id, pool, m)
                            : undefined;
                        return (
                          <NativeWindowMetricRow
                            key={`${window.kind}:${window.id}`}
                            account={account}
                            displayLabel={entry.displayLabel}
                            window={window}
                            label={details?.label ?? window.label}
                            description={details?.description}
                            color={accent}
                            now={now}
                            standard={viewMode === "standard"}
                          />
                        );
                      })
                    )}
                  </div>
                </Fragment>
              );
            })}
          </div>
        )}
      </div>
      {timedCurveEntries.length > 0 ? (
        <CompactPaceCurve entries={timedCurveEntries} color={color} now={now} />
      ) : null}
    </section>
  );
}

function UnifiedMagpieGroupCard({
  group,
  cardPref,
  now,
  viewMode,
  canMoveUp,
  canMoveDown,
  onMoveUp,
  onMoveDown,
  onOpenDetail,
}: {
  readonly group: MergedExtraQuotaGroup;
  readonly cardPref: UsageLimitsCardDisplayPreference | undefined;
  readonly now: number;
  readonly viewMode: UsageLimitsViewMode;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
  readonly onMoveUp?: (() => void) | undefined;
  readonly onMoveDown?: (() => void) | undefined;
  readonly onOpenDetail: () => void;
}) {
  const m = useMessages();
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
    <section
      className={cn(
        "flex min-w-0 flex-col gap-3 rounded-xl border border-border/60 bg-card/40",
        viewMode === "compact" ? "p-3.5" : "p-4",
      )}
    >
      <CardHeader
        label={group.label}
        accountCount={visibleAccounts.length}
        rightSubtitle={singleSubtitle}
        canMoveUp={canMoveUp}
        canMoveDown={canMoveDown}
        onMoveUp={onMoveUp}
        onMoveDown={onMoveDown}
        onOpenDetail={onOpenDetail}
        customized={Boolean(cardPref)}
      />

      {visibleAccounts.length === 0 ? (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-dashed border-border/60 px-3 py-2 text-xs text-muted-foreground">
          <span>
            <T>All accounts hidden.</T>
          </span>
          <Button type="button" size="xs" variant="ghost" onClick={onOpenDetail}>
            <T>Manage</T>
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-2.5">
          {visibleAccounts.map((entry, accountIndex) => {
            const { account } = entry.account;
            const accountPref = cardPref?.accounts?.[entry.key];
            const sortedWindows = sortAccountUsageWindows(account.windows);
            const windows = resolveVisibleAccountWindows(sortedWindows, accountPref);

            return (
              <Fragment key={entry.key}>
                {accountIndex > 0 ? <div className="h-px bg-border/40" /> : null}
                <div className="flex flex-col gap-2">
                  {showAccountSubHeaders ? (
                    <div className="flex min-w-0 items-center gap-1.5">
                      <AccountBadgeAvatar label={entry.displayLabel} hueSeed={account.key} />
                      <span className="truncate text-xs font-medium text-foreground">
                        {entry.displayLabel}
                      </span>
                    </div>
                  ) : null}
                  {windows.length === 0 ? (
                    <div className="flex items-center justify-between gap-2 rounded-lg border border-dashed border-border/60 px-2.5 py-1.5 text-2xs text-muted-foreground">
                      <span>
                        <T>All quota windows hidden.</T>
                      </span>
                      <Button type="button" size="xs" variant="ghost" onClick={onOpenDetail}>
                        <T>Manage</T>
                      </Button>
                    </div>
                  ) : (
                    windows.map((window) => (
                      <WindowMetricRowBody
                        key={`${window.kind}:${window.id}`}
                        window={window}
                        label={window.label}
                        now={now}
                        standard={viewMode === "standard"}
                        m={m}
                      />
                    ))
                  )}
                </div>
              </Fragment>
            );
          })}
        </div>
      )}
    </section>
  );
}

function UnifiedBalanceCard({
  balance,
  cardPref,
  viewMode,
  canMoveUp,
  canMoveDown,
  onMoveUp,
  onMoveDown,
  onOpenDetail,
}: {
  readonly balance: MergedUsageLimitBalance;
  readonly cardPref: UsageLimitsCardDisplayPreference | undefined;
  readonly viewMode: UsageLimitsViewMode;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
  readonly onMoveUp?: (() => void) | undefined;
  readonly onMoveDown?: (() => void) | undefined;
  readonly onOpenDetail: () => void;
}) {
  const { entry } = balance;
  const splitSegments = parseBalanceSplitSegments(entry.split);

  return (
    <section
      className={cn(
        "flex min-w-0 flex-col gap-2.5 rounded-xl border border-border/60 bg-card/40",
        viewMode === "compact" ? "p-3.5" : "p-4",
      )}
    >
      <CardHeader
        label={entry.label}
        providerHint={entry.provider}
        canMoveUp={canMoveUp}
        canMoveDown={canMoveDown}
        onMoveUp={onMoveUp}
        onMoveDown={onMoveDown}
        onOpenDetail={onOpenDetail}
        customized={Boolean(cardPref)}
      />
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-xl font-semibold tracking-tight text-foreground tabular-nums">
          {entry.balance}
        </span>
      </div>
      {splitSegments.length >= 2 ? (
        <div className={cn("flex w-full gap-1", viewMode === "standard" ? "h-5" : "h-2")}>
          {splitSegments.map((segment, index) => {
            const isSecondary =
              segment.isGranted || (index > 0 && !splitSegments.some((item) => item.isGranted));
            return (
              <div
                key={`${segment.label}:${segment.text}`}
                className={cn(
                  "h-full",
                  viewMode === "standard" ? "rounded-md" : "rounded-full",
                  viewMode === "standard"
                    ? isSecondary
                      ? "bg-foreground/15"
                      : "bg-foreground/35"
                    : isSecondary
                      ? "bg-foreground/25"
                      : "bg-foreground/75",
                )}
                style={{ flex: Math.max(segment.ratio, 0.03) }}
              />
            );
          })}
        </div>
      ) : null}
      {entry.split && entry.split.length > 0 ? (
        <div className="flex flex-col gap-1 border-t border-border/40 pt-2">
          {(splitSegments.length >= 2 ? splitSegments : entry.split).map((part) => (
            <div
              key={`${part.label}:${part.text}`}
              className="flex items-center justify-between gap-2 text-xs text-muted-foreground"
            >
              <span className="truncate">{part.label}</span>
              <span className="shrink-0 font-medium text-foreground/85 tabular-nums">
                {part.text}
              </span>
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}

type UnifiedCardEntry =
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

export function UsageLimitsPooled({
  presentations,
  providerOrder,
  onProviderOrderChange,
  viewMode = "standard",
  hiddenWindowKeys,
  onHiddenWindowKeysChange,
  externalHistory,
  now,
}: {
  readonly presentations: Parameters<typeof collectLimitAccounts>[0];
  readonly providerOrder?: readonly string[] | undefined;
  readonly onProviderOrderChange?: ((next: readonly string[]) => void) | undefined;
  readonly viewMode?: UsageLimitsViewMode | undefined;
  readonly hiddenWindowKeys?: readonly string[] | undefined;
  readonly onHiddenWindowKeysChange?: ((next: readonly string[]) => void) | undefined;
  readonly externalHistory?: ReadonlyArray<UsageLimitHistorySeries> | undefined;
  readonly now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const [segmentPopover] = useState(() => PopoverCreateHandle<SegmentPayload>());
  const segmentPopoverActions = useRef<PopoverPrimitive.Root.Actions | null>(null);
  const [initialHistory] = useState<LimitHistoryStore>(() => readLimitHistory());
  const [detailCardKey, setDetailCardKey] = useState<string | null>(null);
  const [hiddenCardsExpanded, setHiddenCardsExpanded] = useState(false);

  const { displayPreferences, patchDisplayPreferences } =
    useSyncedUsageLimitsDisplay(presentations);

  const pools = collectLimitPools(collectLimitAccounts(presentations), now);
  const localHistory =
    pools.length > 0 ? appendLimitHistory(initialHistory, pools, now) : initialHistory;
  const history =
    externalHistory && externalHistory.length > 0
      ? mergeExternalLimitHistory(localHistory, externalHistory)
      : localHistory;
  const legacyHiddenSet = new Set(hiddenWindowKeys ?? []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- persists sampled usage limits to localStorage for compact pace curves
  useEffect(() => {
    if (pools.length === 0) return;
    recordUsageLimitHistory(pools, now);
  }, [pools, now]);

  const httpQuotaSources = collectHttpQuotaSources(presentations).filter(
    (source) => source.kind === "http",
  );
  const magpieQuotaGroups = collectMergedMagpieQuotaGroups(presentations);
  const mergedBalances = collectMergedUsageLimitBalances(presentations);
  const notices = collectLimitNotices(presentations, m);
  const externalLinks = collectExternalUsageLinks(presentations, m);

  const effectiveCardOrder = displayPreferences.cardOrder ?? providerOrder;

  const allCards: readonly UnifiedCardEntry[] = orderUsageLimitCards(
    [
      ...pools.map((pool): UnifiedCardEntry => ({
        kind: "native",
        cardKey: nativeUsageLimitCardKey(String(pool.driver)),
        title: providerClients.get(pool.driver)?.label ?? String(pool.driver),
        pool,
      })),
      ...magpieQuotaGroups.map((group): UnifiedCardEntry => ({
        kind: "magpie",
        cardKey: magpieUsageLimitCardKey(group.key),
        title: group.label,
        group,
      })),
      ...mergedBalances.map((balance): UnifiedCardEntry => ({
        kind: "balance",
        cardKey: balanceUsageLimitCardKey(balance.key),
        title: balance.entry.label,
        balance,
      })),
    ],
    effectiveCardOrder,
  );

  const visibleCards = allCards.filter(
    (card) => displayPreferences.cards?.[card.cardKey]?.hidden !== true,
  );
  const hiddenCards = allCards.filter(
    (card) => displayPreferences.cards?.[card.cardKey]?.hidden === true,
  );

  const handleMoveCard = (index: number, delta: -1 | 1) => {
    const nextOrder = moveUsageLimitCard(visibleCards, effectiveCardOrder, index, delta);
    if (!nextOrder) return;
    patchDisplayPreferences({ cardOrder: nextOrder });
    onProviderOrderChange?.(nextOrder);
  };

  const handleUpdateCardPref = (cardKey: string, next: UsageLimitsCardDisplayPreference | null) => {
    // Clear legacy local window hides for this driver once managed via unified preferences.
    if (
      onHiddenWindowKeysChange &&
      hiddenWindowKeys?.some((entry) => entry.startsWith(`${cardKey}:`))
    ) {
      onHiddenWindowKeysChange(clearHiddenLimitWindowsForDriver(hiddenWindowKeys, cardKey));
    }
    patchDisplayPreferences({ cards: { [cardKey]: next } });
  };

  const handleResetCardPref = (cardKey: string) => {
    if (
      onHiddenWindowKeysChange &&
      hiddenWindowKeys?.some((entry) => entry.startsWith(`${cardKey}:`))
    ) {
      onHiddenWindowKeysChange(clearHiddenLimitWindowsForDriver(hiddenWindowKeys, cardKey));
    }
    patchDisplayPreferences({ cards: { [cardKey]: null } });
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

  const activeDetailEntry = detailCardKey
    ? (allCards.find((card) => card.cardKey === detailCardKey) ?? null)
    : null;

  const detailTarget: UsageLimitCardDetailTarget | null = activeDetailEntry
    ? activeDetailEntry.kind === "native"
      ? {
          cardKey: activeDetailEntry.cardKey,
          title: activeDetailEntry.title,
          driver: activeDetailEntry.pool.driver,
          accounts: activeDetailEntry.pool.accounts.map((account): DetailAccountItem => ({
            key: nativeUsageAccountPreferenceKey(account),
            legacyKeys: nativeUsageAccountLegacyKeys(account),
            defaultLabel: defaultNativeAccountLabel(account, activeDetailEntry.title),
            plan: account.plan,
            email: account.email,
            accentHueSeed: account.email ?? account.key,
            windows: account.limits.windows.map((window) => {
              const details =
                activeDetailEntry.pool.driver === "cursor"
                  ? cursorUsageWindowDetails(window.id, activeDetailEntry.pool, m)
                  : undefined;
              return {
                id: window.id,
                kind: window.kind,
                label: details?.label ?? window.label,
                usedPercent: window.usedPercent,
                resetsAt: window.resetsAt,
                windowDurationMins: window.windowDurationMins,
              };
            }),
            nativeAccount: account,
          })),
        }
      : activeDetailEntry.kind === "magpie"
        ? {
            cardKey: activeDetailEntry.cardKey,
            title: activeDetailEntry.title,
            accounts: activeDetailEntry.group.accounts.map((account): DetailAccountItem => ({
              key: account.key,
              defaultLabel: sanitizeUsageAccountLabel(account.accountLabel ?? account.label),
              rawLabel: account.accountLabel ?? account.label,
              accentHueSeed: account.key,
              windows: account.windows.map((window) => ({
                id: window.id,
                kind: window.kind,
                label: window.label,
                usedPercent: window.usedPercent,
                resetsAt: window.resetsAt,
              })),
            })),
            environments: Array.from(
              new Set(activeDetailEntry.group.accounts.flatMap((account) => account.environments)),
            ),
          }
        : {
            cardKey: activeDetailEntry.cardKey,
            title: activeDetailEntry.title,
            providerHint: activeDetailEntry.balance.entry.provider,
            accounts: [],
            isBalanceCard: true,
            balanceText: activeDetailEntry.balance.entry.balance,
            environments: activeDetailEntry.balance.environments,
          }
    : null;

  return (
    <div className={cn("flex flex-col", viewMode === "compact" ? "gap-5" : "gap-6")}>
      {allCards.length === 0 &&
      notices.length === 0 &&
      externalLinks.length === 0 &&
      httpQuotaSources.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          <T>No provider on the selected environments reports subscription limits.</T>
        </p>
      ) : null}

      <SegmentPopoverContext value={segmentPopover}>
        {visibleCards.length > 0 ? (
          <div
            className={cn(
              viewMode === "compact"
                ? "grid grid-cols-1 gap-3 lg:grid-cols-2"
                : "flex flex-col gap-4",
            )}
          >
            {visibleCards.map((card, index) => {
              const canMoveUp = index > 0;
              const canMoveDown = index < visibleCards.length - 1;
              const onMoveUp =
                visibleCards.length > 1 ? () => handleMoveCard(index, -1) : undefined;
              const onMoveDown =
                visibleCards.length > 1 ? () => handleMoveCard(index, 1) : undefined;
              const cardPref = displayPreferences.cards?.[card.cardKey];

              if (card.kind === "native") {
                return (
                  <UnifiedNativePoolCard
                    key={card.cardKey}
                    pool={card.pool}
                    cardPref={cardPref}
                    legacyHiddenWindowKeys={legacyHiddenSet}
                    now={now}
                    viewMode={viewMode}
                    canMoveUp={canMoveUp}
                    canMoveDown={canMoveDown}
                    onMoveUp={onMoveUp}
                    onMoveDown={onMoveDown}
                    onOpenDetail={() => setDetailCardKey(card.cardKey)}
                    history={history}
                  />
                );
              }
              if (card.kind === "magpie") {
                return (
                  <UnifiedMagpieGroupCard
                    key={card.cardKey}
                    group={card.group}
                    cardPref={cardPref}
                    now={now}
                    viewMode={viewMode}
                    canMoveUp={canMoveUp}
                    canMoveDown={canMoveDown}
                    onMoveUp={onMoveUp}
                    onMoveDown={onMoveDown}
                    onOpenDetail={() => setDetailCardKey(card.cardKey)}
                  />
                );
              }
              return (
                <UnifiedBalanceCard
                  key={card.cardKey}
                  balance={card.balance}
                  cardPref={cardPref}
                  viewMode={viewMode}
                  canMoveUp={canMoveUp}
                  canMoveDown={canMoveDown}
                  onMoveUp={onMoveUp}
                  onMoveDown={onMoveDown}
                  onOpenDetail={() => setDetailCardKey(card.cardKey)}
                />
              );
            })}
          </div>
        ) : null}
      </SegmentPopoverContext>

      <Popover handle={segmentPopover} actionsRef={segmentPopoverActions}>
        {({ payload }) =>
          payload ? (
            <ActiveSegmentPopover
              handle={segmentPopover}
              actions={segmentPopoverActions}
              payload={payload}
              pools={pools}
              now={now}
            />
          ) : null
        }
      </Popover>

      <UsageLimitCardDetailDialog
        target={detailTarget}
        cardPref={detailTarget ? displayPreferences.cards?.[detailTarget.cardKey] : undefined}
        legacyHiddenWindowKeys={legacyHiddenSet}
        now={now}
        onOpenChange={(open) => {
          if (!open) setDetailCardKey(null);
        }}
        onUpdateCardPref={handleUpdateCardPref}
        onResetCardPref={handleResetCardPref}
      />

      {hiddenCards.length > 0 ? (
        hiddenCardsExpanded || visibleCards.length === 0 ? (
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-dashed border-border/60 py-2.5 pr-2.5 pl-3.5 text-xs text-muted-foreground">
            <span>
              <T>Hidden cards:</T>
            </span>
            {hiddenCards.map((card) => (
              <Button
                key={card.cardKey}
                type="button"
                size="xs"
                variant="outline"
                onClick={() => handleRestoreCard(card.cardKey)}
              >
                <EyeIcon className="size-3" aria-hidden="true" />
                {card.title}
              </Button>
            ))}
            {visibleCards.length > 0 ? (
              <Button
                type="button"
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt("Collapse hidden cards")}
                className="ms-auto"
                onClick={() => setHiddenCardsExpanded(false)}
              >
                <XIcon className="size-3.5" aria-hidden="true" />
              </Button>
            ) : null}
          </div>
        ) : (
          <div className="flex justify-center">
            <Button
              type="button"
              size="xs"
              variant="ghost-muted"
              onClick={() => setHiddenCardsExpanded(true)}
            >
              <EyeOffIcon className="size-3" aria-hidden="true" />
              {gt(
                "{count, plural, one {Show {count} hidden card} other {Show {count} hidden cards}}",
                { count: hiddenCards.length },
              )}
              <ChevronDownIcon className="size-3" aria-hidden="true" />
            </Button>
          </div>
        )
      ) : null}

      {httpQuotaSources.map((source) => (
        <section key={source.key} className="space-y-3 rounded-xl border p-4">
          <h2 className="text-sm font-medium">{source.label}</h2>
          {source.quotaAccounts?.map((account) => (
            <div key={account.id} className="space-y-1">
              <h3 className="text-sm font-medium">{sanitizeUsageAccountLabel(account.label)}</h3>
              {sortAccountUsageWindows(account.windows).map((window) => {
                const reset = formatResetsIn(window, now, m);
                return (
                  <div
                    key={window.id}
                    className="flex justify-between gap-3 text-sm text-muted-foreground"
                  >
                    <span>{window.label}</span>
                    <span>
                      {gt("{remaining}% left", { remaining: remainingPercent(window) })}
                      {reset ? ` · ${reset}` : ""}
                    </span>
                  </div>
                );
              })}
            </div>
          ))}
        </section>
      ))}

      {externalLinks.map((link) => (
        <section
          key={link.url}
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4"
        >
          <div className="flex min-w-0 flex-1 items-center gap-3">
            {link.url === CHATGPT_USAGE_URL ? (
              <OpenAI className="size-5 shrink-0" aria-hidden="true" />
            ) : null}
            <div className="min-w-0 space-y-1">
              <h2 className="text-sm font-medium">{link.label}</h2>
              <p className="text-xs break-words text-muted-foreground">
                {link.accounts.join(", ")}
              </p>
              {link.url === CHATGPT_USAGE_URL ? (
                <p className="text-xs text-muted-foreground">
                  <T>View usage in ChatGPT with your connected account.</T>
                </p>
              ) : link.message ? (
                <p className="max-w-xl text-xs text-muted-foreground">{link.message}</p>
              ) : null}
            </div>
          </div>
          <Button
            variant="ghost-muted"
            size="xs"
            onClick={() => void ensureLocalApi().shell.openExternal(link.url)}
          >
            {gt("Manage usage")}
            <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
          </Button>
        </section>
      ))}
      <LimitNotices notices={notices} />
    </div>
  );
}

function LimitNotices({ notices }: { readonly notices: readonly string[] }) {
  const gt = useGT();
  const preferences = useUsagePagePreferences();
  if (notices.length === 0) return null;
  const dismissedSet = new Set(preferences.dismissedLimitNotices ?? []);
  const collapsed = notices.every((notice) => dismissedSet.has(notice));
  const dismiss = () => {
    saveUsagePagePreferences({ ...preferences, dismissedLimitNotices: [...notices] });
  };
  const expand = () => {
    saveUsagePagePreferences({ ...preferences, dismissedLimitNotices: [] });
  };
  if (collapsed) {
    return (
      <div className="flex justify-center">
        <Button type="button" size="xs" variant="ghost-muted" onClick={expand}>
          <AlertTriangleIcon className="size-3" aria-hidden="true" />
          {gt("{count, plural, one {Show {count} notice} other {Show {count} notices}}", {
            count: notices.length,
          })}
          <ChevronDownIcon className="size-3" aria-hidden="true" />
        </Button>
      </div>
    );
  }
  return (
    <Alert variant="warning" controlAlignment="first-line">
      <AlertTriangleIcon />
      {notices.map((notice) => (
        <AlertTitle key={notice} className="break-words">
          {notice}
        </AlertTitle>
      ))}
      <AlertAction>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost-muted"
          aria-label={gt("Dismiss notices")}
          onClick={dismiss}
        >
          <XIcon className="size-3.5" aria-hidden="true" />
        </Button>
      </AlertAction>
    </Alert>
  );
}
