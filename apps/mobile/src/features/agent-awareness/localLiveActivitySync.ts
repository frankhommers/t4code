// @effect-diagnostics globalDate:off - Runs in app-level atom subscriptions outside an Effect runtime.
import { isProviderNativeSubagentThread } from "@t3tools/contracts";
import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  effectiveSnoozed,
  hasUnseenRunFailure,
} from "@t3tools/client-runtime/state/thread-settled";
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
import { threadHasUnseenCompletion } from "../threads/threadListV2";
import {
  dismissEndedAgentLiveActivities,
  getAgentLiveActivities,
  startAgentLiveActivity,
} from "./agentLiveActivity";
import { setLocalActiveLiveActivityChecker } from "./remoteRegistration";

const MAX_LIVE_ACTIVITY_ROWS = 4;
const FOREGROUND_RECONCILE_SETTLE_MS = 2_500;

interface RankedActivityRow {
  readonly priority: number;
  readonly sortUpdatedAt: number;
  readonly isInProgress: boolean;
  readonly row: AgentActivityRowProps;
}

function activePhaseForThread(
  thread: EnvironmentThreadShell,
  nowIso: string,
): {
  readonly phase: AgentActivityPhase;
  readonly status: string;
  readonly priority: number;
  readonly isInProgress: boolean;
} | null {
  if (thread.archivedAt !== null || isProviderNativeSubagentThread(thread.source)) {
    return null;
  }
  if (thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval") {
    return {
      phase: "waiting_for_approval",
      status: m(msg("Approval", { $context: "agent waits for an approval" })),
      priority: 0,
      isInProgress: true,
    };
  }
  if (thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input") {
    return {
      phase: "waiting_for_input",
      status: m(msg("Input", { $context: "agent waits for user input" })),
      priority: 1,
      isInProgress: true,
    };
  }
  const isRunning = threadRuntimeIsActive(thread.runtime);
  const isParked =
    thread.settledOverride === "settled" || effectiveSnoozed(thread, { now: nowIso });
  if (!isRunning && !isParked) {
    if (thread.latestRun?.status === "failed" && hasUnseenRunFailure(thread)) {
      return {
        phase: "failed",
        status: m(msg("Failed", { $context: "agent work status" })),
        priority: 2,
        isInProgress: false,
      };
    }
    if (threadHasUnseenCompletion(thread)) {
      return {
        phase: "completed",
        status: m(msg("Done", { $context: "agent work status" })),
        priority: 3,
        isInProgress: false,
      };
    }
  }
  if (isRunning) {
    return {
      phase: "running",
      status: m(msg("Working", { $context: "agent status" })),
      priority: 4,
      isInProgress: true,
    };
  }
  return null;
}

export function collectLocalActiveLiveActivitySnapshot(nowMs = Date.now()): {
  readonly anyLiveEnvironment: boolean;
  readonly rows: ReadonlyArray<AgentActivityRowProps>;
  readonly totalActiveCount: number;
  readonly totalDisplayCount: number;
} {
  const nowIso = new Date(nowMs).toISOString();
  const threads = appAtomRegistry.get(environmentThreadShells.threadShellsAtom);
  const projects = appAtomRegistry.get(environmentProjects.projectsAtom);
  const projectNames = new Map<string, string>();
  for (const project of projects) {
    projectNames.set(`${project.environmentId}:${project.id}`, project.title);
  }

  let anyLiveEnvironment = false;
  const checkedEnvironments = new Map<string, boolean>();
  const ranked: RankedActivityRow[] = [];
  let inProgressCount = 0;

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

    const active = activePhaseForThread(thread, nowIso);
    if (!active) continue;
    if (active.isInProgress) inProgressCount += 1;

    const updatedAt =
      active.phase === "completed" || active.phase === "failed"
        ? (thread.latestRun?.completedAt ?? thread.updatedAt ?? thread.createdAt)
        : (thread.updatedAt ?? thread.createdAt);
    const sortUpdatedAt = Date.parse(updatedAt);
    ranked.push({
      priority: active.priority,
      sortUpdatedAt: Number.isFinite(sortUpdatedAt) ? sortUpdatedAt : 0,
      isInProgress: active.isInProgress,
      row: {
        environmentId: thread.environmentId,
        threadId: thread.id,
        projectTitle: projectNames.get(`${thread.environmentId}:${thread.projectId}`) ?? "",
        threadTitle: thread.title || m(msg("New thread")),
        modelTitle: thread.modelSelection.model,
        phase: active.phase,
        status: active.status,
        updatedAt,
        deepLink: `/threads/${encodeURIComponent(thread.environmentId)}/${encodeURIComponent(thread.id)}`,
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
    totalActiveCount: inProgressCount,
    totalDisplayCount: ranked.length,
  };
}

export function hasLocalActiveLiveActivityTasks(): boolean {
  return collectLocalActiveLiveActivitySnapshot().totalDisplayCount > 0;
}

function buildLiveActivityProps(
  rows: ReadonlyArray<AgentActivityRowProps>,
  totalActiveCount: number,
  nowIso: string,
): AgentActivityProps {
  return {
    text: agentActivityText(Math.max(totalActiveCount, rows.length), m),
    title: "T4 Code",
    subtitle:
      totalActiveCount > 0 ? m(msg("Agent work in progress")) : m(msg("Agent work completed")),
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
      row.deepLink,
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

/** Syncs Dynamic Island to unread completed/attention first, then in-progress; omits staleDate and dismisses when empty. */
export function installLocalLiveActivitySync(): () => void {
  if (Platform.OS !== "ios") {
    return () => {};
  }

  let disposed = false;
  let lastSignature: string | null = null;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let forceDismissIdle = false;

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
      lastSignature = null;
      if (!idleSynced || forceUpdate) {
        idleSynced = true;
        endAllLocalActivities();
      }
      return;
    }

    const now = Date.now();
    const { anyLiveEnvironment, rows, totalActiveCount, totalDisplayCount } =
      collectLocalActiveLiveActivitySnapshot(now);

    if (totalDisplayCount === 0) {
      lastSignature = null;
      if ((anyLiveEnvironment || forceDismissIdle) && (!idleSynced || forceUpdate)) {
        idleSynced = true;
        endAllLocalActivities();
      }
      return;
    }

    idleSynced = false;
    const signature = activitySignature(rows, totalActiveCount);
    // Skip native ActivityKit bridge queries while streaming ticks leave the live summary unchanged.
    if (!forceUpdate && lastSignature !== null && signature === lastSignature) {
      return;
    }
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
      if (!forceUpdate && signature === lastSignature) return;
      lastSignature = signature;
      void current.update(props).catch(() => {
        // If iOS already ended/invalidated this instance, clean it up and start a fresh one in foreground.
        void current.end("immediate").catch(() => {});
        if (!disposed && AppState.currentState === "active") {
          try {
            startAgentLiveActivity(props);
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
      const started = startAgentLiveActivity(props);
      if (started) {
        lastSignature = signature;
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
