import { expect, it } from "vite-plus/test";

import { compactMenuBranchLabel, threadHandoffMenuAction } from "./ThreadGitControls.logic";

it("keeps emoji whole at both cuts of a long branch name", () => {
  expect(compactMenuBranchLabel("feature/abc😀-long-branch-name-😀-for-menus")).toBe(
    "feature/abc…-for-menus",
  );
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
