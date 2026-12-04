import { msg } from "gt-react-native";
import {
  canSnooze,
  effectiveSnoozed,
  hasQueuedTurnStart,
  pickSnoozePreset,
  QUEUED_TURN_START_GRACE_MS,
  resolveSnoozePresets,
  snoozeWakeLabel,
  threadWokeAt,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  hasUnseenRunFailure,
  type SnoozePreset,
} from "@t3tools/client-runtime/state/thread-settled";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { resolveThreadProviderStack } from "@t3tools/client-runtime/state/models";
import {
  threadSearchMatchKey,
  threadSearchSubject,
} from "@t3tools/client-runtime/state/thread-search";
import {
  layoutThreadGroups,
  routeRowOnly,
  type ThreadGroupBlock,
} from "@t3tools/client-runtime/state/thread-groups";
import { foldSearchQuery, rankSearchItems, scoreThreadSearch } from "@t3tools/shared/paletteSearch";
import {
  createInboxReturnTracker,
  isThreadWorking,
  promoteDraftThreadsFirst,
  sortInboxThreadsByReturn,
  sortWorkingThreadsBySend,
} from "@t3tools/client-runtime/state/thread-inbox";
import {
  sortActiveThreadsByOrderKey,
  resolveSettledThreadTimestamp,
  resolveThreadActivityTimestamp,
  sortPinnedThreadsByOrderKey,
  sortSettledThreads,
} from "@t3tools/client-runtime/state/thread-sort";
import { isListedThreadLineage, type EnvironmentId, type ProjectId } from "@t3tools/contracts";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import type { MenuAction } from "@react-native-menu/menu";

import type { ThreadListProvider } from "../../state/thread-list-environments";
import type { ThreadMoveAvailability } from "./threadOrder";

import { relativeTime } from "../../lib/time";
import type { PendingNewTask } from "../../state/use-pending-new-tasks";
import { m, type MessageResolver } from "../../i18n/messages";

import {
  applyPendingThreadOrder,
  reconcilePendingThreadOrder,
  type PendingThreadOrder,
} from "./threadOrder";
import {
  resolveThreadListSectionOrder,
  type ThreadListSection,
  type ThreadListSortOrder,
} from "./threadListSort";

export const threadListInboxReturns = createInboxReturnTracker();

export function resolveThreadListV2ProviderDrivers(
  thread: Pick<EnvironmentThreadShell, "providerInstanceHistory" | "modelSelection" | "runtime">,
  providers: ReadonlyArray<ThreadListProvider> | undefined,
): ReadonlyArray<string> {
  if (providers === undefined) return [];
  const stack = resolveThreadProviderStack(thread);
  const drivers = stack.flatMap((instanceId) => {
    const driver = providers.find((provider) => provider.instanceId === instanceId)?.driver;
    return driver === undefined ? [] : [driver];
  });
  const currentDriver = providers.find(
    (provider) => provider.instanceId === stack[stack.length - 1],
  )?.driver;
  return currentDriver === undefined ? [] : drivers;
}

export type ThreadListV2Status =
  | "approval"
  | "input"
  | "request"
  | "working"
  | "waiting"
  | "failed"
  | "limited"
  | "ready";
export type ThreadListV2SwipeAction = "archive" | "settle" | "unsettle" | "snooze" | "unsnooze";

/**
 * Presets for a row's snooze menu, read at the list's minute instead of the
 * clock: the compiler keys a row's memo on its inputs, so a clock read inside
 * it would keep the times from the row's first render.
 */
export function resolveThreadListV2SnoozePresets(
  input: {
    readonly secondary: "snooze" | null;
    readonly now: string;
    readonly presets: ReadonlyArray<SnoozePresetSetting> | undefined;
  },
  resolve: MessageResolver = m,
): ReadonlyArray<SnoozePreset> {
  return input.secondary === "snooze"
    ? resolveSnoozePresets(new Date(input.now), presetOptions(input.presets), resolve)
    : [];
}

export function resolveThreadListV2SnoozePresetsByEnvironment(
  presetsByEnvironment: ReadonlyMap<EnvironmentId, ReadonlyArray<SnoozePresetSetting> | undefined>,
  now: string,
  resolve: MessageResolver,
  // Keep the memo keyed to the catalog even if its resolver retains its identity.
  _locale: string,
): ReadonlyMap<EnvironmentId, ReadonlyArray<SnoozePreset>> {
  const bySettings = new Map<
    ReadonlyArray<SnoozePresetSetting> | undefined,
    ReadonlyArray<SnoozePreset>
  >();
  const date = new Date(now);
  return new Map(
    Array.from(presetsByEnvironment, ([environmentId, settings]) => {
      let presets = bySettings.get(settings);
      if (!presets) {
        presets = resolveSnoozePresets(date, presetOptions(settings), resolve);
        bySettings.set(settings, presets);
      }
      return [environmentId, presets];
    }),
  );
}

function presetOptions(presets: ReadonlyArray<SnoozePresetSetting> | undefined) {
  return presets ? { presets } : {};
}

export function resolveThreadListV2SnoozeMenuSelection(input: {
  readonly event: string;
  readonly displayedPresets: ReadonlyArray<SnoozePreset>;
  readonly now: Date;
  readonly presets: ReadonlyArray<SnoozePresetSetting> | undefined;
}):
  | { readonly _tag: "selected"; readonly preset: SnoozePreset }
  | { readonly _tag: "expired" }
  | { readonly _tag: "not-snooze" } {
  if (!input.event.startsWith("snooze:")) return { _tag: "not-snooze" };
  const preset = pickSnoozePreset({
    shown: input.displayedPresets,
    id: input.event.slice("snooze:".length),
    now: input.now,
    ...presetOptions(input.presets),
    resolve: m,
  });
  return preset ? { _tag: "selected", preset } : { _tag: "expired" };
}

export function resolveThreadListV2SwipeActions(input: {
  readonly variant: "card" | "slim";
  readonly settlementSupported: boolean;
  readonly snoozeSupported: boolean;
  readonly snoozable: boolean;
  readonly snoozed?: boolean;
}): {
  readonly primary: Exclude<ThreadListV2SwipeAction, "snooze">;
  readonly secondary: "snooze" | null;
} {
  if (input.snoozed === true) {
    return { primary: "unsnooze", secondary: null };
  }
  const primary = input.settlementSupported
    ? input.variant === "slim"
      ? "unsettle"
      : "settle"
    : "archive";
  return {
    primary,
    secondary: input.snoozeSupported && input.snoozable ? "snooze" : null,
  };
}

// Nested keeps iOS menus short: UIKit scrolls a taller menu, and that scroll
// cancels press-drag-release selection.
export function layoutThreadListV2RowMenuActions(
  input: {
    readonly nested: boolean;
    readonly direct: readonly MenuAction[];
    readonly reorder: readonly MenuAction[];
    readonly pin: readonly MenuAction[];
    readonly secondary: readonly MenuAction[];
  },
  resolve: MessageResolver = m,
): MenuAction[] {
  if (!input.nested) {
    return [...input.direct, ...input.reorder, ...input.pin, ...input.secondary];
  }
  return [
    ...input.direct,
    ...input.pin,
    {
      id: "more",
      title: resolve(msg({ context: "menu that holds more thread actions" })`More`),
      image: "ellipsis.circle",
      subactions: [
        ...(input.reorder.length > 1
          ? [
              {
                id: "arrange-menu",
                title: resolve(msg({ context: "submenu for reordering threads" })`Arrange`),
                image: "arrow.up.arrow.down",
                subactions: [...input.reorder],
              },
            ]
          : input.reorder),
        ...input.secondary,
      ],
    },
  ];
}

export function resolveThreadListV2SnoozeGateExpiryMs(
  thread: Pick<
    EnvironmentThreadShell,
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "pendingSubagentRequest"
    | "latestRun"
    | "latestUserMessageAt"
    | "runtime"
  >,
  options: { readonly now: string },
): number | null {
  if (thread.hasPendingApprovals) return null;
  if (thread.pendingSubagentRequest != null) return null;
  if (!hasQueuedTurnStart(thread, options)) return null;
  const messageAtMs = Date.parse(thread.latestUserMessageAt ?? "");
  if (Number.isNaN(messageAtMs)) return null;
  return messageAtMs + QUEUED_TURN_START_GRACE_MS;
}

/** The earliest `snoozedUntil` strictly after `nowMs`, in epoch ms. */
export function nextSnoozeWakeAfter(
  threads: ReadonlyArray<{ readonly snoozedUntil?: string | null }>,
  nowMs: number,
): number | null {
  let next: number | null = null;
  for (const thread of threads) {
    if (thread.snoozedUntil == null) continue;
    const wakeAtMs = Date.parse(thread.snoozedUntil);
    if (wakeAtMs > nowMs && (next === null || wakeAtMs < next)) next = wakeAtMs;
  }
  return next;
}

// Outside search, the clock only changes list membership/order at snooze deadlines.
export function threadListV2LayoutTime(input: {
  readonly threads: ReadonlyArray<{ readonly snoozedUntil?: string | null }>;
  readonly now: string;
  readonly searchQuery: string;
}) {
  if (input.searchQuery !== "") return input.now;
  const nowMs = Date.parse(input.now);
  if (!Number.isFinite(nowMs)) return input.now;
  let previousWakeAt: number | undefined;
  let nextWakeAt: number | undefined;
  for (const thread of input.threads) {
    if (thread.snoozedUntil == null) continue;
    const wakeAt = Date.parse(thread.snoozedUntil);
    if (!Number.isFinite(wakeAt)) continue;
    if (wakeAt <= nowMs) previousWakeAt = Math.max(previousWakeAt ?? wakeAt, wakeAt);
    else nextWakeAt = Math.min(nextWakeAt ?? wakeAt, wakeAt);
  }
  return new Date(previousWakeAt ?? (nextWakeAt === undefined ? 0 : nextWakeAt - 1)).toISOString();
}

export const THREAD_LIST_V2_SETTLED_INITIAL_COUNT = 10;
export const THREAD_LIST_V2_SETTLED_PAGE_COUNT = 25;

export function threadHasUnseenCompletion(
  thread: Pick<EnvironmentThreadShell, "latestRun" | "lastVisitedAt">,
): boolean {
  const completedAt = thread.latestRun?.completedAt;
  if (!completedAt) return false;
  const status = thread.latestRun?.status;
  if (status === "interrupted" || status === "cancelled") return false;
  const completedAtMs = Date.parse(completedAt);
  if (Number.isNaN(completedAtMs)) return false;
  if (!thread.lastVisitedAt) return false;
  const lastVisitedAtMs = Date.parse(thread.lastVisitedAt);
  if (Number.isNaN(lastVisitedAtMs)) return true;
  return completedAtMs > lastVisitedAtMs;
}

export function resolveThreadListV2WokeAt(
  thread: EnvironmentThreadShell,
  options: { readonly now: string },
): string | null {
  // Older servers cannot persist an acknowledgement.
  if (thread.lastVisitedAt === undefined || thread.settledOverride === "settled") return null;
  const wokeAt = threadWokeAt(thread, options);
  const wokeAtMs = Date.parse(wokeAt ?? "");
  const lastVisitedAtMs = Date.parse(thread.lastVisitedAt ?? "");
  return !Number.isNaN(wokeAtMs) && (Number.isNaN(lastVisitedAtMs) || lastVisitedAtMs < wokeAtMs)
    ? wokeAt
    : null;
}

export function resolveThreadListV2Status(
  thread: Pick<
    EnvironmentThreadShell,
    | "hasPendingApprovals"
    | "hasPendingUserInput"
    | "pendingSubagentRequest"
    | "pendingGuestMessageCount"
    | "runtime"
    | "blockedOnThreadWait"
    | "remoteWorking"
  >,
): ThreadListV2Status {
  if (thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval") {
    return "approval";
  }
  if (thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input") {
    return "input";
  }
  // A guest is waiting on the owner; the agent's own requests come first.
  if ((thread.pendingGuestMessageCount ?? 0) > 0) {
    return "request";
  }
  if (thread.runtime?.status === "running" && thread.blockedOnThreadWait === true) {
    return "waiting";
  }
  if (
    thread.runtime !== null &&
    ["preparing", "queued", "starting", "running", "waiting"].includes(thread.runtime.status)
  ) {
    return "working";
  }
  if (thread.runtime?.status === "idle") {
    return "waiting";
  }
  if (thread.remoteWorking) return "working";
  if (thread.runtime?.status === "failed") {
    return thread.runtime.lastErrorClass === "usage_limit" ? "limited" : "failed";
  }
  return "ready";
}

export function threadListV2RowAccessibilityLabel(
  input: {
    readonly title: string;
    readonly variant: "card" | "slim";
    readonly woke: boolean;
    readonly statusLabel: string | undefined;
    readonly timeLabel: string;
    readonly snoozeWakeLabel: string | undefined;
    readonly providerNameLabel: string | null;
    readonly hasQueuedMessages: boolean;
    readonly regeneratingTitle: boolean;
  },
  resolve: MessageResolver = m,
): string {
  // Mirrors the row's meta line: a card shows Woke, else its status, else the time.
  const meta =
    input.variant === "slim"
      ? (input.snoozeWakeLabel ?? input.timeLabel)
      : input.woke
        ? resolve(msg({ context: "thread came back from snooze" })`Woke`)
        : (input.statusLabel ?? input.timeLabel);
  return [
    input.title,
    meta,
    input.providerNameLabel,
    input.hasQueuedMessages ? resolve(msg("messages queued to send")) : null,
    input.regeneratingTitle ? resolve(msg("regenerating title")) : null,
  ]
    .filter((part) => part !== null)
    .join(", ");
}

/** Row status: a failure the user has already opened settles to ready, like Done. */
export function resolveThreadListV2RowStatus(
  thread: Parameters<typeof resolveThreadListV2Status>[0] &
    Pick<EnvironmentThreadShell, "latestRun" | "lastVisitedAt">,
): ThreadListV2Status {
  const status = resolveThreadListV2Status(thread);
  // A runtime failure without a failed run has nothing to date it, so it stays.
  if (status !== "failed" || thread.latestRun?.status !== "failed") return status;
  return hasUnseenRunFailure(thread) ? status : "ready";
}

function parseTimestampMs(isoDate: string): number {
  const parsed = Date.parse(isoDate);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function sortThreadsForListV2<
  T extends {
    readonly id: string;
    readonly createdAt: string;
    readonly unsettledAt?: string | null | undefined;
    readonly activeOrderKey?: string | null | undefined;
    readonly environmentId?: string | undefined;
  },
>(threads: readonly T[]): T[] {
  return sortActiveThreadsByOrderKey(threads);
}

function sortThreadsByCreatedAt<
  T extends Pick<EnvironmentThreadShell, "id" | "environmentId" | "createdAt">,
>(threads: readonly T[]): T[] {
  return [...threads].sort(
    (left, right) =>
      parseTimestampMs(right.createdAt) - parseTimestampMs(left.createdAt) ||
      left.id.localeCompare(right.id) ||
      left.environmentId.localeCompare(right.environmentId),
  );
}

export function isThreadCompletedOrNeedsAttention(
  thread: EnvironmentThreadShell,
  options: { readonly now: string },
): boolean {
  if (resolveThreadListV2RowStatus(thread) !== "ready") return true;
  if (threadHasUnseenCompletion(thread)) return true;
  return resolveThreadListV2WokeAt(thread, options) !== null;
}

function threadListKey(thread: Pick<EnvironmentThreadShell, "environmentId" | "id">): string {
  return `${thread.environmentId}:${thread.id}`;
}

function groupListKey(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "groupedUnderThreadId">,
): string | null {
  return thread.groupedUnderThreadId == null
    ? null
    : `${thread.environmentId}:${thread.groupedUnderThreadId}`;
}

interface ThreadListV2OrderInput {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly now: string;
  readonly settlementEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly snoozeEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly queuedThreadKeys?: ReadonlySet<string>;
}

const ORDER_LIVE_SECTIONS: ReadonlySet<"pinned" | "active" | "parked"> = new Set([
  "pinned",
  "active",
]);

/** Pinned, Active, and parked threads in saved order, grouped into blocks. */
function layoutThreadListV2OrderSections(input: ThreadListV2OrderInput) {
  const pinned: EnvironmentThreadShell[] = [];
  const active: EnvironmentThreadShell[] = [];
  const parked: EnvironmentThreadShell[] = [];
  const queuedThreadKeys = input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined;
  for (const thread of input.threads) {
    if (thread.archivedAt !== null || !isListedThreadLineage(thread.lineage)) continue;
    const settled =
      (input.settlementEnvironmentIds?.has(thread.environmentId) ?? true) &&
      thread.settledOverride === "settled" &&
      queuedThreadKeys?.has(threadListKey(thread)) !== true;
    const snoozed =
      (input.snoozeEnvironmentIds?.has(thread.environmentId) ?? true) &&
      effectiveSnoozed(thread, { now: input.now });
    (settled || snoozed ? parked : thread.pinnedAt != null ? pinned : active).push(thread);
  }
  const sections = {
    pinned: sortPinnedThreadsByOrderKey(pinned),
    active: sortActiveThreadsByOrderKey(active),
    parked,
  };
  const layout = layoutThreadGroups({
    sections,
    order: ["pinned", "active", "parked"],
    live: ORDER_LIVE_SECTIONS,
    keyOf: threadListKey,
    groupKeyOf: groupListKey,
  });
  return { sections, layout };
}

/** Canonical card section for Move up/down, independent of search or scope.
    A thread grouped under another one moves with its group, so the section
    lists only the row that leads each group. */
export function getThreadListV2OrderedSection(
  input: ThreadListV2OrderInput & {
    readonly section: "pinned" | "active";
    readonly pendingOrder?: PendingThreadOrder | null;
  },
): EnvironmentThreadShell[] {
  const { sections, layout } = layoutThreadListV2OrderSections(input);
  const leads = new Set(layout[input.section].map((block) => block.leadKey));
  const ordered = sections[input.section].filter((thread) => leads.has(threadListKey(thread)));
  const pending =
    input.pendingOrder?.section === input.section
      ? reconcilePendingThreadOrder(input.pendingOrder, ordered)
      : null;
  return applyPendingThreadOrder(ordered, input.section, pending);
}

/** Every thread in a group that sits in Pinned or Active, including a
    snoozed or settled top thread. It moves with its group, so the
    arrangement sheet keeps it out of the parked lists. */
export function getThreadListV2LiveGroupThreads(
  input: ThreadListV2OrderInput,
): ReadonlySet<EnvironmentThreadShell> {
  const { layout } = layoutThreadListV2OrderSections(input);
  return new Set(
    [...layout.pinned, ...layout.active].flatMap((block) =>
      block.rows.length > 1 ? block.rows.map((row) => row.thread) : [],
    ),
  );
}

/** A row's place in a thread group. The group's top thread renders first and
    carries the other threads, so its menu can ungroup them. */
export type ThreadListV2Group =
  | { readonly role: "parent"; readonly members: readonly EnvironmentThreadShell[] }
  | { readonly role: "child"; readonly last: boolean };

export interface ThreadListV2Item {
  readonly thread: EnvironmentThreadShell;
  readonly variant: "card" | "slim";
  /** Null outside a group. */
  readonly group: ThreadListV2Group | null;
  readonly snoozed: boolean;
  readonly pinned: boolean;
  readonly wokeAt: string | null;
  readonly isLast: boolean;
}

type ThreadListLayoutSection = "pinned" | "completed" | "working" | "idle" | "snoozed" | "settled";
// A group whose top thread is outside these sections moves to a member in
// them. The Working shelf folds away like the parked shelves, so a group
// there must not hide a member that needs you in Completed or Other active.
const LIVE_LIST_SECTIONS: ReadonlySet<ThreadListLayoutSection> = new Set([
  "pinned",
  "completed",
  "idle",
]);
type ThreadListBlock = ThreadGroupBlock<EnvironmentThreadShell, ThreadListLayoutSection>;

export type ThreadListV2SectionHeaderSlot =
  | { readonly index: number; readonly kind: "working" }
  | { readonly index: number; readonly kind: "completed" | "idle" }
  | { readonly index: number; readonly kind: "snoozed" }
  | { readonly index: number; readonly kind: "settled" };

export interface ThreadListV2Layout {
  readonly items: ThreadListV2Item[];
  readonly sectionHeaders: ReadonlyArray<ThreadListV2SectionHeaderSlot>;
  readonly hiddenSettledCount: number;
  /** The settled rows the shelf may list, before its visible limit. */
  readonly listedSettledThreads: ReadonlyArray<EnvironmentThreadShell>;
  readonly workingCount: number;
  readonly workingShelfHeaderIndex: number | null;
  readonly completedCount: number;
  readonly idleCount: number;
  readonly snoozedCount: number;
  readonly snoozedShelfHeaderIndex: number | null;
  readonly settledCount: number;
  readonly settledShelfHeaderIndex: number | null;
  /** Arm a timeout here to repartition at snooze expiry rather than the next minute tick. */
  readonly nextSnoozeWakeAt: string | null;
  /** Threads listed only because their messages match the search. */
  readonly contentOnlyThreadKeys: ReadonlySet<string>;
}

export interface ThreadListV2ThreadListItem {
  readonly type: "v2-thread";
  readonly key: string;
  readonly item: ThreadListV2Item;
  readonly snoozeWakeLabelText: string | undefined;
  readonly timeLabel: string;
  readonly snoozePresetMinute: string | undefined;
  readonly showTrailingDivider: boolean;
  /** Include queued state in item equality; outbox writes do not update thread shells. */
  readonly hasQueuedMessages: boolean;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
}

export interface ThreadListV2PendingListItem {
  readonly type: "v2-pending";
  readonly key: string;
  readonly pendingTask: PendingNewTask;
  readonly showPendingDivider: boolean;
  readonly showTrailingDivider: boolean;
}

export interface ThreadListV2WorkingShelfListItem {
  readonly type: "v2-working-shelf";
  readonly key: "v2-working-shelf";
  readonly count: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
}

export interface ThreadListV2SnoozedShelfListItem {
  readonly type: "v2-snoozed-shelf";
  readonly key: "v2-snoozed-shelf";
  readonly count: number;
  readonly expanded: boolean;
  /** Include disabled state in item equality; recycled cells ignore render-closure updates. */
  readonly disabled: boolean;
}

export interface ThreadListV2SettledShelfListItem {
  readonly type: "v2-settled-shelf";
  readonly key: "v2-settled-shelf";
  readonly count: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
}

export interface ThreadListV2SectionDividerListItem {
  readonly type: "v2-section-divider";
  readonly key: "v2-section-divider:completed" | "v2-section-divider:idle";
  readonly section: "completed" | "idle";
  readonly count: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
}

export interface ThreadListV2ProjectFolderListItem {
  readonly type: "v2-project-folder";
  readonly key: string;
  readonly projectScopeKey: string;
  readonly title: string;
  readonly count: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
}

export type ThreadListV2ListItem =
  | ThreadListV2ThreadListItem
  | ThreadListV2PendingListItem
  | ThreadListV2WorkingShelfListItem
  | ThreadListV2SectionDividerListItem
  | ThreadListV2ProjectFolderListItem
  | ThreadListV2SnoozedShelfListItem
  | ThreadListV2SettledShelfListItem;

export function isThreadListV2ListItem(value: {
  readonly type: string;
}): value is ThreadListV2ListItem {
  return (
    value.type === "v2-thread" ||
    value.type === "v2-pending" ||
    value.type === "v2-working-shelf" ||
    value.type === "v2-section-divider" ||
    value.type === "v2-project-folder" ||
    value.type === "v2-snoozed-shelf" ||
    value.type === "v2-settled-shelf"
  );
}

/** Compare rebuilt items by content so minute ticks and partition runs do not re-render every mounted row. */
export function threadListV2ListItemsAreEqual(
  previous: ThreadListV2ListItem,
  item: ThreadListV2ListItem,
): boolean {
  switch (item.type) {
    case "v2-thread":
      return (
        previous.type === "v2-thread" &&
        previous.key === item.key &&
        previous.item.thread === item.item.thread &&
        previous.item.variant === item.item.variant &&
        previous.item.snoozed === item.item.snoozed &&
        previous.item.pinned === item.item.pinned &&
        threadListV2GroupsAreEqual(previous.item.group, item.item.group) &&
        previous.item.wokeAt === item.item.wokeAt &&
        previous.snoozeWakeLabelText === item.snoozeWakeLabelText &&
        previous.timeLabel === item.timeLabel &&
        previous.snoozePresetMinute === item.snoozePresetMinute &&
        previous.showTrailingDivider === item.showTrailingDivider &&
        previous.hasQueuedMessages === item.hasQueuedMessages &&
        previous.canMoveUp === item.canMoveUp &&
        previous.canMoveDown === item.canMoveDown
      );
    case "v2-pending":
      return (
        previous.type === "v2-pending" &&
        previous.key === item.key &&
        previous.pendingTask === item.pendingTask &&
        previous.showPendingDivider === item.showPendingDivider &&
        previous.showTrailingDivider === item.showTrailingDivider
      );
    case "v2-working-shelf":
      return (
        previous.type === "v2-working-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
    case "v2-section-divider":
      return (
        previous.type === "v2-section-divider" &&
        previous.section === item.section &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
    case "v2-project-folder":
      return (
        previous.type === "v2-project-folder" &&
        previous.projectScopeKey === item.projectScopeKey &&
        previous.title === item.title &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
    case "v2-snoozed-shelf":
      return (
        previous.type === "v2-snoozed-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
    case "v2-settled-shelf":
      return (
        previous.type === "v2-settled-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
  }
}

function threadListV2GroupsAreEqual(
  previous: ThreadListV2Group | null,
  group: ThreadListV2Group | null,
): boolean {
  if (previous === null || group === null) return previous === group;
  if (previous.role === "child") return group.role === "child" && previous.last === group.last;
  return (
    group.role === "parent" &&
    previous.members.length === group.members.length &&
    previous.members.every((member, index) => member === group.members[index])
  );
}

function resolveThreadListV2ItemTimeLabel(
  item: ThreadListV2Item,
  showSnoozeWakeLabel: boolean,
  resolve: MessageResolver,
): string {
  const { thread, variant, snoozed } = item;
  if (showSnoozeWakeLabel) return "";
  if (
    variant === "card" &&
    (resolveThreadListV2RowStatus(thread) !== "ready" ||
      item.wokeAt !== null ||
      threadHasUnseenCompletion(thread))
  )
    return "";
  const settledTimestamp =
    variant === "slim" && !snoozed ? resolveSettledThreadTimestamp(thread) : null;
  return relativeTime(
    settledTimestamp ?? resolveThreadActivityTimestamp(thread) ?? thread.createdAt,
    undefined,
    resolve,
  );
}

export function buildThreadListV2ListItems(input: {
  readonly items: ReadonlyArray<ThreadListV2Item>;
  readonly sectionHeaders?: ReadonlyArray<ThreadListV2SectionHeaderSlot>;
  readonly pendingTasks: ReadonlyArray<PendingNewTask>;
  readonly workingCount?: number;
  readonly workingShelfExpanded?: boolean;
  readonly workingShelfHeaderIndex?: number | null;
  readonly completedCount?: number;
  readonly completedShelfExpanded?: boolean;
  readonly idleCount?: number;
  readonly idleShelfExpanded?: boolean;
  readonly snoozedCount?: number;
  readonly snoozedShelfExpanded?: boolean;
  readonly snoozedShelfHeaderIndex?: number | null;
  readonly settledCount?: number;
  readonly settledShelfExpanded?: boolean;
  readonly settledShelfHeaderIndex?: number | null;
  readonly snoozeLabelNow?: string;
  readonly snoozeEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly queuedThreadKeys?: ReadonlySet<string>;
  readonly moveAvailability?: ReadonlyMap<string, ThreadMoveAvailability>;
  readonly shelfPreferencesLoading?: boolean;
  readonly resolve?: MessageResolver;
}): ThreadListV2ListItem[] {
  const resolve = input.resolve ?? m;
  const queuedThreadKeys = input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined;
  const threadItems = input.items.map((item): ThreadListV2ListItem => {
    const snoozeWakeLabelText =
      item.snoozed && item.thread.snoozedUntil != null && input.snoozeLabelNow !== undefined
        ? snoozeWakeLabel(item.thread.snoozedUntil, { now: input.snoozeLabelNow }, resolve)
        : undefined;
    // Put the clock on items so recycler equality limits ticks to rows displaying snooze preset times.
    const snoozePresetMinute =
      !item.snoozed &&
      input.snoozeLabelNow !== undefined &&
      (input.snoozeEnvironmentIds?.has(item.thread.environmentId) ?? true) &&
      canSnooze(item.thread, { now: input.snoozeLabelNow })
        ? input.snoozeLabelNow
        : undefined;
    const move =
      item.variant === "card"
        ? input.moveAvailability?.get(`${item.thread.environmentId}:${item.thread.id}`)
        : undefined;
    return {
      type: "v2-thread",
      key: `v2-thread:${item.thread.environmentId}:${item.thread.id}`,
      item,
      snoozeWakeLabelText,
      timeLabel: resolveThreadListV2ItemTimeLabel(item, snoozeWakeLabelText !== undefined, resolve),
      snoozePresetMinute,
      showTrailingDivider: false,
      hasQueuedMessages:
        queuedThreadKeys?.has(`${item.thread.environmentId}:${item.thread.id}`) === true,
      canMoveUp: move?.canMoveUp === true,
      canMoveDown: move?.canMoveDown === true,
    };
  });
  const pendingItems = input.pendingTasks.map((pendingTask, index): ThreadListV2ListItem => ({
    type: "v2-pending",
    key: `v2-${pendingTask.key}`,
    pendingTask,
    showPendingDivider: index === 0,
    showTrailingDivider: false,
  }));
  const workingCount = input.workingCount ?? 0;
  const snoozedCount = input.snoozedCount ?? 0;
  const settledCount = input.settledCount ?? 0;
  const headers: ReadonlyArray<ThreadListV2SectionHeaderSlot> = input.sectionHeaders ?? [
    ...(input.workingShelfHeaderIndex != null && workingCount > 0
      ? [{ index: input.workingShelfHeaderIndex, kind: "working" as const }]
      : []),
    ...(input.snoozedShelfHeaderIndex != null && snoozedCount > 0
      ? [{ index: input.snoozedShelfHeaderIndex, kind: "snoozed" as const }]
      : []),
    ...(input.settledShelfHeaderIndex != null && settledCount > 0
      ? [{ index: input.settledShelfHeaderIndex, kind: "settled" as const }]
      : []),
  ];
  const headersByIndex = new Map<number, ThreadListV2SectionHeaderSlot[]>();
  for (const header of headers) {
    const clampedIndex = Math.max(0, Math.min(threadItems.length, header.index));
    const list = headersByIndex.get(clampedIndex);
    if (list) list.push(header);
    else headersByIndex.set(clampedIndex, [header]);
  }
  const shelfDisabled = input.shelfPreferencesLoading === true;
  const result: ThreadListV2ListItem[] = [...pendingItems];
  for (let index = 0; index <= threadItems.length; index += 1) {
    const slotHeaders = headersByIndex.get(index);
    if (slotHeaders) {
      for (const header of slotHeaders) {
        if (header.kind === "working" && workingCount > 0) {
          result.push({
            type: "v2-working-shelf",
            key: "v2-working-shelf",
            count: workingCount,
            expanded: input.workingShelfExpanded === true,
            disabled: shelfDisabled,
          });
        } else if (header.kind === "completed" || header.kind === "idle") {
          result.push({
            type: "v2-section-divider",
            key: `v2-section-divider:${header.kind}`,
            section: header.kind,
            count:
              header.kind === "completed" ? (input.completedCount ?? 0) : (input.idleCount ?? 0),
            expanded:
              header.kind === "completed"
                ? input.completedShelfExpanded !== false
                : input.idleShelfExpanded !== false,
            disabled: shelfDisabled,
          });
        } else if (header.kind === "snoozed" && snoozedCount > 0) {
          result.push({
            type: "v2-snoozed-shelf",
            key: "v2-snoozed-shelf",
            count: snoozedCount,
            expanded: input.snoozedShelfExpanded === true,
            disabled: shelfDisabled,
          });
        } else if (header.kind === "settled" && settledCount > 0) {
          result.push({
            type: "v2-settled-shelf",
            key: "v2-settled-shelf",
            count: settledCount,
            expanded: input.settledShelfExpanded !== false,
            disabled: shelfDisabled,
          });
        }
      }
    }
    if (index < threadItems.length) {
      result.push(threadItems[index]!);
    }
  }
  return result.map((entry, index) => {
    if (entry.type !== "v2-thread" && entry.type !== "v2-pending") return entry;
    const next = result[index + 1];
    const showTrailingDivider =
      next?.type === "v2-thread" || (next?.type === "v2-pending" && !next.showPendingDivider);
    return showTrailingDivider === entry.showTrailingDivider
      ? entry
      : { ...entry, showTrailingDivider };
  });
}

export interface ProjectFolderGroupScope {
  readonly key: string;
  readonly title: string;
  readonly projectRefs: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }>;
}

/**
 * Regroups active (non-pinned, non-snoozed, non-settled) thread rows into collapsible
 * project folders while preserving pending tasks and pinned threads at top and
 * snoozed/settled shelves at bottom.
 */
export function groupThreadListV2ItemsByProject(input: {
  readonly items: ReadonlyArray<ThreadListV2ListItem>;
  readonly projectScopes: ReadonlyArray<ProjectFolderGroupScope>;
  readonly collapsedProjectGroupKeys: ReadonlySet<string>;
  readonly selectedThreadKey: string | null;
  readonly disabled: boolean;
  readonly fallbackProjectTitle?: (environmentId: EnvironmentId, projectId: ProjectId) => string;
}): ThreadListV2ListItem[] {
  const scopeByProjectRef = new Map<string, ProjectFolderGroupScope>();
  for (const scope of input.projectScopes) {
    for (const ref of scope.projectRefs) {
      scopeByProjectRef.set(`${ref.environmentId}:${ref.projectId}`, scope);
    }
  }

  const head: ThreadListV2ListItem[] = [];
  const activeThreads: ThreadListV2ThreadListItem[] = [];
  const tail: ThreadListV2ListItem[] = [];
  let reachedParked = false;

  for (const entry of input.items) {
    if (entry.type === "v2-snoozed-shelf" || entry.type === "v2-settled-shelf") {
      reachedParked = true;
      tail.push(entry);
      continue;
    }
    if (reachedParked) {
      tail.push(entry);
      continue;
    }
    if (entry.type === "v2-pending") {
      head.push(entry);
      continue;
    }
    if (entry.type === "v2-thread" && entry.item.pinned) {
      head.push(entry);
      continue;
    }
    if (entry.type === "v2-thread" && entry.item.variant === "card") {
      activeThreads.push(entry);
    }
  }

  const threadsByScopeKey = new Map<
    string,
    { readonly title: string; readonly rows: ThreadListV2ThreadListItem[] }
  >();
  for (const row of activeThreads) {
    const thread = row.item.thread;
    const refKey = `${thread.environmentId}:${thread.projectId}`;
    const scope = scopeByProjectRef.get(refKey);
    const scopeKey = scope?.key ?? refKey;
    const existing = threadsByScopeKey.get(scopeKey);
    if (existing) {
      existing.rows.push(row);
    } else {
      threadsByScopeKey.set(scopeKey, {
        title:
          scope?.title ??
          input.fallbackProjectTitle?.(thread.environmentId, thread.projectId) ??
          String(thread.projectId),
        rows: [row],
      });
    }
  }

  const orderedScopeKeys: string[] = [];
  const seen = new Set<string>();
  for (const scope of input.projectScopes) {
    if (threadsByScopeKey.has(scope.key) && !seen.has(scope.key)) {
      seen.add(scope.key);
      orderedScopeKeys.push(scope.key);
    }
  }
  for (const scopeKey of threadsByScopeKey.keys()) {
    if (!seen.has(scopeKey)) {
      seen.add(scopeKey);
      orderedScopeKeys.push(scopeKey);
    }
  }

  const grouped: ThreadListV2ListItem[] = [...head];
  for (const scopeKey of orderedScopeKeys) {
    const bucket = threadsByScopeKey.get(scopeKey)!;
    const expanded = !input.collapsedProjectGroupKeys.has(scopeKey);
    grouped.push({
      type: "v2-project-folder",
      key: `v2-project-folder:${scopeKey}`,
      projectScopeKey: scopeKey,
      title: bucket.title,
      count: bucket.rows.length,
      expanded,
      disabled: input.disabled,
    });
    if (expanded) {
      grouped.push(...bucket.rows);
    } else if (input.selectedThreadKey !== null) {
      const selectedRow = bucket.rows.find(
        (row) =>
          `${row.item.thread.environmentId}:${row.item.thread.id}` === input.selectedThreadKey,
      );
      if (selectedRow) grouped.push(selectedRow);
    }
  }
  grouped.push(...tail);

  return grouped.map((entry, index) => {
    if (entry.type !== "v2-thread" && entry.type !== "v2-pending") return entry;
    const next = grouped[index + 1];
    const showTrailingDivider =
      next?.type === "v2-thread" || (next?.type === "v2-pending" && !next.showPendingDivider);
    return showTrailingDivider === entry.showTrailingDivider
      ? entry
      : { ...entry, showTrailingDivider };
  });
}

// Immutable shells and field-only sorting make element-identical inputs produce identical output.
let lastSettledInput: ReadonlyArray<EnvironmentThreadShell> = [];
let lastSettledOutput: ReadonlyArray<EnvironmentThreadShell> = [];

function sortSettledThreadsReusingLast(
  settled: ReadonlyArray<EnvironmentThreadShell>,
): ReadonlyArray<EnvironmentThreadShell> {
  if (settled.length === lastSettledInput.length) {
    let same = true;
    for (let index = 0; index < settled.length; index += 1) {
      if (settled[index] !== lastSettledInput[index]) {
        same = false;
        break;
      }
    }
    if (same) return lastSettledOutput;
  }
  lastSettledInput = settled;
  lastSettledOutput = sortSettledThreads(settled);
  return lastSettledOutput;
}

export function buildThreadListV2Items(input: {
  readonly pendingOrder?: PendingThreadOrder | null;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly environmentId: EnvironmentId | null;
  readonly environmentIds?: ReadonlySet<EnvironmentId> | null;
  readonly projectRefs?: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }> | null;
  readonly searchQuery: string;
  readonly matchedThreadKeys?: ReadonlySet<string>;
  readonly settlementEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly snoozeEnvironmentIds?: ReadonlySet<EnvironmentId>;
  readonly settledLimit?: number;
  readonly now: string;
  readonly workingShelfEnabled?: boolean;
  readonly workingShelfExpanded?: boolean;
  readonly completedShelfExpanded?: boolean;
  readonly idleShelfExpanded?: boolean;
  readonly sortOrder?: ThreadListSortOrder;
  readonly sectionOrder?: readonly ThreadListSection[];
  readonly isWorking?: (thread: EnvironmentThreadShell) => boolean;
  readonly inboxReturnAt?: (thread: EnvironmentThreadShell) => number | undefined;
  readonly snoozedShelfExpanded?: boolean;
  readonly settledShelfExpanded?: boolean;
  readonly selectedThreadKey?: string | null;
  readonly queuedThreadKeys?: ReadonlySet<string>;
  readonly draftThreadKeys?: ReadonlySet<string>;
  /** Whether the shelf may list a settled row yet; older settled rows load in pages. */
  readonly isListedSettled?: (thread: EnvironmentThreadShell) => boolean;
  /** Settled threads in scope that are not local (older settled threads not loaded). */
  readonly unloadedSettledCount?: number;
}): ThreadListV2Layout {
  const now = input.now;
  const pending =
    input.pendingOrder == null
      ? null
      : reconcilePendingThreadOrder(
          input.pendingOrder,
          getThreadListV2OrderedSection({
            ...input,
            section: input.pendingOrder.section,
            pendingOrder: null,
          }),
        );
  const query = foldSearchQuery(input.searchQuery);
  const nowMs = Date.parse(now);
  const projectKeys = input.projectRefs
    ? new Set(input.projectRefs.map((ref) => `${ref.environmentId}:${ref.projectId}`))
    : null;

  const sortOrder: ThreadListSortOrder =
    input.sortOrder ?? (input.workingShelfEnabled === true ? "updated_at" : "manual");
  const statusGroupingEnabled = input.workingShelfEnabled === true && sortOrder !== "manual";
  const sectionOrder = resolveThreadListSectionOrder(input.sectionOrder);
  const pinned: EnvironmentThreadShell[] = [];
  const completed: EnvironmentThreadShell[] = [];
  const active: EnvironmentThreadShell[] = [];
  const working: EnvironmentThreadShell[] = [];
  const settled: EnvironmentThreadShell[] = [];
  const snoozed: EnvironmentThreadShell[] = [];
  let nextSnoozeWakeAt: string | null = null;
  const queuedThreadKeys = input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined;
  const draftThreadKeys = input.draftThreadKeys?.size ? input.draftThreadKeys : undefined;
  const checkIsWorking = input.isWorking ?? isThreadWorking;
  const scopedEnvIds =
    input.environmentIds !== undefined &&
    input.environmentIds !== null &&
    input.environmentIds.size > 0
      ? input.environmentIds
      : input.environmentId !== null
        ? new Set([input.environmentId])
        : null;
  const listedThreads = input.threads.filter(
    (thread) =>
      thread.archivedAt === null &&
      isListedThreadLineage(thread.lineage) &&
      (scopedEnvIds === null || scopedEnvIds.has(thread.environmentId)) &&
      (projectKeys === null || projectKeys.has(`${thread.environmentId}:${thread.projectId}`)),
  );
  // The same matches as the command palette, typo fallback included. Only
  // listed threads are ranked: a hidden exact match must not turn typos off.
  const rankedMatches =
    query.length > 0
      ? rankSearchItems(listedThreads, (thread, options) =>
          scoreThreadSearch(query, threadSearchSubject(thread, null), nowMs, {
            ...options,
            picks: false,
          }),
        ).map(({ item }) => item)
      : null;
  const matchingThreads = rankedMatches === null ? null : new Set(rankedMatches);
  // Threads listed only because their messages match; only their rows show
  // the message and open at it.
  const contentOnlyThreadKeys = new Set<string>();
  for (const thread of listedThreads) {
    if (matchingThreads !== null && !matchingThreads.has(thread)) {
      const key = threadSearchMatchKey({
        environmentId: thread.environmentId,
        threadId: thread.id,
      });
      if (input.matchedThreadKeys?.has(key) !== true) continue;
      contentOnlyThreadKeys.add(key);
    }
    const supportsSettlement = input.settlementEnvironmentIds?.has(thread.environmentId) ?? true;
    const supportsSnooze = input.snoozeEnvironmentIds?.has(thread.environmentId) ?? true;
    if (supportsSnooze && effectiveSnoozed(thread, { now })) {
      snoozed.push(thread);
      if (
        thread.snoozedUntil != null &&
        (nextSnoozeWakeAt === null ||
          parseTimestampMs(thread.snoozedUntil) < parseTimestampMs(nextSnoozeWakeAt))
      ) {
        nextSnoozeWakeAt = thread.snoozedUntil;
      }
      continue;
    }
    const hasQueuedMessages =
      queuedThreadKeys?.has(`${thread.environmentId}:${thread.id}`) === true;
    if (supportsSettlement && thread.settledOverride === "settled" && !hasQueuedMessages) {
      settled.push(thread);
    } else if (thread.pinnedAt != null) {
      pinned.push(thread);
    } else if (statusGroupingEnabled && checkIsWorking(thread)) {
      working.push(thread);
    } else if (
      statusGroupingEnabled &&
      (isThreadCompletedOrNeedsAttention(thread, { now }) ||
        draftThreadKeys?.has(threadListKey(thread)) === true)
    ) {
      completed.push(thread);
    } else {
      active.push(thread);
    }
  }

  if (rankedMatches !== null) {
    // Searching lists every match by rank across shelves, as the palette and
    // the web sidebar do, then threads listed for their messages in the
    // server's order. Each row keeps its shelf's look.
    const slim = new Set([...snoozed, ...settled]);
    const snoozedThreads = new Set(snoozed);
    const pinnedThreads = new Set(pinned);
    const threadByKey = new Map(
      listedThreads.map((thread) => [
        threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
        thread,
      ]),
    );
    const contentOnly = [...(input.matchedThreadKeys ?? [])].flatMap((key) => {
      const thread = contentOnlyThreadKeys.has(key) ? threadByKey.get(key) : undefined;
      return thread ? [thread] : [];
    });
    const results = [...rankedMatches, ...contentOnly];
    return {
      items: results.map((thread, index) => ({
        thread,
        variant: slim.has(thread) ? "slim" : "card",
        group: null,
        snoozed: snoozedThreads.has(thread),
        pinned: pinnedThreads.has(thread),
        wokeAt: slim.has(thread) ? null : resolveThreadListV2WokeAt(thread, { now }),
        isLast: index === results.length - 1,
      })),
      sectionHeaders: [],
      hiddenSettledCount: 0,
      listedSettledThreads: [],
      workingCount: 0,
      workingShelfHeaderIndex: null,
      completedCount: 0,
      idleCount: 0,
      snoozedCount: 0,
      snoozedShelfHeaderIndex: null,
      settledCount: 0,
      settledShelfHeaderIndex: null,
      nextSnoozeWakeAt,
      contentOnlyThreadKeys,
    };
  }

  const activityReturnAt = (thread: EnvironmentThreadShell) => {
    const observed = input.inboxReturnAt?.(thread);
    const messageAt = thread.latestUserMessageAt ? parseTimestampMs(thread.latestUserMessageAt) : 0;
    if (observed === undefined) return messageAt > 0 ? messageAt : undefined;
    return Math.max(observed, messageAt);
  };
  const sortGroup = (group: readonly EnvironmentThreadShell[], floatDrafts: boolean) => {
    if (sortOrder === "manual") {
      return applyPendingThreadOrder(sortThreadsForListV2(group), "active", pending);
    }
    const sorted =
      sortOrder === "created_at"
        ? sortThreadsByCreatedAt(group)
        : sortInboxThreadsByReturn(group, activityReturnAt);
    if (!floatDrafts || !draftThreadKeys) return sorted;
    return promoteDraftThreadsFirst(
      sorted,
      draftThreadKeys,
      statusGroupingEnabled ? undefined : (thread) => !checkIsWorking(thread),
    );
  };

  const orderedCompleted = statusGroupingEnabled ? sortGroup(completed, true) : [];
  const orderedActive = sortGroup(active, !statusGroupingEnabled);
  const orderedWorking =
    sortOrder === "created_at"
      ? sortThreadsByCreatedAt(working)
      : sortWorkingThreadsBySend(working);
  const orderedSnoozed = [...snoozed].sort(
    (left, right) =>
      parseTimestampMs(left.snoozedUntil ?? "") - parseTimestampMs(right.snoozedUntil ?? ""),
  );
  const selectedThreadKey = input.selectedThreadKey ?? null;
  const orderedSettled = sortSettledThreadsReusingLast(settled);

  // Grouped threads render under their group's top thread, each row keeping
  // its own section look. A collapsed shelf shows only the open thread.
  const layoutOrder: readonly ThreadListLayoutSection[] = [
    "pinned",
    ...sectionOrder,
    "snoozed",
    "settled",
  ];
  const layout = layoutThreadGroups({
    sections: {
      pinned: applyPendingThreadOrder(sortPinnedThreadsByOrderKey(pinned), "pinned", pending),
      completed: orderedCompleted,
      working: orderedWorking,
      idle: orderedActive,
      snoozed: orderedSnoozed,
      settled: orderedSettled,
    },
    order: layoutOrder,
    live: LIVE_LIST_SECTIONS,
    keyOf: threadListKey,
    groupKeyOf: groupListKey,
  });
  const rowCount = (blocks: readonly ThreadListBlock[]) =>
    blocks.reduce((total, block) => total + block.rows.length, 0);
  const listedSettledBlocks =
    input.isListedSettled === undefined
      ? layout.settled
      : layout.settled.filter((block) =>
          block.rows.some((row) => input.isListedSettled!(row.thread)),
        );
  const settledTotal = rowCount(layout.settled) + (input.unloadedSettledCount ?? 0);
  // The settled shelf pages whole groups, so a group never splits across
  // Show more. The open thread's group stays even past the page.
  const settledLimit = input.settledLimit ?? Number.POSITIVE_INFINITY;
  const pagedSettled: ThreadListBlock[] = [];
  let pagedSettledRows = 0;
  for (const block of listedSettledBlocks) {
    const holdsSelected = block.rows.some((row) => row.key === selectedThreadKey);
    if (pagedSettledRows >= settledLimit && !holdsSelected) continue;
    pagedSettled.push(block);
    pagedSettledRows += block.rows.length;
  }
  if (
    selectedThreadKey !== null &&
    !pagedSettled.some((block) => block.rows.some((row) => row.key === selectedThreadKey))
  ) {
    const routeBlock = layout.settled.find((block) =>
      block.rows.some((row) => row.key === selectedThreadKey),
    );
    if (routeBlock !== undefined) {
      pagedSettled.push(routeBlock);
      pagedSettledRows += routeBlock.rows.length;
    }
  }
  const shelf = (blocks: readonly ThreadListBlock[], expanded: boolean) =>
    expanded ? blocks : routeRowOnly(blocks, selectedThreadKey);

  const items: ThreadListV2Item[] = [];
  const sectionHeaders: ThreadListV2SectionHeaderSlot[] = [];
  const pushBlocks = (blocks: readonly ThreadListBlock[]) => {
    for (const block of blocks) {
      block.rows.forEach((row, index) => {
        const isSlim = row.section === "snoozed" || row.section === "settled";
        items.push({
          thread: row.thread,
          variant: isSlim ? "slim" : "card",
          group:
            block.rows.length === 1
              ? null
              : index === 0
                ? { role: "parent", members: block.rows.slice(1).map((member) => member.thread) }
                : { role: "child", last: index === block.rows.length - 1 },
          snoozed: row.section === "snoozed",
          pinned: row.section === "pinned",
          wokeAt: isSlim ? null : resolveThreadListV2WokeAt(row.thread, { now }),
          isLast: false,
        });
      });
    }
  };
  pushBlocks(layout.pinned);
  const workingCount = rowCount(layout.working);
  const completedCount = rowCount(layout.completed);
  const idleCount = rowCount(layout.idle);
  const completedExpanded = input.completedShelfExpanded !== false;
  const idleExpanded = input.idleShelfExpanded !== false;
  let workingShelfHeaderIndex: number | null = null;
  if (statusGroupingEnabled) {
    let hasSectionHeaderAbove = false;
    const hasMultipleStatusGroups =
      [completedCount, workingCount, idleCount].filter((count) => count > 0).length > 1;
    for (const section of sectionOrder) {
      if (section === "working") {
        if (workingCount > 0) {
          workingShelfHeaderIndex = items.length;
          sectionHeaders.push({ index: items.length, kind: "working" });
          hasSectionHeaderAbove = true;
          pushBlocks(shelf(layout.working, input.workingShelfExpanded === true));
        }
      } else if (section === "completed") {
        if (completedCount > 0) {
          if (hasSectionHeaderAbove || hasMultipleStatusGroups || !completedExpanded) {
            sectionHeaders.push({ index: items.length, kind: "completed" });
            hasSectionHeaderAbove = true;
          }
          pushBlocks(shelf(layout.completed, completedExpanded));
        }
      } else if (idleCount > 0) {
        if (hasSectionHeaderAbove || hasMultipleStatusGroups || !idleExpanded) {
          sectionHeaders.push({ index: items.length, kind: "idle" });
          hasSectionHeaderAbove = true;
        }
        pushBlocks(shelf(layout.idle, idleExpanded));
      }
    }
  } else {
    pushBlocks(layout.idle);
  }
  const snoozedCount = rowCount(layout.snoozed);
  const snoozedShelfHeaderIndex = snoozedCount > 0 ? items.length : null;
  if (snoozedShelfHeaderIndex !== null) {
    sectionHeaders.push({ index: snoozedShelfHeaderIndex, kind: "snoozed" });
  }
  pushBlocks(shelf(layout.snoozed, input.snoozedShelfExpanded === true));
  const settledShelfHeaderIndex = settledTotal > 0 ? items.length : null;
  if (settledShelfHeaderIndex !== null) {
    sectionHeaders.push({ index: settledShelfHeaderIndex, kind: "settled" });
  }
  pushBlocks(shelf(pagedSettled, input.settledShelfExpanded !== false));
  const last = items.at(-1);
  if (last) {
    items[items.length - 1] = { ...last, isLast: true };
  }
  return {
    items,
    sectionHeaders,
    hiddenSettledCount: Math.max(0, settledTotal - pagedSettledRows),
    listedSettledThreads: listedSettledBlocks.flatMap((block) =>
      block.rows.map((row) => row.thread),
    ),
    workingCount,
    workingShelfHeaderIndex,
    completedCount,
    idleCount,
    snoozedCount,
    snoozedShelfHeaderIndex,
    settledCount: settledTotal,
    settledShelfHeaderIndex,
    nextSnoozeWakeAt,
    contentOnlyThreadKeys,
  };
}
