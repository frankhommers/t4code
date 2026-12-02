import type { AssistantCitation } from "@t3tools/contracts";
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";

export type UserMessageCitationSegment =
  | {
      readonly kind: "text";
      readonly id: string;
      readonly text: string;
    }
  | {
      readonly kind: "citation";
      readonly id: string;
      readonly citation: AssistantCitation;
      readonly source: string;
    };

const FENCED_CODE_BLOCK_PATTERN =
  /(^|\r?\n)([ \t]{0,3})(`{3,}|~{3,})[^\n]*\r?\n[\s\S]*?(?:\r?\n[ \t]{0,3}\3[ \t]*(?=\r?\n|$)|$)/g;
const INLINE_CODE_SPAN_PATTERN = /(`+)([^\r\n`]|`(?!\1))*?\1/g;

function maskCodeRanges(markdown: string): string {
  if (!markdown.includes("`") && !markdown.includes("~")) {
    return markdown;
  }
  const maskedFences = markdown.replace(FENCED_CODE_BLOCK_PATTERN, (match) =>
    " ".repeat(match.length),
  );
  return maskedFences.replace(INLINE_CODE_SPAN_PATTERN, (match) => " ".repeat(match.length));
}

export function hasUserMessageCitations(text: string): boolean {
  if (!text.includes("t3-citation:")) {
    return false;
  }
  return collectAssistantCitations(maskCodeRanges(text)).length > 0;
}

export function splitUserMessageCitationSegments(
  text: string,
  idPrefix: string,
): ReadonlyArray<UserMessageCitationSegment> {
  if (!text.includes("t3-citation:")) {
    return text.trim().length > 0 ? [{ kind: "text", id: `${idPrefix}:text:0`, text }] : [];
  }
  const masked = maskCodeRanges(text);
  const matches = collectAssistantCitations(masked);
  if (matches.length === 0) {
    return text.trim().length > 0 ? [{ kind: "text", id: `${idPrefix}:text:0`, text }] : [];
  }

  const segments: UserMessageCitationSegment[] = [];
  let cursor = 0;
  for (const match of matches) {
    const before = text.slice(cursor, match.start).trim();
    if (before.length > 0) {
      segments.push({
        kind: "text",
        id: `${idPrefix}:text:${cursor}`,
        text: before,
      });
    }
    segments.push({
      kind: "citation",
      id: `${idPrefix}:citation:${match.start}`,
      citation: match.citation,
      source: text.slice(match.start, match.end),
    });
    cursor = match.end;
  }

  const after = text.slice(cursor).trim();
  if (after.length > 0) {
    segments.push({
      kind: "text",
      id: `${idPrefix}:text:${cursor}`,
      text: after,
    });
  }
  return segments;
}
