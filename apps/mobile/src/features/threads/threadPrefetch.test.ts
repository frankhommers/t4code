import type { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  AppState: {
    currentState: "active",
    addEventListener: vi.fn(() => ({ remove: vi.fn() })),
  },
}));

vi.mock("expo-network", () => ({
  NetworkStateType: { WIFI: "WIFI", ETHERNET: "ETHERNET", CELLULAR: "CELLULAR" },
  getNetworkStateAsync: vi.fn(async () => ({ isConnected: true, type: "WIFI" })),
}));

vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: {
    get: vi.fn(),
    mount: vi.fn(() => () => {}),
    subscribe: vi.fn(() => () => {}),
  },
}));

vi.mock("../../state/threads", () => ({
  environmentThreadShells: { threadShellsAtom: Symbol("shells") },
  environmentThreads: { stateAtom: vi.fn() },
}));

vi.mock("../../state/shell", () => ({
  environmentShell: { stateValueAtom: vi.fn() },
}));

vi.mock("../../state/thread-outbox", () => ({
  threadOutboxManager: { queuedMessagesByThreadKeyAtom: Symbol("outbox") },
}));

vi.mock("../../state/pending-thread-creation", () => ({
  pendingThreadCreationOutcomesAtom: Symbol("outcomes"),
  selectThreadCreationDetail: () => ({ detailRef: {} }),
}));

import { selectThreadsToPrefetch, type PrefetchHistoryEntry } from "./threadPrefetch";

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
