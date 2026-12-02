import type { LiveActivityLayout } from "expo-widgets";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("@expo/ui/swift-ui", () => ({
  HStack: "HStack",
  Image: "Image",
  Spacer: "Spacer",
  Text: "Text",
  VStack: "VStack",
  ZStack: "ZStack",
}));

vi.mock("@expo/ui/swift-ui/modifiers", () => {
  const modifier = (value: unknown) => value;
  return {
    accessibilityElement: modifier,
    accessibilityLabel: modifier,
    activityBackgroundTint: modifier,
    font: modifier,
    foregroundStyle: modifier,
    frame: modifier,
    layoutPriority: modifier,
    lineLimit: modifier,
    minimumScaleFactor: modifier,
    padding: modifier,
    resizable: modifier,
    widgetURL: modifier,
  };
});

// Hand back the layout function so the test can render it with a chosen environment.
vi.mock("expo-widgets", () => ({
  createLiveActivity: (_name: string, layout: unknown) => layout,
}));

import AgentActivity, {
  type AgentActivityProps,
  type AgentActivityRowProps,
} from "./AgentActivity";

const render = AgentActivity as unknown as (
  props: AgentActivityProps,
  environment: unknown,
) => LiveActivityLayout;

function row(overrides: Partial<AgentActivityRowProps>): AgentActivityRowProps {
  return {
    environmentId: "env-1",
    threadId: "thread-1",
    projectTitle: "Project",
    threadTitle: "Thread",
    modelTitle: "Model",
    phase: "running",
    status: "Working",
    updatedAt: "2026-01-01T00:00:00.000Z",
    deepLink: "/threads/env-1/thread-1",
    ...overrides,
  };
}

describe("AgentActivity", () => {
  const darkEnv = {
    colorScheme: "dark",
    isLuminanceReduced: false,
    isLiquidGlassAvailable: false,
    isStale: false,
    widgetRenderingMode: "fullColor",
  };

  it("never renders Out of date on Dynamic Island even if iOS flags the activity stale", () => {
    const layout = render(
      {
        title: "T4 Code",
        subtitle: "",
        activeCount: 2,
        updatedAt: "2026-01-01T00:00:00.000Z",
        activities: [
          row({}),
          row({ threadId: "thread-2", phase: "starting" }),
          row({ threadId: "thread-stale", phase: "stale", status: "Out of date" }),
        ],
      },
      {
        ...darkEnv,
        isStale: true,
      },
    );
    const serialized = JSON.stringify(layout);
    expect(serialized).not.toContain("Out of date");
    expect(serialized).not.toContain("thread-stale");
    expect(JSON.stringify(layout.expandedLeading)).toContain('"children":"2"');
  });

  it("prioritizes unread completed work ahead of in-progress tasks", () => {
    const layout = render(
      {
        title: "T4 Code",
        subtitle: "",
        activeCount: 1,
        updatedAt: "2026-01-01T00:00:00.000Z",
        activities: [
          row({
            threadId: "running-1",
            threadTitle: "Running Task",
            phase: "running",
            status: "Working",
            deepLink: "/threads/env-1/running-1",
          }),
          row({
            threadId: "done-1",
            threadTitle: "Finished Task",
            phase: "completed",
            status: "Done",
            deepLink: "/threads/env-1/done-1",
          }),
        ],
      },
      darkEnv,
    );

    const compactTrailing = JSON.stringify(layout.compactTrailing);
    const expandedLeading = JSON.stringify(layout.expandedLeading);
    const expandedBottom = JSON.stringify(layout.expandedBottom);

    expect(compactTrailing).toContain('"children":"Done"');
    expect(compactTrailing).toContain("t4code://threads/env-1/done-1");
    expect(expandedLeading).toContain('"children":"Done"');
    expect(expandedBottom.indexOf("Finished Task")).toBeLessThan(
      expandedBottom.indexOf("Running Task"),
    );
  });

  it("omits widgetURL when the hero row only has a bare root placeholder deepLink", () => {
    const layout = render(
      {
        title: "T4 Code",
        subtitle: "",
        activeCount: 1,
        updatedAt: "2026-01-01T00:00:00.000Z",
        activities: [row({ threadId: "", phase: "starting", status: "Connecting", deepLink: "/" })],
      },
      darkEnv,
    );

    expect(JSON.stringify(layout)).not.toContain("t4code://");
  });

  it("normalizes stale non-/threads deepLinks and attaches widgetURL to bannerSmall and expandedLeading", () => {
    const layout = render(
      {
        title: "T4 Code",
        subtitle: "",
        activeCount: 1,
        updatedAt: "2026-01-01T00:00:00.000Z",
        activities: [
          row({
            environmentId: "env-1",
            threadId: "thread-9",
            deepLink: "/env-1/thread-9",
          }),
        ],
      },
      darkEnv,
    );

    const expectedUrl = "t4code://threads/env-1/thread-9";
    expect(JSON.stringify(layout.banner)).toContain(expectedUrl);
    expect(JSON.stringify(layout.bannerSmall)).toContain(expectedUrl);
    expect(JSON.stringify(layout.expandedLeading)).toContain(expectedUrl);
    expect(JSON.stringify(layout.compactTrailing)).toContain(expectedUrl);
  });

  it("shows the working indicator when only running tasks exist", () => {
    const layout = render(
      {
        title: "T4 Code",
        subtitle: "",
        activeCount: 1,
        updatedAt: "2026-01-01T00:00:00.000Z",
        activities: [row({ threadId: "running-1", phase: "running", status: "Working" })],
      },
      darkEnv,
    );

    expect(JSON.stringify(layout.compactTrailing)).toContain('"systemName":"circle.dashed"');
    expect(JSON.stringify(layout.expandedLeading)).toContain('"children":"1"');
  });
});
