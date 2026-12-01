import type { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const {
  mockAtomValues,
  mockStart,
  mockGetInstances,
  mockDismissEnded,
  THREAD_SHELLS_ATOM,
  PROJECTS_ATOM,
  PREFERENCES_ATOM,
  envStateAtom,
} = vi.hoisted(() => {
  const envStateAtoms = new Map<string, symbol>();
  return {
    mockAtomValues: new Map<unknown, unknown>(),
    mockStart: vi.fn(),
    mockGetInstances: vi.fn(() => []),
    mockDismissEnded: vi.fn(),
    THREAD_SHELLS_ATOM: Symbol("threadShellsAtom"),
    PROJECTS_ATOM: Symbol("projectsAtom"),
    PREFERENCES_ATOM: Symbol("mobilePreferencesAtom"),
    envStateAtom: (envId: string) => {
      let sym = envStateAtoms.get(envId);
      if (!sym) {
        sym = Symbol(`envState:${envId}`);
        envStateAtoms.set(envId, sym);
      }
      return sym;
    },
  };
});

vi.mock("react-native", () => ({
  AppState: {
    currentState: "active",
    addEventListener: vi.fn(() => ({ remove: vi.fn() })),
  },
  Platform: { OS: "ios" },
}));

vi.mock("gt-react-native", () => ({
  msg: (value: string) => value,
}));

vi.mock("../../i18n/messages", () => ({
  m: (value: string) => value,
}));

vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: {
    get: (atom: unknown) => mockAtomValues.get(atom),
    subscribe: vi.fn(() => () => {}),
  },
}));

vi.mock("../../state/threads", () => ({
  environmentThreadShells: { threadShellsAtom: THREAD_SHELLS_ATOM },
}));

vi.mock("../../state/projects", () => ({
  environmentProjects: { projectsAtom: PROJECTS_ATOM },
}));

vi.mock("../../state/shell", () => ({
  environmentShell: {
    stateValueAtom: (envId: string) => envStateAtom(envId),
  },
}));

vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: PREFERENCES_ATOM,
}));

vi.mock("./agentLiveActivity", () => ({
  dismissEndedAgentLiveActivities: mockDismissEnded,
  getAgentLiveActivities: mockGetInstances,
  startAgentLiveActivity: mockStart,
}));

vi.mock("./remoteRegistration", () => ({
  setLocalActiveLiveActivityChecker: vi.fn(),
}));

import {
  collectLocalActiveLiveActivitySnapshot,
  hasLocalActiveLiveActivityTasks,
} from "./localLiveActivitySync";

const NOW_ISO = "2026-12-01T08:00:00.000Z";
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
    updatedAt: "2026-12-01T07:50:00.000Z",
    archivedAt: null,
    lastVisitedAt: "2026-12-01T07:40:00.000Z",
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

describe("collectLocalActiveLiveActivitySnapshot", () => {
  beforeEach(() => {
    mockAtomValues.clear();
    mockAtomValues.set(PROJECTS_ATOM, [{ environmentId: "env-1", id: "proj-1", title: "T4 Code" }]);
    mockAtomValues.set(envStateAtom("env-1"), { status: "live" });
  });

  it("ranks unread completed threads ahead of running threads and excludes read/idle/settled/snoozed threads", () => {
    mockAtomValues.set(THREAD_SHELLS_ATOM, [
      makeThread({
        id: "running-thread",
        title: "Still working",
        runtime: { status: "running" } as EnvironmentThreadShell["runtime"],
        updatedAt: "2026-12-01T07:59:00.000Z",
      }),
      makeThread({
        id: "unread-done",
        title: "Just finished",
        lastVisitedAt: "2026-12-01T07:40:00.000Z",
        latestRun: {
          runId: "run-1" as RunId,
          status: "completed",
          completedAt: "2026-12-01T07:55:00.000Z",
        } as EnvironmentThreadShell["latestRun"],
      }),
      makeThread({
        id: "already-read-done",
        title: "Already viewed",
        lastVisitedAt: "2026-12-01T07:58:00.000Z",
        latestRun: {
          runId: "run-2" as RunId,
          status: "completed",
          completedAt: "2026-12-01T07:55:00.000Z",
        } as EnvironmentThreadShell["latestRun"],
      }),
      makeThread({
        id: "settled-unread",
        title: "Settled",
        settledOverride: "settled",
        lastVisitedAt: "2026-12-01T07:40:00.000Z",
        latestRun: {
          runId: "run-3" as RunId,
          status: "completed",
          completedAt: "2026-12-01T07:55:00.000Z",
        } as EnvironmentThreadShell["latestRun"],
      }),
      makeThread({
        id: "snoozed-unread",
        title: "Snoozed",
        snoozedUntil: "2026-12-01T09:00:00.000Z",
        lastVisitedAt: "2026-12-01T07:40:00.000Z",
        latestRun: {
          runId: "run-4" as RunId,
          status: "completed",
          completedAt: "2026-12-01T07:55:00.000Z",
        } as EnvironmentThreadShell["latestRun"],
      }),
      makeThread({
        id: "idle-thread",
        title: "Idle",
      }),
    ]);

    const snapshot = collectLocalActiveLiveActivitySnapshot(NOW_MS);
    expect(snapshot.rows.map((row) => [row.threadId, row.phase, row.deepLink])).toEqual([
      ["unread-done", "completed", "/threads/env-1/unread-done"],
      ["running-thread", "running", "/threads/env-1/running-thread"],
    ]);
    expect(snapshot.totalActiveCount).toBe(1);
    expect(snapshot.totalDisplayCount).toBe(2);
    expect(hasLocalActiveLiveActivityTasks()).toBe(true);
  });

  it("keeps the Live Activity alive when only unread completed threads exist and clears once viewed", () => {
    mockAtomValues.set(THREAD_SHELLS_ATOM, [
      makeThread({
        id: "unread-done",
        title: "Done task",
        lastVisitedAt: "2026-12-01T07:40:00.000Z",
        latestRun: {
          runId: "run-1" as RunId,
          status: "completed",
          completedAt: "2026-12-01T07:55:00.000Z",
        } as EnvironmentThreadShell["latestRun"],
      }),
    ]);

    const beforeVisit = collectLocalActiveLiveActivitySnapshot(NOW_MS);
    expect(beforeVisit.rows.map((row) => [row.threadId, row.phase])).toEqual([
      ["unread-done", "completed"],
    ]);
    expect(beforeVisit.totalActiveCount).toBe(0);
    expect(beforeVisit.totalDisplayCount).toBe(1);
    expect(hasLocalActiveLiveActivityTasks()).toBe(true);

    // Once visited, nothing remains to display.
    mockAtomValues.set(THREAD_SHELLS_ATOM, [
      makeThread({
        id: "unread-done",
        title: "Done task",
        lastVisitedAt: "2026-12-01T07:59:00.000Z",
        latestRun: {
          runId: "run-1" as RunId,
          status: "completed",
          completedAt: "2026-12-01T07:55:00.000Z",
        } as EnvironmentThreadShell["latestRun"],
      }),
    ]);

    const afterVisit = collectLocalActiveLiveActivitySnapshot(NOW_MS);
    expect(afterVisit.rows).toEqual([]);
    expect(afterVisit.totalDisplayCount).toBe(0);
    expect(hasLocalActiveLiveActivityTasks()).toBe(false);
  });
});
