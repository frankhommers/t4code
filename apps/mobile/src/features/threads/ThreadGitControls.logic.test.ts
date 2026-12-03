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

it.each([
  [
    "ZWJ sequence at the head cut",
    "a".repeat(10) + "\u{1f469}\u200d\u{1f4bb}" + "z".repeat(20),
    "aaaaaaaaaa…zzzzzzzzzzz",
  ],
  ["skin tone at the tail cut", "a".repeat(20) + "👍🏽" + "z".repeat(9), "aaaaaaaaaaaa…zzzzzzzzz"],
])("omits a split emoji: %s", (_description, branch, expected) => {
  expect(compactMenuBranchLabel(branch)).toBe(expected);
});

it("keeps flag emoji whole at both cuts of a long branch name", () => {
  expect(compactMenuBranchLabel("feature/ab🇺🇸-12345678901234567890")).toBe(
    "feature/ab…01234567890",
  );
  expect(compactMenuBranchLabel("feature/12345678901234567890-🇺🇸123456789")).toBe(
    "feature/1234…123456789",
  );
  expect(compactMenuBranchLabel("feature/12345678901234567890-🇺🇸\u{1D165}1234567")).toBe(
    "feature/1234…1234567",
  );
});

it("keeps combining marks with their letter at both cuts of a long branch name", () => {
  expect(compactMenuBranchLabel("t3/परीक्षणशाखाबदलावनयापेजसंपादकमनक")).toBe("t3/परीक्षणशा…जसंपादकमनक");
  expect(compactMenuBranchLabel("t3/abcdefghe\u0301-ijklmnopqrstuvwxyz")).toBe(
    "t3/abcdefgh…pqrstuvwxyz",
  );
  expect(compactMenuBranchLabel("t3/abcdefgha\u0302\u0309\u0301pqrstuvwxy")).toBe(
    "t3/abcdefgh…pqrstuvwxy",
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
