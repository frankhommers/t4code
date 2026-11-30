import {
  EnvironmentId,
  PositiveInt,
  type T4ActiveWait,
  T4ExternalWatchId,
  T4ThreadTaskId,
  ThreadId,
} from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ThreadActiveWaitsMap } from "@t3tools/client-runtime/t4/active-waits";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

const environmentId = EnvironmentId.make("env-1");

type MockEnvironment = {
  readonly environmentId: string;
  readonly isEnabled: boolean;
  readonly connectionState: string;
};
type MockServerConfig = {
  readonly environment: { readonly capabilities: { readonly activeWaits?: boolean } };
};
type MockSessionState = AsyncResult.AsyncResult<{ readonly hasReadScope: boolean }, never>;

const harness = vi.hoisted(() => ({
  waits: null as unknown as Atom.Writable<AsyncResult.AsyncResult<ThreadActiveWaitsMap, never>>,
  environments: null as unknown as Atom.Writable<ReadonlyArray<MockEnvironment>>,
  configs: null as unknown as Atom.Writable<ReadonlyMap<string, MockServerConfig>>,
  session: null as unknown as Atom.Writable<MockSessionState>,
}));

vi.mock("../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("@t3tools/client-runtime/t4/active-waits", async (importOriginal) => {
  const original = await importOriginal<typeof import("@t3tools/client-runtime/t4/active-waits")>();
  const { AsyncResult: Result, Atom: Atoms } = await import("effect/reactivity");
  harness.waits = Atoms.make<AsyncResult.AsyncResult<ThreadActiveWaitsMap, never>>(
    Result.success(original.EMPTY_THREAD_WAITS_MAP),
  );
  return {
    ...original,
    createActiveWaitsEnvironmentAtoms: () => ({
      subscribe: () => harness.waits,
      unwatch: {},
    }),
  };
});
vi.mock("./workspace", async () => {
  const { Atom: Atoms } = await import("effect/reactivity");
  harness.environments = Atoms.make<ReadonlyArray<MockEnvironment>>([
    { environmentId: "env-1", isEnabled: true, connectionState: "connected" },
  ]);
  return {
    workspaceConnections: {
      environmentsAtom: harness.environments,
    },
  };
});
vi.mock("./server", async () => {
  const { Atom: Atoms } = await import("effect/reactivity");
  harness.configs = Atoms.make<ReadonlyMap<string, MockServerConfig>>(
    new Map([["env-1", { environment: { capabilities: { activeWaits: true } } }]]),
  );
  return {
    environmentServerConfigsAtom: harness.configs,
  };
});
vi.mock("./session", async () => {
  const { Atom: Atoms, AsyncResult: Result } = await import("effect/reactivity");
  harness.session = Atoms.make<MockSessionState>(Result.success({ hasReadScope: true }));
  return {
    environmentSession: { sessionStateAtom: () => harness.session },
    sessionHasScope: (state: MockSessionState) =>
      AsyncResult.getOrElse(state, () => ({ hasReadScope: false })).hasReadScope,
  };
});

import {
  activeWaitsBadgeKey,
  parseActiveWaitsBadgeKey,
  threadActiveWaitsAtom,
  threadActiveWaitsBadgeKeyAtom,
} from "./activeWaits";
import {
  applyActiveWaitEventForEnvironment,
  formatActiveWaitBadge,
  summarizeThreadActiveWaits,
} from "@t3tools/client-runtime/t4/active-waits";

const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");
const at = "2026-12-01T10:00:00.000Z";

const peer = (
  subscriberThreadId: ThreadId,
  id: string,
  status: "running" | "blocked" = "running",
) =>
  ({
    kind: "peer_thread",
    id: T4ThreadTaskId.make(id),
    subscriberThreadId,
    targetThreadId: ThreadId.make(`target-${id}`),
    targetTitle: `Target ${id}`,
    round: PositiveInt.make(1),
    status,
    resumeHint: null,
    createdAt: at,
    updatedAt: at,
  }) satisfies T4ActiveWait;

const ci = (subscriberThreadId: ThreadId, id: string) =>
  ({
    kind: "ci_run",
    id: T4ExternalWatchId.make(id),
    subscriberThreadId,
    repository: "acme/app",
    runId: PositiveInt.make(42),
    runUrl: null,
    workflowName: "Release",
    status: "in_progress",
    resumeHint: null,
    createdAt: at,
    updatedAt: at,
  }) satisfies T4ActiveWait;

const keyA = scopedThreadKey({ environmentId, threadId: threadA });
const keyB = scopedThreadKey({ environmentId, threadId: threadB });

describe("mobile active wait atoms", () => {
  it("keeps untouched rows' arrays and badge keys stable while another thread changes", () => {
    const registry = AtomRegistry.make();
    const releaseA = registry.mount(threadActiveWaitsAtom(keyA));
    const releaseBadgeA = registry.mount(threadActiveWaitsBadgeKeyAtom(keyA));
    const releaseBadgeB = registry.mount(threadActiveWaitsBadgeKeyAtom(keyB));
    const badgeChanges: Array<string | null> = [];
    const stopWatching = registry.subscribe(threadActiveWaitsBadgeKeyAtom(keyA), (value) =>
      badgeChanges.push(value),
    );

    let map = applyActiveWaitEventForEnvironment(new Map(), {
      type: "snapshot",
      waits: [peer(threadA, "1"), peer(threadB, "2")],
    });
    registry.set(harness.waits, AsyncResult.success(map));
    const firstA = registry.get(threadActiveWaitsAtom(keyA));
    expect(firstA).toHaveLength(1);
    expect(registry.get(threadActiveWaitsBadgeKeyAtom(keyA))).toBe("none:1:1:0");
    expect(registry.get(threadActiveWaitsBadgeKeyAtom(keyB))).toBe("none:1:1:0");

    map = applyActiveWaitEventForEnvironment(map, {
      type: "thread_updated",
      subscriberThreadId: threadB,
      waits: [peer(threadB, "2", "blocked"), ci(threadB, "3")],
    });
    registry.set(harness.waits, AsyncResult.success(map));
    expect(registry.get(threadActiveWaitsAtom(keyA))).toBe(firstA);
    expect(registry.get(threadActiveWaitsBadgeKeyAtom(keyB))).toBe("peer_blocked:2:1:1");

    map = applyActiveWaitEventForEnvironment(map, {
      type: "thread_updated",
      subscriberThreadId: threadA,
      waits: [],
    });
    registry.set(harness.waits, AsyncResult.success(map));
    expect(registry.get(threadActiveWaitsAtom(keyA))).toEqual([]);
    expect(badgeChanges).toEqual(["none:1:1:0", null]);

    stopWatching();
    releaseA();
    releaseBadgeA();
    releaseBadgeB();
  });

  it("round-trips badge keys into the same badge copy as the full summary", () => {
    const cases: ReadonlyArray<ReadonlyArray<T4ActiveWait>> = [
      [peer(threadA, "1")],
      [ci(threadA, "1")],
      [peer(threadA, "1", "blocked")],
      [peer(threadA, "1"), ci(threadA, "2")],
    ];
    for (const waits of cases) {
      const summary = summarizeThreadActiveWaits(waits);
      const parsed = parseActiveWaitsBadgeKey(activeWaitsBadgeKey(summary));
      expect(parsed).toMatchObject({ ...summary, primary: null });
      expect(formatActiveWaitBadge(parsed)).toBe(formatActiveWaitBadge(summary));
    }
  });

  it("gates waits when capability is off, environment is disconnected, or read scope is missing", () => {
    const registry = AtomRegistry.make();
    const releaseWaits = registry.mount(threadActiveWaitsAtom(keyA));
    const releaseBadge = registry.mount(threadActiveWaitsBadgeKeyAtom(keyA));
    const populated = applyActiveWaitEventForEnvironment(new Map(), {
      type: "snapshot",
      waits: [peer(threadA, "1")],
    });
    registry.set(harness.waits, AsyncResult.success(populated));
    expect(registry.get(threadActiveWaitsAtom(keyA))).toHaveLength(1);
    expect(registry.get(threadActiveWaitsBadgeKeyAtom(keyA))).toBe("none:1:1:0");

    registry.set(
      harness.configs,
      new Map([["env-1", { environment: { capabilities: { activeWaits: false } } }]]),
    );
    expect(registry.get(threadActiveWaitsAtom(keyA))).toEqual([]);
    expect(registry.get(threadActiveWaitsBadgeKeyAtom(keyA))).toBeNull();

    registry.set(
      harness.configs,
      new Map([["env-1", { environment: { capabilities: { activeWaits: true } } }]]),
    );
    registry.set(harness.environments, [
      { environmentId: "env-1", isEnabled: true, connectionState: "disconnected" },
    ]);
    expect(registry.get(threadActiveWaitsAtom(keyA))).toEqual([]);
    expect(registry.get(threadActiveWaitsBadgeKeyAtom(keyA))).toBeNull();

    registry.set(harness.environments, [
      { environmentId: "env-1", isEnabled: true, connectionState: "connected" },
    ]);
    registry.set(harness.session, AsyncResult.success({ hasReadScope: false }));
    expect(registry.get(threadActiveWaitsAtom(keyA))).toEqual([]);
    expect(registry.get(threadActiveWaitsBadgeKeyAtom(keyA))).toBeNull();

    registry.set(harness.session, AsyncResult.success({ hasReadScope: true }));
    expect(registry.get(threadActiveWaitsAtom(keyA))).toHaveLength(1);
    expect(registry.get(threadActiveWaitsBadgeKeyAtom(keyA))).toBe("none:1:1:0");

    releaseWaits();
    releaseBadge();
  });
});
