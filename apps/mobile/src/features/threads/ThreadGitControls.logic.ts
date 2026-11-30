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
