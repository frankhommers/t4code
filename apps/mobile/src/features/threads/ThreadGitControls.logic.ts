import { threadCanStartHandoff } from "@t3tools/client-runtime/state/peerLinks";
import {
  threadRuntimeCanArchive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";

const REGIONAL_INDICATOR = /^\p{RI}$/u;
const EMOJI_SEQUENCE =
  /\p{Extended_Pictographic}[\p{Grapheme_Extend}\p{Emoji_Modifier}]*(?:\u200d\p{Extended_Pictographic}[\p{Grapheme_Extend}\p{Emoji_Modifier}]*)*/gu;

// Regional indicators pair into flags from the start of their run, so an odd
// count before the offset means it falls inside a flag.
function splitsFlag(value: string, offset: number): boolean {
  let before = 0;
  while (REGIONAL_INDICATOR.test(value.slice(offset - 2 * before - 2, offset - 2 * before))) {
    before += 1;
  }
  return before % 2 === 1 && REGIONAL_INDICATOR.test(value.slice(offset, offset + 2));
}

function truncateMiddle(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }

  const headLength = Math.ceil((maxLength - 1) / 2);
  const tailStart = value.length - Math.floor((maxLength - 1) / 2);
  let headEnd = splitsSurrogatePair(value, headLength) ? headLength - 1 : headLength;
  let tailFrom = splitsSurrogatePair(value, tailStart) ? tailStart + 1 : tailStart;
  for (const match of value.matchAll(EMOJI_SEQUENCE)) {
    const start = match.index;
    if (start >= tailStart) break;
    const end = start + match[0].length;
    if (start < headLength && headLength < end) headEnd = start;
    if (tailStart < end) tailFrom = end;
  }
  // Drop a letter whose marks cross the head cut, so the head never grows.
  if (/^\p{M}/u.test(value.slice(headEnd))) {
    headEnd = value.slice(0, headEnd).search(/\P{M}?\p{M}*$/u);
  }
  if (splitsFlag(value, headEnd)) headEnd -= 2;
  if (splitsFlag(value, tailFrom)) tailFrom += 2;
  const marks = /\p{M}*/uy;
  marks.lastIndex = tailFrom;
  marks.test(value);
  tailFrom = marks.lastIndex;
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
