import { describe, expect, it } from "vite-plus/test";
import type { T4ActiveWait } from "@t3tools/contracts";

import { isThreadNeedsDecision, resolveThreadDecisionReason } from "./threadLifecycle.ts";

const baseThread = {
  archivedAt: null,
  deletedAt: null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  hasActionableProposedPlan: false,
  pendingSubagentRequest: null,
  pendingGuestMessageCount: 0,
  latestRun: null,
  lastVisitedAt: null,
} as const;

describe("resolveThreadDecisionReason", () => {
  it("returns null for quiet, archived, or deleted threads", () => {
    expect(resolveThreadDecisionReason(baseThread)).toBeNull();
    expect(isThreadNeedsDecision(baseThread)).toBe(false);
    expect(
      resolveThreadDecisionReason({
        ...baseThread,
        hasPendingApprovals: true,
        archivedAt: "2026-12-01T00:00:00.000Z",
      }),
    ).toBeNull();
    expect(
      resolveThreadDecisionReason({
        ...baseThread,
        hasPendingApprovals: true,
        deletedAt: "2026-12-01T00:00:00.000Z",
      }),
    ).toBeNull();
  });

  it("prioritizes approvals, input, subagent, plan, guest, failure, and blocked waits", () => {
    expect(resolveThreadDecisionReason({ ...baseThread, hasPendingApprovals: true })).toBe(
      "approval",
    );
    expect(resolveThreadDecisionReason({ ...baseThread, hasPendingUserInput: true })).toBe("input");
    expect(resolveThreadDecisionReason({ ...baseThread, hasActionableProposedPlan: true })).toBe(
      "plan",
    );
    expect(resolveThreadDecisionReason({ ...baseThread, pendingGuestMessageCount: 1 })).toBe(
      "guest",
    );
    const waitingCi = {
      kind: "ci_run",
      id: "watch:1",
      subscriberThreadId: "t1",
      repository: "acme/app",
      runId: 1,
      runUrl: null,
      workflowName: "release",
      status: "waiting",
      resumeHint: null,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    } as unknown as T4ActiveWait;
    expect(resolveThreadDecisionReason(baseThread, [waitingCi])).toBe("wait_attention");
    expect(isThreadNeedsDecision(baseThread, [waitingCi])).toBe(true);
  });
});
