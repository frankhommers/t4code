import { threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import {
  threadRuntimeCanArchive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";

function truncateMiddle(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }

  const headLength = Math.ceil((maxLength - 1) / 2);
  const tailStart = value.length - Math.floor((maxLength - 1) / 2);
  const headEnd = splitsSurrogatePair(value, headLength) ? headLength - 1 : headLength;
  const tailFrom = splitsSurrogatePair(value, tailStart) ? tailStart + 1 : tailStart;
  return `${value.slice(0, headEnd)}…${value.slice(tailFrom)}`;
}

export function compactMenuBranchLabel(branch: string, maxLength = 24): string {
  return truncateMiddle(branch, maxLength);
}

/** Keeps the branch row's primary title compact on one line and places git counts in the subtitle. */
export function formatBranchMenuCopy(input: {
  readonly branchHeading: string;
  readonly branchName: string;
  readonly statusSummary?: string | null;
  readonly maxBranchLength?: number;
}): { readonly title: string; readonly subtitle?: string } {
  const shortBranch = compactMenuBranchLabel(input.branchName, input.maxBranchLength ?? 16);
  const subtitle = input.statusSummary?.trim();
  return {
    title: `${input.branchHeading} · ${shortBranch}`,
    ...(subtitle ? { subtitle } : {}),
  };
}

export function threadHandoffMenuAction(
  thread: Pick<EnvironmentThreadShell, "runtime" | "handoff"> | null | undefined,
  permitted: boolean,
  title: string,
) {
  if (!thread || !permitted || !threadCanStartHandoff(thread.handoff)) return null;
  return {
    id: "continue-elsewhere",
    title,
    image: "arrow.up.right",
    attributes: { disabled: !threadRuntimeCanArchive(thread.runtime) },
  } as const;
}
