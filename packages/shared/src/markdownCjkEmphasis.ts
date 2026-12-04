/**
 * CommonMark §6.2 blocks `**` flanked by CJK characters and Unicode punctuation (e.g. `成**“引文”**的`).
 * Inserting a Unicode Hair Space (`U+200A`, category `Zs`) outside the blocked delimiter makes both
 * `md4c` (Mobile) and `@pierre/words` (Web) parse it as strong emphasis without visible spacing.
 */

const HAIR_SPACE = "\u200A";
const UNICODE_PUNCT_OR_SYMBOL = /[\p{P}\p{S}]/u;
const NON_SPACE_NON_PUNCT = /[^\s\p{P}\p{S}]/u;
const CJK_OR_CJK_PUNCT =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}“”‘’（）【】《》「」『』、，。！？；：]/u;

// Skip inline code, math, markdown link destinations, autolinks, and HTML tags.
const PROTECTED_INLINE_SPAN =
  /(`+)[^\n]*?\1|\$\$[^\n]*?\$\$|(?<!\\)\$(?!\s)(?:\\.|[^$\\\n])+(?<!\s)\$|\]\([^)\n]*\)|<[^>\n]+>/g;

function firstCodePointChar(value: string): string {
  const cp = value.codePointAt(0);
  return cp === undefined ? "" : String.fromCodePoint(cp);
}

function lastCodePointChar(value: string): string {
  if (value.length === 0) return "";
  const last = value.charCodeAt(value.length - 1);
  if (last >= 0xdc00 && last <= 0xdfff && value.length >= 2) {
    const prev = value.charCodeAt(value.length - 2);
    if (prev >= 0xd800 && prev <= 0xdbff) {
      return value.slice(-2);
    }
  }
  return value.slice(-1);
}

function isEscapedAt(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function fixProseSegment(
  segment: string,
  prevCharBeforeSegment: string,
  nextCharAfterSegment: string,
): string {
  if (!segment.includes("**")) return segment;

  // Match paired **...** or ***...*** on a single prose segment without leading/trailing spaces inside.
  const pattern = /(?<!\*)(\*{2,3})(?!\*)([^\n]+?)(?<!\*)\1(?!\*)/g;
  return segment.replace(
    pattern,
    (match, marker: string, inner: string, offset: number, full: string) => {
      if (isEscapedAt(full, offset)) return match;
      if (/^\s|\s$/.test(inner)) return match;

      const before = offset > 0 ? lastCodePointChar(full.slice(0, offset)) : prevCharBeforeSegment;
      const afterIndex = offset + match.length;
      const after =
        afterIndex < full.length
          ? firstCodePointChar(full.slice(afterIndex))
          : nextCharAfterSegment;
      const firstInner = firstCodePointChar(inner);
      const lastInner = lastCodePointChar(inner);

      const needsLeft =
        before.length > 0 &&
        NON_SPACE_NON_PUNCT.test(before) &&
        UNICODE_PUNCT_OR_SYMBOL.test(firstInner);
      const needsRight =
        after.length > 0 &&
        NON_SPACE_NON_PUNCT.test(after) &&
        UNICODE_PUNCT_OR_SYMBOL.test(lastInner);

      if (!needsLeft && !needsRight) return match;

      // Only intervene when CJK prose or CJK punctuation is involved so Latin/code-like expressions stay untouched.
      const involvesCjk =
        CJK_OR_CJK_PUNCT.test(before) ||
        CJK_OR_CJK_PUNCT.test(after) ||
        CJK_OR_CJK_PUNCT.test(inner);
      if (!involvesCjk) return match;

      return `${needsLeft ? HAIR_SPACE : ""}${match}${needsRight ? HAIR_SPACE : ""}`;
    },
  );
}

function fixLine(line: string): string {
  if (!line.includes("**")) return line;

  PROTECTED_INLINE_SPAN.lastIndex = 0;
  let result = "";
  let cursor = 0;
  for (const match of line.matchAll(PROTECTED_INLINE_SPAN)) {
    const start = match.index;
    if (start > cursor) {
      const slice = line.slice(cursor, start);
      const prevChar = cursor > 0 ? lastCodePointChar(line.slice(0, cursor)) : "";
      const nextChar = firstCodePointChar(line.slice(start));
      result += fixProseSegment(slice, prevChar, nextChar);
    }
    result += match[0];
    cursor = start + match[0].length;
  }
  if (cursor < line.length) {
    const slice = line.slice(cursor);
    const prevChar = cursor > 0 ? lastCodePointChar(line.slice(0, cursor)) : "";
    result += fixProseSegment(slice, prevChar, "");
  }
  return result;
}

export function fixCjkEmphasisBoundaries(markdown: string): string {
  if (!markdown.includes("**")) return markdown;

  const lines = markdown.split("\n");
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  let changed = false;

  const out = lines.map((line) => {
    const trimmed = line.replace(/^ {0,3}/, "");
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const char = marker[0] as "`" | "~";
      if (fenceChar === null) {
        fenceChar = char;
        fenceLen = marker.length;
        return line;
      }
      if (
        fenceChar === char &&
        marker.length >= fenceLen &&
        trimmed.slice(marker.length).trim() === ""
      ) {
        fenceChar = null;
        fenceLen = 0;
        return line;
      }
    }
    if (fenceChar !== null) return line;
    const next = fixLine(line);
    if (next !== line) changed = true;
    return next;
  });

  return changed ? out.join("\n") : markdown;
}
