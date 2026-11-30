import {
  PositiveInt,
  type T4ActiveWait,
  type T4ActiveWaitEvent,
  T4ExternalWatchId,
  T4ThreadTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "@effect/vitest";

import {
  applyActiveWaitEventForEnvironment,
  EMPTY_THREAD_WAITS_MAP,
  formatActiveWaitBadge,
  formatActiveWaitTitle,
  summarizeThreadActiveWaits,
} from "./activeWaits.ts";

const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");
const at = "2026-12-01T10:00:00.000Z";

const peer = (
  subscriberThreadId: ThreadId,
  id: string,
  overrides: Partial<Extract<T4ActiveWait, { kind: "peer_thread" }>> = {},
): T4ActiveWait => ({
  kind: "peer_thread",
  id: T4ThreadTaskId.make(id),
  subscriberThreadId,
  targetThreadId: ThreadId.make(`target-${id}`),
  targetTitle: `Target ${id}`,
  round: PositiveInt.make(1),
  status: "running",
  resumeHint: null,
  createdAt: at,
  updatedAt: at,
  ...overrides,
});

const ci = (
  subscriberThreadId: ThreadId,
  id: string,
  overrides: Partial<Extract<T4ActiveWait, { kind: "ci_run" }>> = {},
): T4ActiveWait => ({
  kind: "ci_run",
  id: T4ExternalWatchId.make(id),
  subscriberThreadId,
  repository: "acme/app",
  runId: PositiveInt.make(42),
  runUrl: "https://github.com/acme/app/actions/runs/42",
  workflowName: "Release",
  status: "in_progress",
  resumeHint: null,
  createdAt: at,
  updatedAt: at,
  ...overrides,
});

describe("applyActiveWaitEventForEnvironment", () => {
  it("keeps untouched thread arrays and the map itself stable across snapshots", () => {
    const first = applyActiveWaitEventForEnvironment(EMPTY_THREAD_WAITS_MAP, {
      type: "snapshot",
      waits: [peer(threadA, "1"), ci(threadA, "2"), peer(threadB, "3")],
    });
    expect(first.get(threadA)).toHaveLength(2);
    expect(first.get(threadB)).toHaveLength(1);

    const same = applyActiveWaitEventForEnvironment(first, {
      type: "snapshot",
      waits: [peer(threadA, "1"), ci(threadA, "2"), peer(threadB, "3")],
    });
    expect(same).toBe(first);

    const changed = applyActiveWaitEventForEnvironment(first, {
      type: "snapshot",
      waits: [peer(threadA, "1"), ci(threadA, "2"), peer(threadB, "3", { status: "blocked" })],
    });
    expect(changed).not.toBe(first);
    expect(changed.get(threadA)).toBe(first.get(threadA));
    expect(changed.get(threadB)?.[0]).toMatchObject({ status: "blocked" });

    const removed = applyActiveWaitEventForEnvironment(changed, {
      type: "snapshot",
      waits: [peer(threadA, "1"), ci(threadA, "2")],
    });
    expect(removed.has(threadB)).toBe(false);
    expect(removed.get(threadA)).toBe(first.get(threadA));
  });

  it("applies thread updates without disturbing other threads and drops emptied threads", () => {
    const initial = applyActiveWaitEventForEnvironment(EMPTY_THREAD_WAITS_MAP, {
      type: "snapshot",
      waits: [peer(threadA, "1"), peer(threadB, "3")],
    });
    const unchanged = applyActiveWaitEventForEnvironment(initial, {
      type: "thread_updated",
      subscriberThreadId: threadA,
      waits: [peer(threadA, "1")],
    });
    expect(unchanged).toBe(initial);

    const updated = applyActiveWaitEventForEnvironment(initial, {
      type: "thread_updated",
      subscriberThreadId: threadA,
      waits: [peer(threadA, "1", { round: PositiveInt.make(2) })],
    });
    expect(updated.get(threadB)).toBe(initial.get(threadB));
    expect(updated.get(threadA)?.[0]).toMatchObject({ round: 2 });

    const cleared = applyActiveWaitEventForEnvironment(updated, {
      type: "thread_updated",
      subscriberThreadId: threadA,
      waits: [],
    });
    expect(cleared.has(threadA)).toBe(false);
    expect(cleared.get(threadB)).toBe(initial.get(threadB));
    expect(
      applyActiveWaitEventForEnvironment(cleared, {
        type: "thread_updated",
        subscriberThreadId: threadA,
        waits: [],
      }),
    ).toBe(cleared);
  });

  it.effect("folds a burst of events through Stream.scan without emitting the empty seed", () =>
    Effect.gen(function* () {
      const events: ReadonlyArray<T4ActiveWaitEvent> = [
        { type: "snapshot", waits: [peer(threadA, "1")] },
        { type: "thread_updated", subscriberThreadId: threadB, waits: [ci(threadB, "2")] },
        { type: "thread_updated", subscriberThreadId: threadA, waits: [] },
      ];
      const states = yield* Stream.fromIterable(events).pipe(
        Stream.scan(() => EMPTY_THREAD_WAITS_MAP, applyActiveWaitEventForEnvironment),
        Stream.drop(1),
        Stream.runCollect,
      );
      expect(states.map((state) => [...state.keys()])).toEqual([
        [threadA],
        [threadA, threadB],
        [threadB],
      ]);
      expect(states[1]!.get(threadA)).toBe(states[0]!.get(threadA));
    }),
  );
});

describe("summarizeThreadActiveWaits", () => {
  it("prioritizes CI approval over blocked peers and counts each kind", () => {
    const blocked = peer(threadA, "1", { status: "blocked" });
    const approval = ci(threadA, "2", { status: "waiting" });
    expect(summarizeThreadActiveWaits([peer(threadA, "0"), blocked, approval])).toEqual({
      count: 3,
      peerCount: 2,
      ciCount: 1,
      needsAttention: true,
      attentionKind: "ci_approval",
      primary: approval,
    });
    expect(summarizeThreadActiveWaits([peer(threadA, "0"), blocked])).toMatchObject({
      attentionKind: "peer_blocked",
      primary: blocked,
    });
    expect(summarizeThreadActiveWaits([])).toEqual({
      count: 0,
      peerCount: 0,
      ciCount: 0,
      needsAttention: false,
      attentionKind: null,
      primary: null,
    });
  });
});

describe("active wait copy", () => {
  it("formats titles with live target titles, rounds, and CI labels", () => {
    expect(formatActiveWaitTitle(peer(threadA, "1", { round: PositiveInt.make(3) }))).toBe(
      "Waiting on Target 1 · Round 3",
    );
    expect(formatActiveWaitTitle(peer(threadA, "1"), undefined, "Renamed peer")).toBe(
      "Waiting on Renamed peer · Round 1",
    );
    expect(
      formatActiveWaitTitle(peer(threadA, "1", { status: "blocked", targetTitle: null })),
    ).toBe("Peer blocked: target-1 · Round 1");
    expect(formatActiveWaitTitle(ci(threadA, "2", { status: "waiting" }))).toBe(
      "CI waiting for approval: Release",
    );
    expect(
      formatActiveWaitTitle(
        ci(threadA, "2", { status: "discovering", workflowName: null, runId: null }),
      ),
    ).toBe("Looking for CI run: acme/app");
    expect(formatActiveWaitTitle(ci(threadA, "2", { workflowName: null }))).toBe(
      "Waiting on CI: acme/app #42",
    );
  });

  it("formats compact badges", () => {
    const badge = (waits: ReadonlyArray<T4ActiveWait>) =>
      formatActiveWaitBadge(summarizeThreadActiveWaits(waits));
    expect(badge([ci(threadA, "1", { status: "waiting" })])).toBe("CI approval");
    expect(badge([peer(threadA, "1", { status: "blocked" })])).toBe("Peer blocked");
    expect(badge([ci(threadA, "1")])).toBe("Waiting on CI");
    expect(badge([peer(threadA, "1")])).toBe("Waiting on peer");
    expect(badge([peer(threadA, "1"), ci(threadA, "2")])).toBe("Waiting (2)");
  });
});
