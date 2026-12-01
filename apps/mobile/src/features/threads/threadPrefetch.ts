// @effect-diagnostics globalDate:off - Runs in app-level atom subscriptions outside an Effect runtime.
import {
  isProviderNativeSubagentThread,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  effectiveSnoozed,
  hasUnseenRunFailure,
} from "@t3tools/client-runtime/state/thread-settled";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { Atom, AsyncResult } from "effect/reactivity";
import * as Option from "effect/Option";
import * as Network from "expo-network";
import { AppState } from "react-native";

import { environmentCatalog } from "../../connection/catalog";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  pendingThreadCreationOutcomesAtom,
  selectThreadCreationDetail,
} from "../../state/pending-thread-creation";
import { environmentShell } from "../../state/shell";
import { threadOutboxManager } from "../../state/thread-outbox";
import { environmentThreadShells, environmentThreads } from "../../state/threads";
import { threadHasUnseenCompletion } from "./threadListV2";

const PREFETCH_SETTLE_DELAY_MS = 1_200;
// Running threads push shell updates faster than the settle delay; without a cap the
// trailing debounce would never fire while anything streams.
const PREFETCH_MAX_WAIT_MS = 5_000;
const PREFETCH_CONCURRENCY = 2;
const SINGLE_PREFETCH_TIMEOUT_MS = 8_000;
const PREFETCH_WARM_TTL_MS = 4 * 60_000;
const RUNNING_REPREFETCH_MIN_INTERVAL_MS = 45_000;
const MAX_PREFETCH_WIFI = 8;
const MAX_PREFETCH_CELLULAR = 4;

export interface PrefetchCandidate {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly key: string;
  readonly priority: number;
  readonly isRunning: boolean;
  readonly fingerprint: string;
  readonly sortTimestampMs: number;
}

export interface PrefetchHistoryEntry {
  readonly fingerprint: string;
  readonly prefetchedAtMs: number;
}

function threadPrefetchFingerprint(thread: EnvironmentThreadShell): string {
  return [
    thread.updatedAt ?? "",
    thread.latestRun?.runId ?? "",
    thread.latestRun?.status ?? "",
    thread.latestRun?.completedAt ?? "",
    thread.hasPendingApprovals ? "1" : "0",
    thread.hasPendingUserInput ? "1" : "0",
    thread.pendingSubagentRequest ?? "",
    thread.runtime?.status ?? "",
  ].join("|");
}

function classifyPrefetchCandidate(
  thread: EnvironmentThreadShell,
  nowIso: string,
): {
  readonly priority: number;
  readonly isRunning: boolean;
  readonly sortTimestampMs: number;
} | null {
  if (thread.archivedAt !== null || isProviderNativeSubagentThread(thread.source)) {
    return null;
  }
  const isRunning = threadRuntimeIsActive(thread.runtime);
  const isParked =
    thread.settledOverride === "settled" || effectiveSnoozed(thread, { now: nowIso });
  if (isParked && !isRunning) {
    return null;
  }

  const parseMs = (iso: string | null | undefined) => {
    const ms = iso ? Date.parse(iso) : Number.NaN;
    return Number.isFinite(ms) ? ms : 0;
  };

  if (
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    thread.pendingSubagentRequest !== null
  ) {
    return {
      priority: 0,
      isRunning,
      sortTimestampMs: parseMs(thread.updatedAt ?? thread.createdAt),
    };
  }
  if (!isRunning) {
    if (
      (thread.latestRun?.status === "failed" && hasUnseenRunFailure(thread)) ||
      threadHasUnseenCompletion(thread)
    ) {
      return {
        priority: 1,
        isRunning: false,
        sortTimestampMs: parseMs(
          thread.latestRun?.completedAt ?? thread.updatedAt ?? thread.createdAt,
        ),
      };
    }
  }
  if (isRunning) {
    return {
      priority: 2,
      isRunning: true,
      sortTimestampMs: parseMs(thread.updatedAt ?? thread.createdAt),
    };
  }
  return {
    priority: 3,
    isRunning: false,
    sortTimestampMs: parseMs(thread.updatedAt ?? thread.createdAt),
  };
}

export function selectThreadsToPrefetch(input: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly isEnvironmentLive: (environmentId: EnvironmentId) => boolean;
  readonly isPendingCreation?: (thread: EnvironmentThreadShell) => boolean;
  readonly history: ReadonlyMap<string, PrefetchHistoryEntry>;
  readonly inFlightKeys?: ReadonlySet<string>;
  readonly nowMs: number;
  readonly budget: number;
}): ReadonlyArray<PrefetchCandidate> {
  if (input.budget <= 0) return [];
  const nowIso = new Date(input.nowMs).toISOString();
  const ranked: PrefetchCandidate[] = [];

  for (const thread of input.threads) {
    if (!input.isEnvironmentLive(thread.environmentId)) continue;
    if (input.isPendingCreation?.(thread)) continue;

    const classification = classifyPrefetchCandidate(thread, nowIso);
    if (!classification) continue;

    const key = scopedThreadKey(thread.environmentId, thread.id);
    if (input.inFlightKeys?.has(key)) continue;
    const fingerprint = threadPrefetchFingerprint(thread);
    const previous = input.history.get(key);
    if (previous !== undefined) {
      const ageMs = input.nowMs - previous.prefetchedAtMs;
      if (classification.isRunning) {
        if (ageMs < RUNNING_REPREFETCH_MIN_INTERVAL_MS) continue;
      } else if (previous.fingerprint === fingerprint && ageMs < PREFETCH_WARM_TTL_MS) {
        continue;
      }
    }

    ranked.push({
      environmentId: thread.environmentId,
      threadId: thread.id,
      key,
      priority: classification.priority,
      isRunning: classification.isRunning,
      fingerprint,
      sortTimestampMs: classification.sortTimestampMs,
    });
  }

  ranked.sort((left, right) => {
    if (left.priority !== right.priority) return left.priority - right.priority;
    if (left.sortTimestampMs !== right.sortTimestampMs) {
      return right.sortTimestampMs - left.sortTimestampMs;
    }
    return left.key.localeCompare(right.key);
  });

  return ranked.slice(0, input.budget);
}

/** Entries past every throttle window no longer gate anything, so they are dropped. */
export function prunePrefetchHistory(history: Map<string, PrefetchHistoryEntry>, nowMs: number) {
  for (const [key, entry] of history) {
    if (nowMs - entry.prefetchedAtMs >= PREFETCH_WARM_TTL_MS) history.delete(key);
  }
}

// Shell pushes do not change the thread list when an environment only flips to live
// (reconnect with no deltas), so the live set is watched on its own.
const liveEnvironmentsKeyAtom = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  const live: string[] = [];
  for (const environmentId of enabledEnvironmentIds(catalog)) {
    if (get(environmentShell.statusAtom(environmentId)) === "live") live.push(environmentId);
  }
  return live.sort().join(",");
}).pipe(Atom.withLabel("mobile-thread-prefetch-live-environments"));

async function resolvePrefetchBudget(): Promise<number> {
  try {
    const state = await Network.getNetworkStateAsync();
    if (state.isConnected === false) return 0;
    if (
      state.type === Network.NetworkStateType.WIFI ||
      state.type === Network.NetworkStateType.ETHERNET
    ) {
      return MAX_PREFETCH_WIFI;
    }
    return MAX_PREFETCH_CELLULAR;
  } catch {
    return MAX_PREFETCH_CELLULAR;
  }
}

/**
 * Quietly pre-warms high-priority threads (unread completed/attention first, then in-progress)
 * into client-runtime's 5-minute warm resume cache and SQLite store so opening them feels instant.
 */
export function installThreadPrefetch(): () => void {
  let disposed = false;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let firstScheduledAtMs: number | null = null;
  let runGeneration = 0;
  const history = new Map<string, PrefetchHistoryEntry>();
  const inFlightKeys = new Set<string>();
  const activeCleanups = new Set<() => void>();

  const cancelActive = () => {
    runGeneration += 1;
    firstScheduledAtMs = null;
    if (settleTimer !== null) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
    for (const cleanup of activeCleanups) {
      cleanup();
    }
    activeCleanups.clear();
  };

  const warmOne = (candidate: PrefetchCandidate, generation: number): Promise<void> =>
    new Promise((resolve) => {
      if (disposed || generation !== runGeneration || AppState.currentState !== "active") {
        resolve();
        return;
      }
      const atom = environmentThreads.stateAtom(candidate.environmentId, candidate.threadId);
      inFlightKeys.add(candidate.key);
      let finished = false;
      let timeout: ReturnType<typeof setTimeout> | null = null;
      let unsubscribe: (() => void) | null = null;
      let release: (() => void) | null = null;

      // Failures and timeouts are recorded too, so a thread that cannot load is not retried on
      // every shell push; a cancel (background, offline, dispose) is not an attempt.
      const finish = (recordHistory: boolean) => {
        if (finished) return;
        finished = true;
        inFlightKeys.delete(candidate.key);
        if (timeout !== null) {
          clearTimeout(timeout);
          timeout = null;
        }
        unsubscribe?.();
        unsubscribe = null;
        release?.();
        release = null;
        activeCleanups.delete(abort);
        if (recordHistory) {
          history.set(candidate.key, {
            fingerprint: candidate.fingerprint,
            prefetchedAtMs: Date.now(),
          });
        }
        resolve();
      };

      const abort = () => finish(false);
      activeCleanups.add(abort);

      const inspect = () => {
        const result = appAtomRegistry.get(atom);
        if (!AsyncResult.isSuccess(result)) return;
        const value = result.value;
        if (value.status === "live" || value.status === "deleted" || Option.isSome(value.error)) {
          finish(true);
        }
      };

      try {
        release = appAtomRegistry.mount(atom);
        unsubscribe = appAtomRegistry.subscribe(atom, inspect);
        timeout = setTimeout(() => finish(true), SINGLE_PREFETCH_TIMEOUT_MS);
        inspect();
      } catch {
        finish(true);
      }
    });

  const runPrefetchPass = async (generation: number) => {
    if (disposed || generation !== runGeneration || AppState.currentState !== "active") {
      return;
    }
    const budget = await resolvePrefetchBudget();
    if (
      budget <= 0 ||
      disposed ||
      generation !== runGeneration ||
      AppState.currentState !== "active"
    ) {
      return;
    }

    const nowMs = Date.now();
    prunePrefetchHistory(history, nowMs);
    const threads = appAtomRegistry.get(environmentThreadShells.threadShellsAtom);
    const queuedByKey = appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom);
    const outcomes = appAtomRegistry.get(pendingThreadCreationOutcomesAtom);
    const liveCache = new Map<EnvironmentId, boolean>();
    const isEnvironmentLive = (environmentId: EnvironmentId) => {
      let live = liveCache.get(environmentId);
      if (live === undefined) {
        live =
          appAtomRegistry.get(environmentShell.stateValueAtom(environmentId)).status === "live";
        liveCache.set(environmentId, live);
      }
      return live;
    };

    const candidates = selectThreadsToPrefetch({
      threads,
      isEnvironmentLive,
      isPendingCreation: (thread) =>
        selectThreadCreationDetail({
          threadRef: { environmentId: thread.environmentId, threadId: thread.id },
          threadKey: scopedThreadKey(thread.environmentId, thread.id),
          queuedMessagesByThreadKey: queuedByKey,
          outcomes,
        }).detailRef === null,
      history,
      inFlightKeys,
      nowMs,
      budget,
    });

    if (candidates.length === 0) return;

    let cursor = 0;
    const worker = async () => {
      while (cursor < candidates.length) {
        if (disposed || generation !== runGeneration || AppState.currentState !== "active") return;
        const next = candidates[cursor++];
        if (!next) return;
        await warmOne(next, generation);
      }
    };

    const workers = Array.from({ length: Math.min(PREFETCH_CONCURRENCY, candidates.length) }, () =>
      worker(),
    );
    await Promise.all(workers);
  };

  const schedule = () => {
    if (disposed || AppState.currentState !== "active") return;
    const nowMs = Date.now();
    firstScheduledAtMs ??= nowMs;
    if (settleTimer !== null) clearTimeout(settleTimer);
    const delayMs = Math.max(
      0,
      Math.min(PREFETCH_SETTLE_DELAY_MS, firstScheduledAtMs + PREFETCH_MAX_WAIT_MS - nowMs),
    );
    settleTimer = setTimeout(() => {
      settleTimer = null;
      firstScheduledAtMs = null;
      if (disposed || AppState.currentState !== "active") return;
      const generation = ++runGeneration;
      void runPrefetchPass(generation);
    }, delayMs);
  };

  const unsubShells = appAtomRegistry.subscribe(environmentThreadShells.threadShellsAtom, schedule);
  const unsubLiveEnvironments = appAtomRegistry.subscribe(liveEnvironmentsKeyAtom, schedule);
  const networkSubscription = Network.addNetworkStateListener((state) => {
    if (state.isConnected === false) {
      cancelActive();
    } else {
      schedule();
    }
  });
  const appStateSubscription = AppState.addEventListener("change", (nextState) => {
    if (nextState === "active") {
      schedule();
    } else {
      cancelActive();
    }
  });
  const memorySubscription = AppState.addEventListener("memoryWarning", () => {
    cancelActive();
    history.clear();
  });

  schedule();

  return () => {
    disposed = true;
    cancelActive();
    history.clear();
    unsubShells();
    unsubLiveEnvironments();
    networkSubscription.remove();
    appStateSubscription.remove();
    memorySubscription.remove();
  };
}
