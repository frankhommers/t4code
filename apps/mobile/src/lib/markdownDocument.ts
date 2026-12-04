import type { Root, RootContent } from "mdast";
import { unified, type Processor } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { fixCjkEmphasisBoundaries } from "@t3tools/shared/markdownCjkEmphasis";
import { remarkKeepWindowsProsePaths } from "@t3tools/shared/markdownWindowsPaths";
import {
  absoluteFilePathMatches,
  inlineCodeFilePathCandidate,
  inlineCodeWebUrlCandidate,
  parseMarkdownFileLink,
} from "@t3tools/shared/markdownLinks";
import { isWindowsAbsolutePath } from "@t3tools/shared/path";
import { hasRightToLeftLetter, textDirection } from "@t3tools/shared/textDirection";

const parser = unified()
  .use(remarkParse)
  .use(remarkGfm, { singleTilde: false })
  .use(remarkKeepWindowsProsePaths);
const bareUrlParser = unified().use(remarkParse).use(remarkKeepWindowsProsePaths);
export type MarkdownNode = Root | RootContent;

interface MarkdownEdit {
  readonly start: number;
  readonly end: number;
  readonly content: string;
}

function applyMarkdownEdits(markdown: string, edits: MarkdownEdit[]): string {
  if (edits.length === 0) return markdown;
  const parts: string[] = [];
  let offset = 0;
  // AST traversal emits disjoint edits in source order.
  for (const edit of edits) {
    parts.push(markdown.slice(offset, edit.start), edit.content);
    offset = edit.end;
  }
  parts.push(markdown.slice(offset));
  return parts.join("");
}

function decodeCodePoint(codePoint: number, entity: string): string {
  if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
    return entity;
  }
  return String.fromCodePoint(codePoint);
}

export function decodeHtmlEntities(value: string): string {
  return value.replace(
    /&(?:#(\d+)|#x([0-9a-f]+)|amp|apos|gt|lt|nbsp|quot);/gi,
    (entity, decimal: string | undefined, hexadecimal: string | undefined) => {
      if (decimal) {
        return decodeCodePoint(Number.parseInt(decimal, 10), entity);
      }
      if (hexadecimal) {
        return decodeCodePoint(Number.parseInt(hexadecimal, 16), entity);
      }
      switch (entity.toLowerCase()) {
        case "&amp;":
          return "&";
        case "&apos;":
          return "'";
        case "&gt;":
          return ">";
        case "&lt;":
          return "<";
        case "&nbsp;":
          return "\u00a0";
        case "&quot;":
          return '"';
        default:
          return entity;
      }
    },
  );
}

const HTML_TAG = /<!--[\s\S]*?-->|<\/?[a-z](?:[^>"']|"[^"]*"|'[^']*')*>/gi;

function attribute(tag: string, name: string): string | null {
  const attributes = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
  for (const match of tag.matchAll(attributes)) {
    if (match[1]?.toLowerCase() === name) {
      return decodeHtmlEntities(match[2] ?? match[3] ?? match[4] ?? "");
    }
  }
  return null;
}

function markdownDestination(url: string): string {
  const normalized = url.replace(/[\r\n]/g, "");
  const escaped = normalized.replace(/&/g, isWindowsAbsolutePath(normalized) ? "&amp;" : "\\&");
  return `<${escaped.replace(/</g, "%3C").replace(/>/g, "%3E").replace(/\|/g, "%7C")}>`;
}

const ANCHOR_TAG = /^<\/?a[\s/>]/i;

/** Replacements for the anchor tags still ahead, and how many emitted links are open. */
type AnchorState = { readonly pending: string[]; open: number };

// Code spans keep their text; an odd trailing backslash would escape the closing "]".
function escapeLinkLabel(text: string): string {
  return text
    .replace(/(`+)[\s\S]*?\1|\\*[[\]]/g, (match) =>
      match.startsWith("`") || match.length % 2 === 0
        ? match
        : `${match.slice(0, -1)}\\${match.slice(-1)}`,
    )
    .replace(/\\+$/, (slashes) => (slashes.length % 2 ? `${slashes}\\` : slashes));
}

// An unescaped "!" before the inserted "[" would turn the link into an image.
function bangBefore(text: string, index: number): boolean {
  if (text[index - 1] !== "!") return false;
  let backslashes = 0;
  while (text[index - 2 - backslashes] === "\\") backslashes += 1;
  return backslashes % 2 === 0;
}

/**
 * Pairs `<a>` tags in order. Only a closed anchor with an http(s) or mailto href becomes a
 * Markdown link; any other anchor keeps its text unlinked.
 */
function anchorMarkdown(tags: readonly string[]): AnchorState {
  const replacements = tags.map(() => "");
  const open: Array<{ index: number; href: string | undefined }> = [];
  tags.forEach((tag, index) => {
    if (tag[1] !== "/") {
      const href = attribute(tag, "href")?.trim();
      open.push({ index, href: href && /^(?:https?|mailto):/i.test(href) ? href : undefined });
      return;
    }
    const opening = open.pop();
    if (!opening?.href) return;
    replacements[opening.index] = "[";
    replacements[index] = `](${markdownDestination(opening.href)})`;
  });
  return { pending: replacements, open: 0 };
}

const REST_OF_LINE_BLANK = /[^\S\r\n]*(?:\r|\n|$)/y;
const BACKTICK_FENCE_INFO = /[^`\r\n]*(?:\r|\n|$)/y;

function isLineStart(content: string, index: number): boolean {
  let pos = index;
  while (pos > 0 && content[pos - 1] === " " && index - pos < 3) pos -= 1;
  return pos === 0 || content[pos - 1] === "\n" || content[pos - 1] === "\r";
}

function isEscaped(content: string, index: number): boolean {
  let backslashes = 0;
  while (content[index - 1 - backslashes] === "\\") backslashes += 1;
  return backslashes % 2 === 1;
}

function isFenceOpening(content: string, opening: RegExpExecArray): boolean {
  if (opening[0].length < 3 || !isLineStart(content, opening.index)) return false;
  if (opening[0][0] === "~") return true;
  BACKTICK_FENCE_INFO.lastIndex = opening.index + opening[0].length;
  return BACKTICK_FENCE_INFO.test(content);
}

export function markdownHtmlTags(content: string): RegExpExecArray[] {
  // An HTML block such as <details> can also contain Markdown fences and code spans.
  const codeRanges: Array<{ start: number; end: number }> = [];
  const tags = [...content.matchAll(HTML_TAG)];
  const delimiters = [...content.matchAll(/`+|~{3,}/g)];
  let tagIndex = 0;
  let lastCodeEnd = 0;
  for (let index = 0; index < delimiters.length; index += 1) {
    const opening = delimiters[index]!;
    while (
      tags[tagIndex] &&
      (tags[tagIndex]!.index + tags[tagIndex]![0].length <= opening.index ||
        tags[tagIndex]!.index < lastCodeEnd)
    ) {
      tagIndex += 1;
    }
    if (tags[tagIndex] && opening.index >= tags[tagIndex]!.index) continue;
    const fenced = isFenceOpening(content, opening);
    if (opening[0][0] === "~" && !fenced) continue;
    const escaped = !fenced && isEscaped(content, opening.index);
    const opener = escaped ? opening[0].slice(1) : opening[0];
    if (!opener) continue;
    const openerStart = opening.index + (escaped ? 1 : 0);
    let closingIndex = -1;
    for (let candidate = index + 1; candidate < delimiters.length; candidate += 1) {
      const closing = delimiters[candidate]!;
      if (!fenced && isFenceOpening(content, closing)) break;
      if (!fenced && closing[0] === opener) {
        closingIndex = candidate;
        break;
      }
      if (!fenced || closing[0][0] !== opener[0] || closing[0].length < opener.length) continue;
      REST_OF_LINE_BLANK.lastIndex = closing.index + closing[0].length;
      if (isLineStart(content, closing.index) && REST_OF_LINE_BLANK.test(content)) {
        closingIndex = candidate;
        break;
      }
    }
    if (closingIndex === -1) {
      if (!fenced) continue;
      // An unclosed fence runs to the end of the content, so no later opener matters.
      codeRanges.push({ start: opening.index, end: content.length });
      break;
    }
    const closing = delimiters[closingIndex]!;
    lastCodeEnd = closing.index + closing[0].length;
    codeRanges.push({ start: openerStart, end: lastCodeEnd });
    index = closingIndex;
  }
  return tags.filter(
    (tag) => !codeRanges.some((range) => tag.index >= range.start && tag.index < range.end),
  );
}

/**
 * Called only for parsed HTML nodes, so Markdown code examples keep their literal tags.
 * `anchors` is shared across sibling inline HTML nodes because each of those carries a single tag.
 */
export function markdownHtmlContent(
  content: string,
  options: { readonly anchors?: AnchorState; readonly inTableCell?: boolean } = {},
): string {
  const tags = markdownHtmlTags(content);
  const anchors =
    options.anchors ??
    anchorMarkdown(tags.map((tag) => tag[0]).filter((tag) => ANCHOR_TAG.test(tag)));
  let result = "";
  let end = 0;
  for (const match of tags) {
    const text = content.slice(end, match.index);
    result += anchors.open > 0 ? escapeLinkLabel(text) : text;
    const replacement = htmlTagMarkdown(match[0], anchors, options);
    if (replacement === "[" && bangBefore(result, result.length))
      result = `${result.slice(0, -1)}\\!`;
    result +=
      anchors.open > 0 && /[\s[]/.test(result.at(-1) ?? "")
        ? replacement.replace(/^ /, "")
        : replacement;
    end = match.index + match[0].length;
  }
  const text = content.slice(end);
  return result + (anchors.open > 0 ? escapeLinkLabel(text) : text);
}

function htmlTagMarkdown(
  tag: string,
  anchors: AnchorState,
  options: { readonly inTableCell?: boolean },
): string {
  if (tag.startsWith("<!--")) return "";
  if (ANCHOR_TAG.test(tag)) {
    const replacement = anchors.pending.shift() ?? "";
    if (replacement === "[") anchors.open += 1;
    else if (replacement) anchors.open -= 1;
    return replacement;
  }
  if (/^<img\b/i.test(tag)) {
    const src = attribute(tag, "src");
    if (!src) return "";
    const alt = (attribute(tag, "alt") ?? "").replace(/[\\[\]&]/g, "\\$&");
    return `![${alt}](${markdownDestination(src)})`;
  }
  // A raw newline would end the table row; both parsers decode this reference to one inside the cell.
  const cellBreak = "&#10;";
  // A blank line inside an open link label would end the paragraph before its "]".
  const blockBreak = anchors.open > 0 ? " " : options.inTableCell ? cellBreak : "\n\n";
  if (/^<summary\b/i.test(tag)) return `${blockBreak}**`;
  if (/^<\/summary\s*>/i.test(tag)) return `**${blockBreak}`;
  if (/^<br\b/i.test(tag)) return options.inTableCell ? cellBreak : "  \n";
  if (/^<\/?(?:p|div|details)\b/i.test(tag)) return blockBreak;
  return "";
}

export function markdownWithHtml(markdown: string): string {
  if (!/<(?:!--|\/?[a-z])/i.test(markdown)) return markdown;
  const edits: Array<{ start: number; end: number; content: string }> = [];
  const visit = (node: MarkdownNode, inTableCell: boolean, inLink: boolean) => {
    if (!("children" in node)) return;
    inTableCell ||= node.type === "tableCell";
    const children: readonly MarkdownNode[] = node.children;
    // Inline HTML arrives one tag per node, so anchors pair across phrasing siblings.
    const anchors =
      node.type === "root" || node.type === "blockquote" || node.type === "listItem"
        ? undefined
        : anchorMarkdown(
            children.flatMap((child) =>
              child.type === "html"
                ? markdownHtmlTags(child.value)
                    .map((tag) => tag[0])
                    .filter((tag) => ANCHOR_TAG.test(tag))
                : [],
            ),
          );
    for (const child of children) {
      const start = child.position?.start.offset;
      const end = child.position?.end.offset;
      const linkLabel = inLink || (anchors?.open ?? 0) > 0;
      if (child.type === "text") {
        if (linkLabel && start !== undefined && end !== undefined) {
          const content = escapeLinkLabel(markdown.slice(start, end));
          if (content !== markdown.slice(start, end)) edits.push({ start, end, content });
        }
        continue;
      }
      if (child.type !== "html") {
        visit(child, inTableCell, linkLabel);
        continue;
      }
      const content = markdownHtmlContent(child.value, { anchors, inTableCell });
      if (start === undefined || end === undefined) continue;
      // Text before an outermost link is never edited, so this edit cannot overlap another.
      if (content.startsWith("[") && !linkLabel && bangBefore(markdown, start))
        edits.push({ start: start - 1, end: start, content: "\\!" });
      edits.push({ start, end, content });
    }
  };
  visit(parser.parse(markdown), false, false);
  return applyMarkdownEdits(markdown, edits);
}

/** Reference definitions as authored, one line each, so a Windows destination keeps its backslashes. */
export function markdownReferenceDefinitions(markdown: string): string[] {
  if (!markdown.includes("]:")) return [];
  // Flattened as the renderer does it: a raw HTML block hides the definitions inside it.
  const flattened = markdownWithHtml(markdown);
  // remark-parse omits one initial BOM from its source offsets.
  const source = flattened.replace(/^\uFEFF/, "");
  const definitions: string[] = [];
  const visit = (node: MarkdownNode, quotes: number) => {
    if (node.type === "definition") {
      // A wrapped definition drops its indent and the enclosing quotes' markers, not a literal ">".
      const wrap = new RegExp(`(?:\\r\\n|\\r|\\n)(?:[ \\t]*>){0,${quotes}}[ \\t]*`, "g");
      definitions.push(
        source.slice(node.position?.start.offset, node.position?.end.offset).replace(wrap, " "),
      );
    }
    if (!("children" in node)) return;
    for (const child of node.children) visit(child, quotes + (node.type === "blockquote" ? 1 : 0));
  };
  visit(parser.parse(flattened), 0);
  return definitions;
}

/**
 * A reply split into folds and cards renders each fragment as its own document, so each one
 * carries the reply's definitions. The first definition of a label wins, so the fragment's own
 * lead: the renderer then prefers them by its own label matching, with none reimplemented here.
 */
export function withReferenceDefinitions(
  fragment: string,
  replyDefinitions: ReadonlyArray<string>,
): string {
  if (replyDefinitions.length === 0 || !fragment.includes("[")) return fragment;
  const definitions = new Set([...markdownReferenceDefinitions(fragment), ...replyDefinitions]);
  return `${[...definitions].join("\n")}\n\n${fragment}`;
}

// Start only at the beginning of a backtick run to avoid retrying every suffix.
const INLINE_CODE_SPAN = /(?<!`)`+([^`\r\n]+)`+/g;

// The native regex stops at whitespace; the shared classifier decides paths with spaces.
function isInlineCodeFileLink(code: string, fileLink: RegExp): boolean {
  return fileLink.test(code) || (/\s/.test(code) && inlineCodeFilePathCandidate(code) !== null);
}

export function markdownWithInlineFileLinks(markdown: string, fileLink: RegExp): string {
  return transformNativeMarkdown(markdown, fileLink, false);
}

function transformNativeMarkdown(
  markdown: string,
  fileLink: RegExp | undefined,
  tableBreaks: boolean,
): string {
  const breakTables = tableBreaks && mayHaveTableUnderText(markdown);
  let linkFiles = false;
  let linkWebUrls = false;
  for (const [, code] of markdown.matchAll(INLINE_CODE_SPAN)) {
    const trimmed = code!.trim();
    if (!linkFiles && fileLink && isInlineCodeFileLink(trimmed, fileLink)) {
      linkFiles = true;
    }
    if (!linkWebUrls && inlineCodeWebUrlCandidate(trimmed) !== null) {
      linkWebUrls = true;
    }
    if ((linkFiles || !fileLink) && linkWebUrls) break;
  }
  const linkProseFiles = fileLink !== undefined && absoluteFilePathMatches(markdown).length > 0;
  if (!linkFiles && !linkWebUrls && !linkProseFiles && !breakTables) return markdown;
  const edits: MarkdownEdit[] = [];
  const fileEdits: MarkdownEdit[] = [];
  let rewritesPipe = false;
  const visit = (node: MarkdownNode) => {
    if ((linkFiles || linkWebUrls) && node.type === "inlineCode") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      const escaped = node.value.replace(/[\\[\]&]/g, "\\$&");
      if (
        start !== undefined &&
        end !== undefined &&
        linkFiles &&
        fileLink !== undefined &&
        isInlineCodeFileLink(node.value, fileLink) &&
        parseMarkdownFileLink(node.value) !== null &&
        !/[<>]/.test(node.value)
      ) {
        const edit = {
          start,
          end,
          content: `[${escaped}](<${escaped}>)`,
        };
        edits.push(edit);
        fileEdits.push(edit);
        if (node.value.includes("|")) rewritesPipe = true;
      } else if (start !== undefined && end !== undefined && linkWebUrls) {
        const webUrl = inlineCodeWebUrlCandidate(node.value);
        if (webUrl !== null) {
          const edit = {
            start,
            end,
            content: `[\`${node.value}\`](<${webUrl}>)`,
          };
          edits.push(edit);
          fileEdits.push(edit);
          if (node.value.includes("|")) rewritesPipe = true;
        }
      }
    } else if (
      linkProseFiles &&
      node.type === "text" &&
      node.position?.start.offset !== undefined
    ) {
      const start = node.position.start.offset;
      const raw = markdown.slice(start, node.position.end.offset);
      for (const { index, path } of absoluteFilePathMatches(raw)) {
        // Source offsets stay valid for paths whose own text needs no Markdown decoding.
        if (raw !== node.value && /[\\&]/.test(path)) continue;
        const escaped = path.replace(/[\\[\]&]/g, "\\$&");
        const edit = {
          start: start + index,
          end: start + index + path.length,
          content: `[${escaped}](<${escaped}>)`,
        };
        edits.push(edit);
        fileEdits.push(edit);
      }
    } else if (node.type !== "link" && node.type !== "linkReference" && "children" in node)
      node.children.forEach((child, index) => {
        const previous = node.children[index - 1];
        const start = child.position?.start;
        if (
          breakTables &&
          child.type === "table" &&
          previous?.type === "paragraph" &&
          start?.offset !== undefined &&
          previous.position?.end.line === start.line - 1
        ) {
          let lineStart = start.offset;
          while (lineStart > 0 && !/[\r\n]/.test(markdown[lineStart - 1]!)) lineStart -= 1;
          // Replace only the container prefix, leaving cell edits disjoint from the table break.
          const [, header = "", , ending = "\n", markers = ""] =
            /^([ \t>]*)([^\r\n]*)(\r\n|\r|\n)([ \t>]*)/.exec(markdown.slice(lineStart)) ?? [];
          edits.push({
            start: lineStart,
            end: lineStart + header.length,
            content: `${markers.trimEnd()}${ending}${markers}`,
          });
        }
        visit(child);
      });
  };
  visit(parser.parse(markdown));
  // Rewritten pipes can change table structure, so preserve the original pass ordering.
  if (breakTables && rewritesPipe)
    return markdownWithTableBreaks(applyMarkdownEdits(markdown, fileEdits));
  return applyMarkdownEdits(markdown, edits);
}

// A delimiter row such as `|---|:--:|`, possibly inside a blockquote or list item.
function isTableDelimiterRow(line: string): boolean {
  if (!line.includes("-")) return false;
  const row = line.replace(/^[ \t>]+/, "").trim();
  return row
    .replace(/^\||\|$/g, "")
    .split("|")
    .every((cell) => /^:?-+:?$/.test(cell.trim()));
}

function mayHaveTableUnderText(markdown: string): boolean {
  if (!markdown.includes("|")) return false;
  const lines = markdown.split(/\r\n|\r|\n/);
  for (let index = 2; index < lines.length; index += 1) {
    if (isTableDelimiterRow(lines[index]!) && /[^\s>]/.test(lines[index - 2]!)) return true;
  }
  return false;
}

/** md4c starts tables only at paragraph starts; insert breaks to match GFM. */
export function markdownWithTableBreaks(markdown: string): string {
  return transformNativeMarkdown(markdown, undefined, true);
}

// `>` covers a destination continued on a blockquote line.
const WINDOWS_DESTINATION = /\](?:\(|:)[\s>]*<?(?:[A-Za-z]:[\\/]|\\\\)/;

interface DestinationToken {
  readonly start: { readonly offset: number };
  readonly end: { readonly offset: number };
}

/**
 * Markdown reads `C:\work\.t3` as `C:\work.t3`. Web keeps authored Windows destinations
 * literally (see `remarkKeepWindowsPaths` in shared), so escape their backslashes to give
 * both parsers here the same path.
 * Expects authored Markdown: already escaped output would be escaped twice.
 */
function markdownWithWindowsPathDestinations(markdown: string): string {
  // Skips the extra parse for the common message that has no Windows destination.
  if (!WINDOWS_DESTINATION.test(markdown)) return markdown;
  const edits: MarkdownEdit[] = [];
  function record(
    this: { resume(): string; sliceSerialize(token: DestinationToken): string },
    token: DestinationToken,
  ) {
    this.resume();
    const authored = this.sliceSerialize(token);
    if (!isWindowsAbsolutePath(authored) || !authored.includes("\\") || /[<>]/.test(authored))
      return;
    const start = token.start.offset;
    const end = token.end.offset;
    const escaped = authored.replaceAll("\\", "\\\\");
    // A bare destination ends at an unescaped `)`, so wrap it to keep `\)` inside.
    const angled = markdown[start - 1] === "<";
    edits.push({ start, end, content: angled ? escaped : `<${escaped}>` });
  }
  unified()
    .use(remarkParse)
    .use(remarkGfm, { singleTilde: false })
    .use(function (this: Processor) {
      (this.data().fromMarkdownExtensions ??= []).push({
        exit: { resourceDestinationString: record, definitionDestinationString: record },
      });
    })
    .parse(markdown);
  return applyMarkdownEdits(markdown, edits);
}

// Only a bare image paragraph gets a native image slot; a linked one would draw full width.
const isImage = (node: MarkdownNode) => node.type === "image" || node.type === "imageReference";
const isSpace = (node: MarkdownNode) =>
  node.type === "break" || (node.type === "text" && node.value.trim() === "");

/**
 * Native Markdown sizes an image as a block only when it starts its paragraph. These are the
 * images web puts on their own line: one alone on its source line, and the images that end a
 * paragraph after its text, like a screenshot after its caption. A row of those can't sit side
 * by side natively, so each gets its own paragraph.
 */
function markdownWithImageParagraphs(markdown: string): string {
  if (!markdown.includes("![")) return markdown;
  const edits = new Map<number, MarkdownEdit>();
  const split = (start: number, gap: string) => {
    const ending = /\r\n?|\n/.exec(gap)?.[0] ?? "\n";
    edits.set(start, { start, end: start + gap.length, content: ending.repeat(2) });
  };
  for (const block of parser.parse(markdown).children) {
    const blockStart = block.position?.start.offset;
    const blockEnd = block.position?.end.offset;
    if (block.type !== "paragraph" || blockStart === undefined || blockEnd === undefined) continue;
    let trailingStart: number | undefined;
    for (let index = block.children.length - 1; index >= 0; index--) {
      const child = block.children[index]!;
      if (isImage(child)) trailingStart = index;
      else if (!isSpace(child)) break;
    }
    block.children.forEach((child, index) => {
      const start = child.position?.start.offset;
      const end = child.position?.end.offset;
      if (!isImage(child) || start === undefined || end === undefined) return;
      const before = markdown.slice(blockStart, start);
      const after = markdown.slice(end, blockEnd);
      const ownsLine = /(?:^|\r|\n)[ \t]*$/.test(before) && /^[ \t]*\\?(?:\r\n?|\n|$)/.test(after);
      if (before.trim() && (ownsLine || (trailingStart !== undefined && index >= trailingStart))) {
        const gap = /[ \t]*(?:\\?(?:\r\n?|\n)[ \t]*)?$/.exec(before)![0];
        split(start - gap.length, gap);
      }
      if (ownsLine && after.trim()) split(end, /^[ \t]*\\?(?:\r\n?|\n)[ \t]*/.exec(after)![0]);
    });
  }
  return applyMarkdownEdits(
    markdown,
    [...edits.values()].sort((a, b) => a.start - b.start),
  );
}

// HTML wrappers can expose Markdown that wasn't in the first AST, so normalize them first.
function normalizedMarkdown(markdown: string): string {
  return markdownWithWindowsPathDestinations(markdownWithHtml(markdown));
}

export function markdownForNativeParsing(markdown: string): string {
  return fixCjkEmphasisBoundaries(markdownWithImageParagraphs(normalizedMarkdown(markdown)));
}

export function parseMarkdownDocument(markdown: string): Root {
  return parser.parse(normalizedMarkdown(markdown));
}

export function markdownForNativeRendering(markdown: string, fileLink: RegExp): string {
  return transformNativeMarkdown(markdownForNativeParsing(markdown), fileLink, true);
}

const MATH_SPAN_IN_TEXT = /\$\$[\s\S]*?\$\$|(?<!\\)\$(?!\s)(?:\\.|[^$\\\n])+(?<!\s)\$/g;

// Stop bare URLs before whitespace, delimiters, CJK/fullwidth/Arabic script punctuation, or smart quotes.
const BARE_HTTP_URL =
  /https?:\/\/(?:localhost(?::\d+)?|\[[0-9a-fA-F:]+\](?::\d+)?|[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?:\d+|[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+(?::\d+)?)(?:[/?#][^\s\x00-\x1f\x7f<>"'`|\\　-〿＀-￯،؛؟۔“”‘’—…]*)?/gi;

function countChar(value: string, char: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i += 1) {
    if (value[i] === char) count += 1;
  }
  return count;
}

function trimBareUrlTrailingPunctuation(rawUrl: string): string {
  let url = rawUrl;
  while (url.length > 0) {
    const last = url[url.length - 1]!;
    if ("?!.,:;*".includes(last)) {
      url = url.slice(0, -1);
      continue;
    }
    if (url.endsWith("~~") || url.endsWith("__")) {
      url = url.slice(0, -2);
      continue;
    }
    if (
      (last === ")" && countChar(url, ")") > countChar(url, "(")) ||
      (last === "]" && countChar(url, "]") > countChar(url, "[")) ||
      (last === "}" && countChar(url, "}") > countChar(url, "{"))
    ) {
      url = url.slice(0, -1);
      continue;
    }
    break;
  }
  return url;
}

/**
 * md4c only autolinks bare URLs bounded by ASCII whitespace or `({[`/`)}].!?,;:*_~'"`<>`, so
 * URLs next to CJK text/punctuation (`中文：https://...`, `（https://...）`, `https://...，请看`)
 * or closing emphasis render as unclickable plain text. Wrap bare http(s) URLs in CommonMark
 * angle-bracket autolinks (`<https://...>`) so md4c always parses them as tappable links.
 */
export function markdownWithNativeAutolinks(markdown: string): string {
  if (!/https?:\/\//i.test(markdown)) return markdown;
  const bomOffset = markdown.startsWith("\uFEFF") ? 1 : 0;
  const source = bomOffset ? markdown.slice(bomOffset) : markdown;
  const edits: MarkdownEdit[] = [];
  const visit = (node: MarkdownNode) => {
    if (node.type === "text") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start === undefined || end === undefined) return;
      const raw = source.slice(start, end);
      if (!/https?:\/\//i.test(raw)) return;
      const mathRanges: Array<readonly [number, number]> = [];
      if (raw.includes("$")) {
        for (const match of raw.matchAll(MATH_SPAN_IN_TEXT)) {
          if (match.index !== undefined) {
            mathRanges.push([match.index, match.index + match[0].length]);
          }
        }
      }
      for (const match of raw.matchAll(BARE_HTTP_URL)) {
        if (match.index === undefined) continue;
        const relStart = match.index;
        const absStart = bomOffset + start + relStart;
        const prev = absStart > 0 ? markdown[absStart - 1] : undefined;
        if (prev && (/[A-Za-z0-9+.-]/.test(prev) || prev === "<" || prev === "\\")) continue;
        if (prev === "(" && absStart > 1 && markdown[absStart - 2] === "]") continue;
        const url = trimBareUrlTrailingPunctuation(match[0]);
        if (!/^https?:\/\/[^/\s]+/i.test(url)) continue;
        const relEnd = relStart + url.length;
        if (mathRanges.some(([from, to]) => relStart < to && relEnd > from)) continue;
        edits.push({
          start: absStart,
          end: absStart + url.length,
          content: `<${url}>`,
        });
      }
      return;
    }
    if (
      node.type === "code" ||
      node.type === "inlineCode" ||
      node.type === "html" ||
      node.type === "link" ||
      node.type === "linkReference" ||
      node.type === "image" ||
      node.type === "imageReference" ||
      node.type === "definition"
    ) {
      return;
    }
    if ("children" in node) node.children.forEach(visit);
  };
  visit(bareUrlParser.parse(source));
  return applyMarkdownEdits(markdown, edits);
}

function hasOddPrecedingBackslashes(source: string, index: number): boolean {
  let count = 0;
  for (let i = index - 1; i >= 0 && source[i] === "\\"; i -= 1) count += 1;
  return count % 2 === 1;
}

/**
 * md4c renders paired single tildes (`~a~`) as strikethrough, corrupting numeric ranges
 * (`10~20ms`), CJK prose, and paths (`com~apple~CloudDocs`, `~/a`). Escape standalone single
 * tildes in prose text outside code, links, math, and GFM `~~strikethrough~~` spans.
 */
export function markdownWithEscapedSingleTildes(markdown: string): string {
  if (!markdown.includes("~")) return markdown;
  const edits: MarkdownEdit[] = [];
  const visit = (node: MarkdownNode) => {
    if (node.type === "text") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start === undefined || end === undefined) return;
      const raw = markdown.slice(start, end);
      if (!raw.includes("~")) return;
      const mathRanges: Array<readonly [number, number]> = [];
      if (raw.includes("$")) {
        for (const match of raw.matchAll(MATH_SPAN_IN_TEXT)) {
          if (match.index !== undefined) {
            mathRanges.push([match.index, match.index + match[0].length]);
          }
        }
      }
      for (let i = 0; i < raw.length; i += 1) {
        if (raw[i] !== "~") continue;
        if (raw[i - 1] === "~" || raw[i + 1] === "~") continue;
        if (hasOddPrecedingBackslashes(raw, i)) continue;
        if (mathRanges.some(([from, to]) => i >= from && i < to)) continue;
        edits.push({ start: start + i, end: start + i + 1, content: "\\~" });
      }
      return;
    }
    if (
      node.type === "code" ||
      node.type === "inlineCode" ||
      node.type === "html" ||
      node.type === "link" ||
      node.type === "linkReference" ||
      node.type === "image" ||
      node.type === "imageReference" ||
      node.type === "definition"
    ) {
      return;
    }
    if ("children" in node) node.children.forEach(visit);
  };
  visit(parser.parse(markdown));
  return applyMarkdownEdits(markdown, edits);
}

/** Native media slots only cover standalone images; nested file embeds must become links. */
export function markdownWithFileEmbeds(
  markdown: string,
  label: (href: string, standalone: boolean) => string | null,
): { markdown: string; fileHrefs: ReadonlySet<string> } {
  const fileHrefs = new Set<string>();
  if (!markdown.includes("![")) return { markdown, fileHrefs };
  const root = parser.parse(markdown);
  const topLevelBlocks = new Set<MarkdownNode>(root.children);
  const definitions = new Map<string, string>();
  const collect = (node: MarkdownNode) => {
    if (node.type === "definition") {
      const identifier = node.identifier.toUpperCase();
      if (!definitions.has(identifier)) definitions.set(identifier, node.url);
    }
    if ("children" in node) node.children.forEach(collect);
  };
  collect(root);
  const edits: Array<{ start: number; end: number; content: string }> = [];
  const visit = (node: MarkdownNode, standalone = false, insideLink = false) => {
    if (node.type === "image" || node.type === "imageReference") {
      const href =
        node.type === "image" ? node.url : definitions.get(node.identifier.toUpperCase());
      const name = href === undefined ? null : label(href, standalone);
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (href !== undefined && name !== null && start !== undefined && end !== undefined) {
        const text = name.replace(/[\\[\]`*_~|&<>]/g, "\\$&");
        const url = href.replace(/[\\&]/g, "\\$&").replace(/</g, "%3C").replace(/>/g, "%3E");
        edits.push({ start, end, content: insideLink ? text : `[${text}](<${url}>)` });
        fileHrefs.add(href);
      }
    }
    if ("children" in node)
      node.children.forEach((child) =>
        visit(
          child,
          node.type === "paragraph" && node.children.length === 1 && topLevelBlocks.has(node),
          insideLink || node.type === "link" || node.type === "linkReference",
        ),
      );
  };
  visit(root);
  const parts: string[] = [];
  let offset = 0;
  for (const edit of edits) {
    parts.push(markdown.slice(offset, edit.start), edit.content);
    offset = edit.end;
  }
  parts.push(markdown.slice(offset));
  return { markdown: parts.join(""), fileHrefs };
}

const DIRECTION_MARK = { ltr: "‎", rtl: "‏" } as const;

function proseText(node: MarkdownNode): string {
  if (node.type === "text") return node.value;
  if (node.type === "inlineCode" || node.type === "code") return " ";
  if (!("children" in node)) return "";
  const text = node.children.map(proseText).join("");
  return node.type === "paragraph" || node.type === "heading" || node.type === "tableCell"
    ? ` ${text} `
    : text;
}

// The native renderer scans inline code too when it picks a paragraph's direction.
function renderedText(node: MarkdownNode): string {
  if (node.type === "text" || node.type === "inlineCode") return node.value;
  if (!("children" in node)) return "";
  return node.children.map(renderedText).join("");
}

// A mark inside `[label]` or `<url>` would break the reference or autolink.
function firstLeafOffset(node: MarkdownNode): number | undefined {
  if (
    !("children" in node) ||
    node.children.length === 0 ||
    node.type === "link" ||
    node.type === "linkReference"
  ) {
    return node.position?.start.offset;
  }
  return firstLeafOffset(node.children[0]!);
}

/**
 * The native renderer gives each paragraph the direction of its first letter, so an Arabic
 * line that opens with an English name renders left to right. Like the web's
 * `rehypeTextDirection`, each top-level block follows the majority of its words, and a
 * paragraph whose first letter disagrees gets a direction mark that the renderer reads first.
 */
export function markdownWithTextDirection(markdown: string): string {
  // The parser decodes numeric character references, which can spell right-to-left letters.
  if (
    !hasRightToLeftLetter(markdown) &&
    !(markdown.includes("&#") && hasRightToLeftLetter(decodeHtmlEntities(markdown)))
  ) {
    return markdown;
  }
  const edits: MarkdownEdit[] = [];
  for (const block of parser.parse(markdown).children) {
    if (block.type === "code" || block.type === "html") continue;
    const direction = textDirection(proseText(block));
    if (!direction) continue;
    const mark = (node: MarkdownNode) => {
      if (node.type === "paragraph" || node.type === "heading" || node.type === "tableCell") {
        const offset = firstLeafOffset(node);
        const first = renderedText(node).match(/\p{L}/u)?.[0];
        if (offset !== undefined && first && textDirection(first) !== direction) {
          edits.push({ start: offset, end: offset, content: DIRECTION_MARK[direction] });
        }
        return;
      }
      if ("children" in node) node.children.forEach(mark);
    };
    mark(block);
  }
  return applyMarkdownEdits(markdown, edits);
}

const INLINE_CODE_HTTP_URL =
  /^https?:\/\/(?:localhost(?::\d+)?|\[[0-9a-fA-F:]+\](?::\d+)?|[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?:\d+|[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+(?::\d+)?)(?:[/?#][^\s\x00-\x1f\x7f<>"'`|\\]*)?$/i;

const INLINE_CODE_BARE_DOMAIN =
  /^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)(?::(\d{2,5}))?([/?#][^\s\x00-\x1f\x7f<>"'`|\\]*)?$/i;

const SAFE_WEB_TLDS = new Set([
  "ai",
  "agency",
  "app",
  "au",
  "biz",
  "blog",
  "bot",
  "ca",
  "ch",
  "chat",
  "cloud",
  "club",
  "cn",
  "co",
  "codes",
  "com",
  "date",
  "de",
  "design",
  "dev",
  "digital",
  "edu",
  "es",
  "eu",
  "fm",
  "fr",
  "fun",
  "gg",
  "gov",
  "hk",
  "host",
  "icu",
  "im",
  "info",
  "io",
  "jp",
  "kr",
  "media",
  "moe",
  "net",
  "news",
  "nl",
  "online",
  "org",
  "pub",
  "se",
  "sg",
  "shop",
  "site",
  "store",
  "studio",
  "tech",
  "tools",
  "tv",
  "tw",
  "uk",
  "us",
  "vip",
  "wiki",
  "xyz",
]);

// Two-letter ccTLDs that can collide with code property accesses (e.g. `user.id`, `arr.at`, `x.in`)
// are only treated as web domains when qualified by a subdomain or explicit `/path`.
const QUALIFIED_WEB_TLDS = new Set([
  "at",
  "be",
  "br",
  "cz",
  "dk",
  "fi",
  "id",
  "in",
  "is",
  "it",
  "ly",
  "me",
  "my",
  "no",
  "nz",
  "ph",
  "pl",
  "th",
  "to",
  "vn",
]);

/** Recognizes standalone URLs or web domains inside inline code spans (e.g. `` `calends.date` ``). */
export function inlineCodeWebUrl(code: string): string | null {
  if (!code || /\s/.test(code) || /[<>'"`\\]/.test(code)) return null;
  if (INLINE_CODE_HTTP_URL.test(code)) return code;
  if (code.startsWith(".") || code.startsWith("/") || code.includes("://") || code.includes("..")) {
    return null;
  }
  const match = INLINE_CODE_BARE_DOMAIN.exec(code);
  if (!match) return null;
  const host = match[1]!.toLowerCase();
  const suffix = match[3] ?? "";
  const labels = host.split(".");
  if (labels.length < 2) return null;
  if (/^v\d+$/i.test(labels[0]!) || labels.every((label) => /^\d+$/.test(label))) return null;
  const tld = labels[labels.length - 1]!;
  if (SAFE_WEB_TLDS.has(tld)) return `https://${code}`;
  if (QUALIFIED_WEB_TLDS.has(tld) && (labels.length >= 3 || suffix.startsWith("/"))) {
    return `https://${code}`;
  }
  return null;
}

export interface PreparedNativeMarkdown {
  readonly markdown: string;
  readonly fileHrefs: ReadonlySet<string>;
  readonly inlineCodeUrls: ReadonlySet<string>;
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const PREPARED_MARKDOWN_CACHE_LIMIT = 256;
const preparedMarkdownCache = new Map<string, PreparedNativeMarkdown>();

function readPreparedCache(key: string): PreparedNativeMarkdown | undefined {
  const cached = preparedMarkdownCache.get(key);
  if (!cached) return undefined;
  preparedMarkdownCache.delete(key);
  preparedMarkdownCache.set(key, cached);
  return cached;
}

function writePreparedCache(key: string, value: PreparedNativeMarkdown): void {
  if (preparedMarkdownCache.size >= PREPARED_MARKDOWN_CACHE_LIMIT) {
    const oldest = preparedMarkdownCache.keys().next().value;
    if (oldest !== undefined) preparedMarkdownCache.delete(oldest);
  }
  preparedMarkdownCache.set(key, value);
}

/**
 * Unified single-AST-pass native Markdown preparation with a bounded LRU cache so scrolling back
 * through long sessions avoids re-parsing completed messages on Hermes.
 */
export function prepareNativeMarkdown(
  rawMarkdown: string,
  fileLink: RegExp,
  fileEmbedLabel?: (href: string, standalone: boolean) => string | null,
): PreparedNativeMarkdown {
  const canCache = !rawMarkdown.includes("![");
  if (canCache) {
    const cached = readPreparedCache(rawMarkdown);
    if (cached) return cached;
  }

  const normalized = markdownForNativeParsing(rawMarkdown);
  const breakTables = mayHaveTableUnderText(normalized);
  const hasBackticks = normalized.includes("`");
  const hasProseFiles = absoluteFilePathMatches(normalized).length > 0;
  const hasHttpUrls = /https?:\/\//i.test(normalized);
  const hasTildes = normalized.includes("~");
  const hasImageEmbeds = fileEmbedLabel !== undefined && normalized.includes("![");

  let resultMarkdown = normalized;
  const fileHrefs = new Set<string>();
  const candidateInlineCodeUrls = new Set<string>();
  const explicitLinkUrls = new Set<string>();

  if (hasBackticks || hasProseFiles || breakTables || hasHttpUrls || hasTildes || hasImageEmbeds) {
    const bomOffset = normalized.startsWith("\uFEFF") ? 1 : 0;
    const source = bomOffset ? normalized.slice(bomOffset) : normalized;
    const root = parser.parse(source);
    const topLevelBlocks = hasImageEmbeds ? new Set<MarkdownNode>(root.children) : undefined;
    const definitions = new Map<string, string>();
    if (hasImageEmbeds) {
      const collectDefs = (node: MarkdownNode) => {
        if (node.type === "definition") {
          const identifier = node.identifier.toUpperCase();
          if (!definitions.has(identifier)) definitions.set(identifier, node.url);
        }
        if ("children" in node) node.children.forEach(collectDefs);
      };
      collectDefs(root);
    }

    const edits: MarkdownEdit[] = [];
    let rewritesPipe = false;

    const visit = (node: MarkdownNode, standaloneImage = false, inLink = false) => {
      if (node.type === "inlineCode") {
        if (inLink) return;
        const start = node.position?.start.offset;
        const end = node.position?.end.offset;
        if (start === undefined || end === undefined) return;
        const absStart = bomOffset + start;
        const absEnd = bomOffset + end;
        if (
          isInlineCodeFileLink(node.value, fileLink) &&
          parseMarkdownFileLink(node.value) !== null &&
          !/[<>]/.test(node.value)
        ) {
          const escaped = node.value.replace(/[\\[\]&]/g, "\\$&");
          edits.push({ start: absStart, end: absEnd, content: `[${escaped}](<${escaped}>)` });
          if (node.value.includes("|")) rewritesPipe = true;
          return;
        }
        const webUrl = inlineCodeWebUrl(node.value);
        if (webUrl !== null) {
          const rawCodeSpan = normalized.slice(absStart, absEnd);
          edits.push({
            start: absStart,
            end: absEnd,
            content: `[${rawCodeSpan}](${markdownDestination(webUrl)})`,
          });
          candidateInlineCodeUrls.add(webUrl);
        }
        return;
      }

      if (node.type === "link") {
        const start = node.position?.start.offset;
        const end = node.position?.end.offset;
        if (hasHttpUrls && start !== undefined && end !== undefined) {
          const absStart = bomOffset + start;
          const absEnd = bomOffset + end;
          const raw = normalized.slice(absStart, absEnd);
          // Wrap GFM-autolinked bare URLs in `<...>` so md4c also links them next to CJK text.
          if (!raw.startsWith("[") && !raw.startsWith("<") && /^https?:\/\//i.test(raw)) {
            const match = BARE_HTTP_URL.exec(raw);
            BARE_HTTP_URL.lastIndex = 0;
            if (match && match.index === 0) {
              const url = trimBareUrlTrailingPunctuation(match[0]);
              if (/^https?:\/\/[^/\s]+/i.test(url)) {
                edits.push({
                  start: absStart,
                  end: absStart + url.length,
                  content: `<${url}>`,
                });
                explicitLinkUrls.add(url);
                return;
              }
            }
          }
        }
        explicitLinkUrls.add(node.url);
        if (hasImageEmbeds && "children" in node) {
          node.children.forEach((child) => visit(child, false, true));
        }
        return;
      }

      if (node.type === "linkReference") {
        if (hasImageEmbeds && "children" in node) {
          node.children.forEach((child) => visit(child, false, true));
        }
        return;
      }

      if (node.type === "image" || node.type === "imageReference") {
        if (!hasImageEmbeds || !fileEmbedLabel) return;
        const href =
          node.type === "image" ? node.url : definitions.get(node.identifier.toUpperCase());
        const name = href === undefined ? null : fileEmbedLabel(href, standaloneImage);
        const start = node.position?.start.offset;
        const end = node.position?.end.offset;
        if (href !== undefined && name !== null && start !== undefined && end !== undefined) {
          const text = name.replace(/[\\[\]`*_~|&<>]/g, "\\$&");
          const url = href.replace(/[\\&]/g, "\\$&").replace(/</g, "%3C").replace(/>/g, "%3E");
          edits.push({
            start: bomOffset + start,
            end: bomOffset + end,
            content: inLink ? text : `[${text}](<${url}>)`,
          });
          fileHrefs.add(href);
        }
        return;
      }

      if (node.type === "code" || node.type === "html" || node.type === "definition") {
        return;
      }

      if (node.type === "text") {
        if (inLink) return;
        const start = node.position?.start.offset;
        const end = node.position?.end.offset;
        if (start === undefined || end === undefined) return;
        const raw = source.slice(start, end);
        const needFile = hasProseFiles;
        const needUrl = hasHttpUrls && /https?:\/\//i.test(raw);
        const needTilde = hasTildes && raw.includes("~");
        if (!needFile && !needUrl && !needTilde) return;

        const mathRanges: Array<readonly [number, number]> = [];
        if ((needUrl || needTilde) && raw.includes("$")) {
          for (const match of raw.matchAll(MATH_SPAN_IN_TEXT)) {
            if (match.index !== undefined) {
              mathRanges.push([match.index, match.index + match[0].length]);
            }
          }
        }

        const localEdits: MarkdownEdit[] = [];
        const coveredRanges: Array<readonly [number, number]> = [];
        const overlapsCovered = (from: number, to: number) =>
          coveredRanges.some(([cStart, cEnd]) => from < cEnd && to > cStart);

        if (needUrl) {
          for (const match of raw.matchAll(BARE_HTTP_URL)) {
            if (match.index === undefined) continue;
            const relStart = match.index;
            const absStart = bomOffset + start + relStart;
            const prev = absStart > 0 ? normalized[absStart - 1] : undefined;
            if (prev && (/[A-Za-z0-9+.-]/.test(prev) || prev === "<" || prev === "\\")) continue;
            if (prev === "(" && absStart > 1 && normalized[absStart - 2] === "]") continue;
            const url = trimBareUrlTrailingPunctuation(match[0]);
            if (!/^https?:\/\/[^/\s]+/i.test(url)) continue;
            const relEnd = relStart + url.length;
            if (mathRanges.some(([from, to]) => relStart < to && relEnd > from)) continue;
            coveredRanges.push([relStart, relEnd]);
            explicitLinkUrls.add(url);
            localEdits.push({
              start: absStart,
              end: absStart + url.length,
              content: `<${url}>`,
            });
          }
        }

        if (needFile) {
          for (const { index, path } of absoluteFilePathMatches(raw)) {
            if (raw !== node.value && /[\\&]/.test(path)) continue;
            const relEnd = index + path.length;
            if (overlapsCovered(index, relEnd)) continue;
            coveredRanges.push([index, relEnd]);
            const escaped = path.replace(/[\\[\]&]/g, "\\$&");
            localEdits.push({
              start: bomOffset + start + index,
              end: bomOffset + start + relEnd,
              content: `[${escaped}](<${escaped}>)`,
            });
          }
        }

        if (needTilde) {
          for (let i = 0; i < raw.length; i += 1) {
            if (raw[i] !== "~") continue;
            if (raw[i - 1] === "~" || raw[i + 1] === "~") continue;
            if (hasOddPrecedingBackslashes(raw, i)) continue;
            if (mathRanges.some(([from, to]) => i >= from && i < to)) continue;
            if (overlapsCovered(i, i + 1)) continue;
            localEdits.push({
              start: bomOffset + start + i,
              end: bomOffset + start + i + 1,
              content: "\\~",
            });
          }
        }

        if (localEdits.length > 1) {
          localEdits.sort((a, b) => a.start - b.start);
        }
        for (const edit of localEdits) edits.push(edit);
        return;
      }

      if ("children" in node) {
        const isStandaloneParagraph =
          topLevelBlocks !== undefined &&
          node.type === "paragraph" &&
          node.children.length === 1 &&
          topLevelBlocks.has(node);
        node.children.forEach((child, index) => {
          const previous = node.children[index - 1];
          const childStart = child.position?.start;
          if (
            breakTables &&
            child.type === "table" &&
            previous?.type === "paragraph" &&
            childStart?.offset !== undefined &&
            previous.position?.end.line === childStart.line - 1
          ) {
            let lineStart = bomOffset + childStart.offset;
            while (lineStart > 0 && !/[\r\n]/.test(normalized[lineStart - 1]!)) lineStart -= 1;
            const [, header = "", , ending = "\n", markers = ""] =
              /^([ \t>]*)([^\r\n]*)(\r\n|\r|\n)([ \t>]*)/.exec(normalized.slice(lineStart)) ?? [];
            edits.push({
              start: lineStart,
              end: lineStart + header.length,
              content: `${markers.trimEnd()}${ending}${markers}`,
            });
          }
          visit(child, isStandaloneParagraph, inLink);
        });
      }
    };

    visit(root);
    if (edits.length > 1) {
      edits.sort((a, b) => a.start - b.start);
    }
    resultMarkdown = applyMarkdownEdits(normalized, edits);
    if (breakTables && rewritesPipe) {
      resultMarkdown = markdownWithTableBreaks(resultMarkdown);
    }
  }

  resultMarkdown = markdownWithTextDirection(resultMarkdown);
  let inlineCodeUrls: ReadonlySet<string> = EMPTY_STRING_SET;
  if (candidateInlineCodeUrls.size > 0) {
    const filtered = new Set<string>();
    for (const url of candidateInlineCodeUrls) {
      if (!explicitLinkUrls.has(url)) filtered.add(url);
    }
    if (filtered.size > 0) inlineCodeUrls = filtered;
  }

  const prepared: PreparedNativeMarkdown = {
    markdown: resultMarkdown,
    fileHrefs: fileHrefs.size > 0 ? fileHrefs : EMPTY_STRING_SET,
    inlineCodeUrls,
  };
  if (canCache) {
    writePreparedCache(rawMarkdown, prepared);
  }
  return prepared;
}
