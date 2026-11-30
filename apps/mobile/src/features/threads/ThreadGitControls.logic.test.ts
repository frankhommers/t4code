import { expect, it } from "vite-plus/test";

import {
  compactMenuBranchLabel,
  formatBranchMenuCopy,
  threadHandoffMenuAction,
} from "./ThreadGitControls.logic";

it("keeps emoji whole at both cuts of a long branch name", () => {
  expect(compactMenuBranchLabel("feature/abc😀-long-branch-name-😀-for-menus")).toBe(
    "feature/abc…-for-menus",
  );
});

it("puts the branch name in a compact single-line title and git counts in the subtitle", () => {
  expect(
    formatBranchMenuCopy({
      branchHeading: "分支",
      branchName: "main",
      statusSummary: "23 个已更改 · 领先 8 个",
    }),
  ).toEqual({
    title: "分支 · main",
    subtitle: "23 个已更改 · 领先 8 个",
  });

  expect(
    formatBranchMenuCopy({
      branchHeading: "Branch",
      branchName: "t4/mobile-chat-sort-and-tabs",
      statusSummary: "3 changed · 2 ahead",
    }),
  ).toEqual({
    title: "Branch · t4/mobil…nd-tabs",
    subtitle: "3 changed · 2 ahead",
  });

  expect(
    formatBranchMenuCopy({
      branchHeading: "分支",
      branchName: "main",
    }),
  ).toEqual({
    title: "分支 · main",
  });
});

it("only offers a move on a permitted, movable thread and disables it during a turn", () => {
  const idle = { runtime: null, handoff: null };
  const label = "在另一台机器上继续";
  expect(threadHandoffMenuAction(idle, false, label)).toBeNull();
  expect(threadHandoffMenuAction(idle, true, label)).toMatchObject({
    id: "continue-elsewhere",
    title: label,
    attributes: { disabled: false },
  });
  expect(
    threadHandoffMenuAction(
      {
        ...idle,
        runtime: { status: "running" } as NonNullable<
          Parameters<typeof threadHandoffMenuAction>[0]
        >["runtime"],
      },
      true,
      label,
    )?.attributes.disabled,
  ).toBe(true);
});
