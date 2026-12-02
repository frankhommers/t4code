import { COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS } from "@t3tools/contracts";

import { inferReviewCommentFenceLanguage, type ReviewCommentContext } from "~/reviewCommentContext";

export const FILE_EXCERPT_SECTION_TITLE = "File excerpt";
export const FILE_EXCERPT_FALLBACK_RANGE_LABEL = "Selection";
export const FILE_EXCERPT_MAX_TEXT_LENGTH = COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS;

export interface FileSelectionLineRange {
  readonly startLine: number;
  readonly endLine: number;
}

let nextFileExcerptSequence = 0;

function nextFileExcerptId(): string {
  nextFileExcerptSequence += 1;
  return `file-excerpt-${Date.now()}-${nextFileExcerptSequence}`;
}

function normalizeLineEndings(value: string): string {
  return value.replace(/\r\n?/g, "\n");
}

function stripInlineMarkdown(line: string): string {
  return line
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s*|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)/, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/(\*\*|__|\*|_|~~)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeComparableText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function lineNumberAtOffset(source: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset && index < source.length; index += 1) {
    if (source.charCodeAt(index) === 10) line += 1;
  }
  return line;
}

/**
 * Best-effort lookup of a 1-based `[startLine, endLine]` in `fileContents` for a selection
 * captured from rendered Markdown or plain text. Returns null when no reliable match is found.
 */
export function inferSelectionLineRange(
  fileContents: string | null | undefined,
  selectedText: string,
): FileSelectionLineRange | null {
  if (!fileContents) return null;
  const source = normalizeLineEndings(fileContents);
  const selection = normalizeLineEndings(selectedText).trim();
  if (selection.length === 0) return null;

  const exactIndex = source.indexOf(selection);
  if (exactIndex >= 0) {
    const startLine = lineNumberAtOffset(source, exactIndex);
    const endLine = lineNumberAtOffset(source, exactIndex + selection.length - 1);
    return { startLine, endLine };
  }

  const rawLines = source.split("\n");
  const normalizedSourceLines = rawLines.map(stripInlineMarkdown);
  const selectedLines = selection
    .split("\n")
    .map(normalizeComparableText)
    .filter((line) => line.length > 0);
  if (selectedLines.length === 0) return null;

  const flatSelection = normalizeComparableText(selection);
  const singleLineIdx = normalizedSourceLines.findIndex(
    (line) => line.length > 0 && line.includes(flatSelection),
  );
  if (singleLineIdx >= 0) {
    return { startLine: singleLineIdx + 1, endLine: singleLineIdx + 1 };
  }

  // Match contiguous non-empty lines for wrapped Markdown paragraphs or multi-line selections.
  const firstSegment = selectedLines[0]!;
  const lastSegment = selectedLines[selectedLines.length - 1]!;
  const firstNeedle = firstSegment.slice(0, Math.min(firstSegment.length, 32));
  const lastNeedle = lastSegment.slice(Math.max(0, lastSegment.length - 32));

  for (let start = 0; start < normalizedSourceLines.length; start += 1) {
    const line = normalizedSourceLines[start]!;
    if (!line || !line.includes(firstNeedle)) continue;

    let combined = "";
    const maxEnd = Math.min(normalizedSourceLines.length - 1, start + selectedLines.length + 12);
    for (let end = start; end <= maxEnd; end += 1) {
      const part = normalizedSourceLines[end]!;
      if (part) {
        combined = combined ? `${combined} ${part}` : part;
      }
      if (combined.includes(flatSelection)) {
        return { startLine: start + 1, endLine: end + 1 };
      }
      if (
        end > start &&
        part.includes(lastNeedle) &&
        combined.length >= flatSelection.length * 0.8
      ) {
        return { startLine: start + 1, endLine: end + 1 };
      }
    }
  }

  return null;
}

export function buildFileSelectionExcerpt(input: {
  readonly id?: string | undefined;
  readonly filePath: string;
  readonly selectedText: string;
  readonly fileContents?: string | null | undefined;
  readonly lineRange?: FileSelectionLineRange | null | undefined;
}): ReviewCommentContext | null {
  const normalizedText = normalizeLineEndings(input.selectedText).replace(/^\n+|\n+$/g, "");
  if (normalizedText.trim().length === 0) return null;

  const resolvedRange =
    input.lineRange ?? inferSelectionLineRange(input.fileContents, normalizedText);
  const startLine = resolvedRange
    ? Math.max(1, Math.min(resolvedRange.startLine, resolvedRange.endLine))
    : null;
  const endLine =
    resolvedRange && startLine !== null
      ? Math.max(startLine, Math.max(resolvedRange.startLine, resolvedRange.endLine))
      : null;

  const rangeLabel =
    startLine !== null && endLine !== null
      ? startLine === endLine
        ? `L${startLine}`
        : `L${startLine} to L${endLine}`
      : FILE_EXCERPT_FALLBACK_RANGE_LABEL;

  return {
    id: input.id ?? nextFileExcerptId(),
    sectionId: `file:${input.filePath}`,
    sectionTitle: FILE_EXCERPT_SECTION_TITLE,
    filePath: input.filePath,
    startIndex: startLine !== null ? startLine - 1 : 0,
    endIndex: endLine !== null ? endLine - 1 : 0,
    rangeLabel,
    text: "",
    diff: normalizedText,
    fenceLanguage: inferReviewCommentFenceLanguage(input.filePath),
  };
}
