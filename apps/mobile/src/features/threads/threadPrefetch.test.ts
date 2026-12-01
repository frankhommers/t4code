import type { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => {
  const values = new Map<unknown, unknown>();
  const listeners = new Map<unknown, Set<() => void>>();
  const networkListeners = new Set<(state: { isConnected: boolean }) => void>();
  const mounts: unknown[] = [];
  const threadAtoms = new Map<string, symbol>();
  let initialResult: unknown;
  const unresolvedThread = (atom: unknown) =>
    [...threadAtoms.values()].includes(atom as symbol) ? initialResult : undefined;
  const setInitialResult = (value: unknown) => {
    initialResult = value;
  };
  return {
    values,
    listeners,
    networkListeners,
    mounts,
    threadAtoms,
    unresolvedThread,
    setInitialResult,
  };
});

vi.mock("react-native", () => ({
  AppState: {
    currentState: "active",
    addEventListener: vi.fn(() => ({ remove: vi.fn() })),
  },
}));

vi.mock("expo-network", () => ({
  NetworkStateType: { WIFI: "WIFI", ETHERNET: "ETHERNET", CELLULAR: "CELLULAR" },
  getNetworkStateAsync: vi.fn(async () => ({ isConnected: true, type: "WIFI" })),
  addNetworkStateListener: vi.fn((listener: (state: { isConnected: boolean }) => void) => {
    harness.networkListeners.add(listener);
    return { remove: () => harness.networkListeners.delete(listener) };
  }),
}));

vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: {
    get: vi.fn((atom: unknown) =>
      harness.values.has(atom) ? harness.values.get(atom) : harness.unresolvedThread(atom),
    ),
    mount: vi.fn((atom: unknown) => {
      harness.mounts.push(atom);
      return () => {};
    }),
    subscribe: vi.fn((atom: unknown, listener: () => void) => {
      let set = harness.listeners.get(atom);
      if (!set) {
        set = new Set();
        harness.listeners.set(atom, set);
      }
      set.add(listener);
      return () => set.delete(listener);
    }),
  },
}));

vi.mock("../../state/threads", () => ({
  environmentThreadShells: { threadShellsAtom: Symbol.for("shells") },
  environmentThreads: {
    stateAtom: vi.fn((environmentId: string, threadId: string) => {
      const key = `${environmentId}:${threadId}`;
      let atom = harness.threadAtoms.get(key);
      if (!atom) {
        atom = Symbol(key);
        harness.threadAtoms.set(key, atom);
      }
      return atom;
    }),
  },
}));

vi.mock("../../state/shell", () => ({
  environmentShell: {
    stateValueAtom: vi.fn((environmentId: string) => Symbol.for(`shell:${environmentId}`)),
    statusAtom: vi.fn((environmentId: string) => Symbol.for(`status:${environmentId}`)),
  },
}));

vi.mock("../../connection/catalog", () => ({
  environmentCatalog: { catalogValueAtom: Symbol.for("catalog") },
}));

vi.mock("../../state/thread-outbox", () => ({
  threadOutboxManager: { queuedMessagesByThreadKeyAtom: Symbol.for("outbox") },
}));

vi.mock("../../state/pending-thread-creation", () => ({
  pendingThreadCreationOutcomesAtom: Symbol.for("outcomes"),
  selectThreadCreationDetail: () => ({ detailRef: {} }),
}));

import {
  installThreadPrefetch,
  prunePrefetchHistory,
  selectThreadsToPrefetch,
  type PrefetchHistoryEntry,
} from "./threadPrefetch";

const NOW_ISO = "2026-12-01T09:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);

function makeThread(
  overrides: Omit<Partial<EnvironmentThreadShell>, "id"> & { readonly id: string },
): EnvironmentThreadShell {
  return {
    environmentId: "env-1" as EnvironmentId,
    projectId: "proj-1" as ProjectId,
    title: overrides.id,
    modelSelection: { provider: "codex", model: "gpt-6.2-astra" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdAt: "2026-12-01T07:00:00.000Z",
    updatedAt: "2026-12-01T08:50:00.000Z",
    archivedAt: null,
    lastVisitedAt: "2026-12-01T08:40:00.000Z",
    latestRun: null,
    runtime: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    pendingGuestMessageCount: 0,
    settledOverride: null,
    snoozedUntil: null,
    source: {
      lineage: { relationshipToParent: null },
      creationSource: "user",
    },
    lineage: { relationshipToParent: null },
    ...overrides,
    id: overrides.id as ThreadId,
  } as unknown as EnvironmentThreadShell;
}

describe("selectThreadsToPrefetch", () => {
  it("prioritizes attention > unread completed > running > recent active and respects budget", () => {
    const threads = [
      makeThread({ id: "recent-idle", updatedAt: "2026-12-01T08:59:00.000Z" }),
      makeThread({
        id: "running-1",
        runtime: { status: "running" } as EnvironmentThreadShell["runtime"],
        updatedAt: "2026-12-01T08:58:00.000Z",
      }),
      makeThread({
        id: "unread-done",
        lastVisitedAt: "2026-12-01T08:30:00.000Z",
        latestRun: {
          runId: "run-1" as RunId,
          status: "completed",
          completedAt: "2026-12-01T08:55:00.000Z",
        } as EnvironmentThreadShell["latestRun"],
      }),
      makeThread({
        id: "needs-approval",
        hasPendingApprovals: true,
        updatedAt: "2026-12-01T08:51:00.000Z",
      }),
      makeThread({
        id: "settled-thread",
        settledOverride: "settled",
        updatedAt: "2026-12-01T08:59:30.000Z",
      }),
      makeThread({
        id: "archived-thread",
        archivedAt: "2026-12-01T08:59:30.000Z",
      }),
    ];

    const selected = selectThreadsToPrefetch({
      threads,
      isEnvironmentLive: () => true,
      history: new Map(),
      nowMs: NOW_MS,
      budget: 3,
    });

    expect(selected.map((c) => c.threadId)).toEqual(["needs-approval", "unread-done", "running-1"]);
  });

  it("skips already-warm unchanged completed threads and throttles running re-prefetches", () => {
    const doneThread = makeThread({
      id: "unread-done",
      lastVisitedAt: "2026-12-01T08:30:00.000Z",
      latestRun: {
        runId: "run-1" as RunId,
        status: "completed",
        completedAt: "2026-12-01T08:55:00.000Z",
      } as EnvironmentThreadShell["latestRun"],
    });
    const runningThread = makeThread({
      id: "running-1",
      runtime: { status: "running" } as EnvironmentThreadShell["runtime"],
      updatedAt: "2026-12-01T08:59:00.000Z",
    });

    const firstPass = selectThreadsToPrefetch({
      threads: [doneThread, runningThread],
      isEnvironmentLive: () => true,
      history: new Map(),
      nowMs: NOW_MS,
      budget: 8,
    });
    expect(firstPass.map((c) => c.threadId)).toEqual(["unread-done", "running-1"]);

    const history = new Map<string, PrefetchHistoryEntry>(
      firstPass.map((c) => [c.key, { fingerprint: c.fingerprint, prefetchedAtMs: NOW_MS }]),
    );

    // 10s later: both skipped even if running thread updatedAt ticked.
    const tenSecondsLater = selectThreadsToPrefetch({
      threads: [
        doneThread,
        makeThread({
          id: "running-1",
          runtime: { status: "running" } as EnvironmentThreadShell["runtime"],
          updatedAt: "2026-12-01T09:00:10.000Z",
        }),
      ],
      isEnvironmentLive: () => true,
      history,
      nowMs: NOW_MS + 10_000,
      budget: 8,
    });
    expect(tenSecondsLater).toEqual([]);

    // 50s later: running thread becomes eligible again, unchanged done thread stays skipped.
    const fiftySecondsLater = selectThreadsToPrefetch({
      threads: [
        doneThread,
        makeThread({
          id: "running-1",
          runtime: { status: "running" } as EnvironmentThreadShell["runtime"],
          updatedAt: "2026-12-01T09:00:50.000Z",
        }),
      ],
      isEnvironmentLive: () => true,
      history,
      nowMs: NOW_MS + 50_000,
      budget: 8,
    });
    expect(fiftySecondsLater.map((c) => c.threadId)).toEqual(["running-1"]);
  });
});

describe("prunePrefetchHistory", () => {
  it("drops entries that no longer gate any re-prefetch", () => {
    const history = new Map<string, PrefetchHistoryEntry>([
      ["fresh", { fingerprint: "a", prefetchedAtMs: NOW_MS - 60_000 }],
      ["expired", { fingerprint: "b", prefetchedAtMs: NOW_MS - 4 * 60_000 }],
    ]);
    prunePrefetchHistory(history, NOW_MS);
    expect([...history.keys()]).toEqual(["fresh"]);
  });
});

describe("installThreadPrefetch", () => {
  const SHELLS = Symbol.for("shells");
  const SHELL_STATE = Symbol.for("shell:env-1");
  let dispose: (() => void) | null = null;

  const notify = (atom: unknown) => {
    for (const listener of harness.listeners.get(atom) ?? []) listener();
  };
  const liveEnvironmentsAtom = () =>
    [...harness.listeners.keys()].find(
      (atom) => atom !== SHELLS && typeof atom === "object" && atom !== null,
    );
  const setEnvironmentLive = (live: boolean) =>
    harness.values.set(SHELL_STATE, { status: live ? "live" : "cached" });
  const threadAtom = (id: string) => harness.threadAtoms.get(`env-1:${id}`);
  const mountCount = (id: string) =>
    harness.mounts.filter((atom) => atom === threadAtom(id)).length;
  const resolveThread = (id: string) => {
    harness.values.set(
      threadAtom(id),
      AsyncResult.success({ status: "live", error: Option.none() }),
    );
    notify(threadAtom(id));
  };

  beforeEach(() => {
    harness.setInitialResult(AsyncResult.initial(true));
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
    harness.values.clear();
    harness.listeners.clear();
    harness.networkListeners.clear();
    harness.mounts.length = 0;
    harness.threadAtoms.clear();
    harness.values.set(SHELLS, [makeThread({ id: "t1" })]);
    harness.values.set(Symbol.for("outbox"), new Map());
    harness.values.set(Symbol.for("outcomes"), new Map());
  });

  afterEach(() => {
    dispose?.();
    dispose = null;
    vi.useRealTimers();
  });

  it("runs a pass when an environment turns live without a thread list change", async () => {
    setEnvironmentLive(false);
    dispose = installThreadPrefetch();
    await vi.advanceTimersByTimeAsync(1_300);
    expect(harness.mounts).toEqual([]);

    setEnvironmentLive(true);
    notify(liveEnvironmentsAtom());
    await vi.advanceTimersByTimeAsync(1_300);
    expect(mountCount("t1")).toBe(1);
  });

  it("cancels on offline without recording, then retries when back online", async () => {
    setEnvironmentLive(true);
    dispose = installThreadPrefetch();
    await vi.advanceTimersByTimeAsync(1_300);
    expect(mountCount("t1")).toBe(1);

    for (const listener of harness.networkListeners) listener({ isConnected: false });
    for (const listener of harness.networkListeners) listener({ isConnected: true });
    await vi.advanceTimersByTimeAsync(1_300);
    expect(mountCount("t1")).toBe(2);
  });

  it("does not retry a thread that timed out on every shell push", async () => {
    setEnvironmentLive(true);
    dispose = installThreadPrefetch();
    await vi.advanceTimersByTimeAsync(1_300 + 8_000);
    expect(mountCount("t1")).toBe(1);

    notify(SHELLS);
    await vi.advanceTimersByTimeAsync(1_300);
    expect(mountCount("t1")).toBe(1);
  });

  it("does not mount an in-flight thread twice across overlapping passes", async () => {
    setEnvironmentLive(true);
    dispose = installThreadPrefetch();
    await vi.advanceTimersByTimeAsync(1_300);
    notify(SHELLS);
    await vi.advanceTimersByTimeAsync(1_300);
    expect(mountCount("t1")).toBe(1);

    resolveThread("t1");
    notify(SHELLS);
    await vi.advanceTimersByTimeAsync(1_300);
    expect(mountCount("t1")).toBe(1);
  });

  it("still runs while shell pushes arrive faster than the settle delay", async () => {
    setEnvironmentLive(true);
    dispose = installThreadPrefetch();
    for (let elapsed = 0; elapsed < 5_000; elapsed += 500) {
      notify(SHELLS);
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(mountCount("t1")).toBe(1);
  });
});
