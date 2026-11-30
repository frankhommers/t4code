import {
  PositiveInt,
  type T4ActiveWait,
  T4ExternalWatchId,
  T4ThreadTaskId,
  ThreadId,
} from "@t3tools/contracts";
import { isValidElement, type ReactElement } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { m } from "~/i18n/messages";
import { activeWaitsBannerItem, type ActiveWaitsBannerInput } from "./ActiveWaitsBanner";

const subscriberThreadId = ThreadId.make("subscriber");
const at = "2026-12-01T10:00:00.000Z";

const peer = (id: string, status: "running" | "blocked" = "running"): T4ActiveWait => ({
  kind: "peer_thread",
  id: T4ThreadTaskId.make(id),
  subscriberThreadId,
  targetThreadId: ThreadId.make(`target-${id}`),
  targetTitle: `Target ${id}`,
  round: PositiveInt.make(1),
  status,
  resumeHint: "Resumes when the peer replies",
  createdAt: at,
  updatedAt: at,
});

const ci = (id: string, runUrl: string | null = null): T4ActiveWait => ({
  kind: "ci_run",
  id: T4ExternalWatchId.make(id),
  subscriberThreadId,
  repository: "acme/app",
  runId: PositiveInt.make(42),
  runUrl,
  workflowName: "Release",
  status: "waiting",
  resumeHint: null,
  createdAt: at,
  updatedAt: at,
});

function input(
  waits: ReadonlyArray<T4ActiveWait>,
  overrides: Partial<ActiveWaitsBannerInput> = {},
): ActiveWaitsBannerInput {
  return {
    subscriberThreadId,
    waits,
    canUnwatch: true,
    busy: false,
    renderTitle: (wait) => `title:${wait.id}`,
    onOpen: vi.fn(),
    onUnwatch: vi.fn(),
    onUnwatchAll: vi.fn(async () => {}),
    ...overrides,
  };
}

type ActionsProps = { readonly wait: T4ActiveWait; readonly input: ActiveWaitsBannerInput };

describe("activeWaitsBannerItem", () => {
  it("renders nothing without waits", () => {
    expect(activeWaitsBannerItem(input([]), m)).toBeNull();
  });

  it("shows a single running peer wait as an info banner with its hint and actions", () => {
    const wait = peer("1");
    const item = activeWaitsBannerItem(input([wait]), m);
    expect(item).toMatchObject({
      id: `active-waits:${subscriberThreadId}`,
      group: "attention",
      variant: "info",
      title: "title:1",
      description: "Resumes when the peer replies",
    });
    const actions = item?.actions;
    expect(isValidElement(actions)).toBe(true);
    expect((actions as ReactElement<ActionsProps>).props.wait).toBe(wait);
  });

  it("warns when a CI run waits for approval and omits an empty hint", () => {
    const item = activeWaitsBannerItem(
      input([ci("2", "https://github.com/acme/app/actions/runs/42")]),
      m,
    );
    expect(item?.variant).toBe("warning");
    expect(item).not.toHaveProperty("description");
  });

  it("collapses several waits into a count title with Details and Unwatch all", () => {
    const item = activeWaitsBannerItem(input([peer("1"), peer("2", "blocked")]), m);
    expect(item).toMatchObject({ variant: "warning", title: "Waiting on 2 tasks" });
    const actions = item?.actions as ReactElement<{ children: ReadonlyArray<unknown> }>;
    expect(actions.props.children.filter(Boolean)).toHaveLength(2);
  });

  it("keeps Details but hides Unwatch all without operate permission", () => {
    const item = activeWaitsBannerItem(input([peer("1"), ci("2")], { canUnwatch: false }), m);
    const actions = item?.actions as ReactElement<{ children: ReadonlyArray<unknown> }>;
    expect(actions.props.children.filter(Boolean)).toHaveLength(1);
  });
});
