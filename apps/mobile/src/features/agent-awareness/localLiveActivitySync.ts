// @effect-diagnostics globalDate:off - Runs in app-level atom subscriptions outside an Effect runtime.
import { isProviderNativeSubagentThread } from "@t3tools/contracts";
import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react-native";
import { AppState, Platform } from "react-native";

import { m } from "../../i18n/messages";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentProjects } from "../../state/projects";
import { environmentShell } from "../../state/shell";
import { environmentThreadShells } from "../../state/threads";
import type {
  AgentActivityPhase,
  AgentActivityProps,
  AgentActivityRowProps,
} from "../../widgets/AgentActivity";
import { agentActivityText } from "../../widgets/agentActivityWidgetTimeline";
import {
  dismissEndedAgentLiveActivities,
  getAgentLiveActivities,
  startAgentLiveActivity,
} from "./agentLiveActivity";
import { setLocalActiveLiveActivityChecker } from "./remoteRegistration";

const MAX_LIVE_ACTIVITY_ROWS = 4;
const LIVE_ACTIVITY_STALE_AFTER_MS = 10 * 60_000;
const LIVE_ACTIVITY_KEEPALIVE_MS = 4 * 60_000;
const FOREGROUND_RECONCILE_SETTLE_MS = 2_500;

interface RankedActivityRow {
  readonly priority: number;
  readonly sortUpdatedAt: number;
  readonly row: AgentActivityRowProps;
}

function activePhaseForThread(thread: EnvironmentThreadShell): {
  readonly phase: AgentActivityPhase;
  readonly status: string;
  readonly priority: number;
} | null {
  if (thread.archivedAt !== null || isProviderNativeSubagentThread(thread.source)) {
    return null;
  }
  if (thread.hasPendingApprovals) {
    return {
      phase: "waiting_for_approval",
      status: m(msg("Approval", { $context: "agent waits for an approval" })),
      priority: 0,
    };
  }
  if (thread.hasPendingUserInput) {
    return {
      phase: "waiting_for_input",
      status: m(msg("Input", { $context: "agent waits for user input" })),
      priority: 1,
    };
  }
  if (threadRuntimeIsActive(thread.runtime)) {
    return {
      phase: "running",
      status: m(msg("Working", { $context: "agent status" })),
      priority: 2,
    };
  }
  return null;
}

export function collectLocalActiveLiveActivitySnapshot(): {
  readonly anyLiveEnvironment: boolean;
  readonly rows: ReadonlyArray<AgentActivityRowProps>;
  readonly totalActiveCount: number;
} {
  const threads = appAtomRegistry.get(environmentThreadShells.threadShellsAtom);
  const projects = appAtomRegistry.get(environmentProjects.projectsAtom);
  const projectNames = new Map<string, string>();
  for (const project of projects) {
    projectNames.set(`${project.environmentId}:${project.id}`, project.title);
  }

  let anyLiveEnvironment = false;
  const checkedEnvironments = new Map<string, boolean>();
  const ranked: RankedActivityRow[] = [];

  for (const thread of threads) {
    let isLive = checkedEnvironments.get(thread.environmentId);
    if (isLive === undefined) {
      isLive =
        appAtomRegistry.get(environmentShell.stateValueAtom(thread.environmentId)).status ===
        "live";
      checkedEnvironments.set(thread.environmentId, isLive);
      if (isLive) anyLiveEnvironment = true;
    }
    if (!isLive) continue;

    const active = activePhaseForThread(thread);
    if (!active) continue;

    const updatedAt = thread.updatedAt ?? thread.createdAt;
    const sortUpdatedAt = Date.parse(updatedAt);
    ranked.push({
      priority: active.priority,
      sortUpdatedAt: Number.isFinite(sortUpdatedAt) ? sortUpdatedAt : 0,
      row: {
        environmentId: thread.environmentId,
        threadId: thread.id,
        projectTitle: projectNames.get(`${thread.environmentId}:${thread.projectId}`) ?? "",
        threadTitle: thread.title || m(msg("New thread")),
        modelTitle: thread.modelSelection.model,
        phase: active.phase,
        status: active.status,
        updatedAt,
        deepLink: `/${encodeURIComponent(thread.environmentId)}/${encodeURIComponent(thread.id)}`,
      },
    });
  }

  ranked.sort((left, right) => {
    if (left.priority !== right.priority) return left.priority - right.priority;
    if (left.sortUpdatedAt !== right.sortUpdatedAt) return right.sortUpdatedAt - left.sortUpdatedAt;
    return left.row.threadId.localeCompare(right.row.threadId);
  });

  return {
    anyLiveEnvironment,
    rows: ranked.slice(0, MAX_LIVE_ACTIVITY_ROWS).map((entry) => entry.row),
    totalActiveCount: ranked.length,
  };
}

export function hasLocalActiveLiveActivityTasks(): boolean {
  return collectLocalActiveLiveActivitySnapshot().totalActiveCount > 0;
}

function buildLiveActivityProps(
  rows: ReadonlyArray<AgentActivityRowProps>,
  totalActiveCount: number,
  nowIso: string,
): AgentActivityProps {
  return {
    text: agentActivityText(Math.max(totalActiveCount, rows.length), m),
    title: "T4 Code",
    subtitle: m(msg("Agent work in progress")),
    activeCount: totalActiveCount,
    updatedAt: nowIso,
    activities: rows,
  };
}

function activitySignature(
  rows: ReadonlyArray<AgentActivityRowProps>,
  totalActiveCount: number,
): string {
  return JSON.stringify({
    totalActiveCount,
    rows: rows.map((row) => [
      row.environmentId,
      row.threadId,
      row.projectTitle,
      row.threadTitle,
      row.phase,
      row.status,
    ]),
  });
}

function endAllLocalActivities(): void {
  try {
    dismissEndedAgentLiveActivities();
  } catch {
    // Binaries without dismissEnded ignore this gracefully.
  }
  try {
    for (const activity of getAgentLiveActivities()) {
      void activity.end("immediate").catch(() => {});
    }
  } catch {
    // Ignore ActivityKit lookup errors on unsupported devices.
  }
}

function readLiveActivitiesEnabledPreference(): boolean {
  const result = appAtomRegistry.get(mobilePreferencesAtom);
  if (!AsyncResult.isSuccess(result)) return true;
  return result.value.liveActivitiesEnabled !== false;
}

/**
 * Keeps the iOS Dynamic Island / Live Activity strictly synced to currently running tasks:
 * - Shows only in-progress tasks (automatically switching across multiple active tasks).
 * - Refreshes staleDate periodically while active so running work never flips to "Out of date".
 * - Immediately dismisses all Live Activities once no tasks are running or the setting is disabled.
 */
export function installLocalLiveActivitySync(): () => void {
  if (Platform.OS !== "ios") {
    return () => {};
  }

  let disposed = false;
  let lastSignature: string | null = null;
  let lastRefreshAt = 0;
  let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let forceDismissIdle = false;

  const stopKeepalive = () => {
    if (keepaliveTimer !== null) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
  };

  const ensureKeepalive = () => {
    if (keepaliveTimer !== null || disposed) return;
    keepaliveTimer = setInterval(() => {
      sync(true);
    }, LIVE_ACTIVITY_KEEPALIVE_MS);
  };

  const scheduleForegroundSettle = () => {
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
    forceDismissIdle = false;
    settleTimer = setTimeout(() => {
      settleTimer = null;
      forceDismissIdle = true;
      sync(true);
    }, FOREGROUND_RECONCILE_SETTLE_MS);
  };

  let idleSynced = false;

  const sync = (forceUpdate = false) => {
    if (disposed) return;

    const enabled = readLiveActivitiesEnabledPreference();
    if (!enabled) {
      stopKeepalive();
      lastSignature = null;
      if (!idleSynced || forceUpdate) {
        idleSynced = true;
        endAllLocalActivities();
      }
      return;
    }

    const { anyLiveEnvironment, rows, totalActiveCount } = collectLocalActiveLiveActivitySnapshot();

    if (totalActiveCount === 0) {
      stopKeepalive();
      lastSignature = null;
      if ((anyLiveEnvironment || forceDismissIdle) && (!idleSynced || forceUpdate)) {
        idleSynced = true;
        endAllLocalActivities();
      }
      return;
    }

    idleSynced = false;
    ensureKeepalive();
    const signature = activitySignature(rows, totalActiveCount);
    const now = Date.now();
    // Skip native ActivityKit bridge queries while streaming ticks leave the live summary unchanged.
    if (
      !forceUpdate &&
      lastSignature !== null &&
      signature === lastSignature &&
      now - lastRefreshAt < LIVE_ACTIVITY_KEEPALIVE_MS
    ) {
      return;
    }
    const staleDate = new Date(now + LIVE_ACTIVITY_STALE_AFTER_MS);
    const props = buildLiveActivityProps(rows, totalActiveCount, new Date(now).toISOString());

    let existing: ReturnType<typeof getAgentLiveActivities> = [];
    try {
      dismissEndedAgentLiveActivities();
      existing = getAgentLiveActivities();
    } catch {
      return;
    }

    if (existing.length > 1) {
      for (const extra of existing.slice(1)) {
        void extra.end("immediate").catch(() => {});
      }
    }

    const current = existing[0];
    if (current) {
      const needsRefresh =
        forceUpdate ||
        signature !== lastSignature ||
        now - lastRefreshAt >= LIVE_ACTIVITY_KEEPALIVE_MS;
      if (!needsRefresh) return;
      lastSignature = signature;
      lastRefreshAt = now;
      void current.update(props, staleDate).catch(() => {
        // If iOS already ended/invalidated this instance, clean it up and start a fresh one in foreground.
        void current.end("immediate").catch(() => {});
        if (!disposed && AppState.currentState === "active") {
          try {
            startAgentLiveActivity(props, staleDate);
          } catch {
            // Ignore ActivityKit authorization / foreground limits.
          }
        }
      });
      return;
    }

    if (AppState.currentState !== "active") {
      return;
    }

    try {
      const started = startAgentLiveActivity(props, staleDate);
      if (started) {
        lastSignature = signature;
        lastRefreshAt = now;
      }
    } catch {
      // Ignore ActivityKit authorization / foreground limits.
    }
  };

  const unsubscribes = [
    appAtomRegistry.subscribe(environmentThreadShells.threadShellsAtom, () => sync(false)),
    appAtomRegistry.subscribe(environmentProjects.projectsAtom, () => sync(false)),
    appAtomRegistry.subscribe(mobilePreferencesAtom, () => sync(true)),
  ];

  const appStateSubscription = AppState.addEventListener("change", (nextState) => {
    if (nextState === "active") {
      scheduleForegroundSettle();
      sync(true);
    }
  });

  setLocalActiveLiveActivityChecker(hasLocalActiveLiveActivityTasks);
  scheduleForegroundSettle();
  sync(true);

  return () => {
    disposed = true;
    setLocalActiveLiveActivityChecker(null);
    stopKeepalive();
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
    appStateSubscription.remove();
    for (const unsubscribe of unsubscribes) {
      unsubscribe();
    }
  };
}
