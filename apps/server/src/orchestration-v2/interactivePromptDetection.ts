export type InteractivePromptKind = "credential" | "confirmation" | "continue" | "selection";

export interface DetectedInteractivePrompt {
  readonly kind: InteractivePromptKind;
  readonly promptLine: string;
}

const MAX_TAIL_CHARS = 4096;
const MAX_PROMPT_LINE_CHARS = 220;

// Matches ANSI CSI sequences, OSC sequences, and 2-byte ESC sequences.
const ANSI_ESCAPE_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const CONTROL_NOISE_RE = /[\x00\x07\x08]/g;

const CREDENTIAL_PROMPT_EN_RE =
  /^(?:\[sudo\]\s*)?(?:(?:please\s+)?(?:enter|input|type|provide)\s+)?(?:[^\s:]{1,80}'s\s+|(?:(?:your|the|new|current|old|sudo|root|admin|system|login|account|user(?:name)?|ssh|gpg|pgp|keychain|vault|keyring|master|db|database|proxy|api|access|auth(?:entication)?|security|mfa|2fa|otp|verification|one[- ]time)\s+){0,3})(?:password|passphrase|passcode|pin|otp|token|secret|username|login|email|(?:verification|security|auth(?:entication)?|one[- ]time)\s+code)(?:\s*\([^)]{1,20}\))?(?:\s+for\s+[^\n]{1,120})?\s*[:?]\s*$/i;

const CREDENTIAL_PROMPT_ZH_RE =
  /^(?:请)?(?:输入|键入)?[^:\n：？?]{0,24}(?:密码|口令|密钥|通行短语|验证码|令牌|用户名)\s*[:：?？]\s*$/;

// Inline choice suffixes (without trailing newline) can omit `?`, e.g. `Continue [y/N]: `.
const CHOICE_SUFFIX_INLINE_RE =
  /(?:\[(?:y\/n|n\/y|yes\/no|no\/yes|y\/n\/[a-z])\]|\((?:y\/n|n\/y|yes\/no|no\/yes|y\/n\/[a-z])\))\s*[:：?？]?\s*$/i;

// After a trailing newline, require a question mark so log lines like `feature flag default [y/n]\n` never match.
const CHOICE_SUFFIX_NEWLINE_RE =
  /[?？]\s*(?:\[(?:y\/n|n\/y|yes\/no|no\/yes|y\/n\/[a-z]|[yn])\]|\((?:y\/n|n\/y|yes\/no|no\/yes|y\/n\/[a-z]|[yn])\))\s*[:：?？]?\s*$/i;

const SINGLE_CHOICE_QUESTION_RE = /\?\s*(?:\([yn]\)|\[[yn]\])\s*$/i;

const CONFIRMATION_EN_RE =
  /^(?:are you sure|do you want to (?:continue|proceed|overwrite|replace|delete|remove|install|uninstall|trust|connect|accept|abort|retry)|would you like to (?:continue|proceed|overwrite|replace|delete|remove|install|uninstall)|continue connecting|ok to (?:continue|proceed|overwrite|delete|install|uninstall)|proceed\b|overwrite\b|replace\b|confirm\b)[^.\n]{0,120}\?\s*(?:\([^)]{1,24}\)|\[[^\]]{1,24}\])?\s*$/i;

const CONFIRMATION_ZH_RE =
  /^(?:是否|确定|确认)(?:要)?(?:继续|执行|覆盖|替换|删除|移除|安装|卸载|信任|连接)[^。\n]{0,40}[?？]\s*(?:\([^)]{1,16}\)|\[[^\]]{1,16}\])?\s*$/;

// Anchored so test logs like `PASS docs: Press enter to continue\n` do not false-positive.
const CONTINUE_EN_RE =
  /^(?:(?:==>|[>•*-])\s+)?press\s+(?:any\s+key|enter|return|return\/enter|enter\/return|<enter>|<return>|space)(?:\s+to\s+continue|\s+when\s+ready)?(?:\s+or\s+[^.\n]{1,50})?\s*(?:\.{1,3}|[.:!…])?\s*$/i;

const CONTINUE_ZH_RE =
  /^(?:(?:==>|[>•*-])\s+)?按(?:任意键|回车键?|Enter)[^。\n]{0,20}(?:继续)?\s*(?:\.{1,3}|[。.:：!…])?\s*$/i;

const PAGER_STALL_RE =
  /^(?:\(END\)|--More--(?:\(\d+%\))?|lines\s+\d+-\d+(?:\/\d+)?(?:\s+\(END\))?)$/;

const SELECTION_EN_RE =
  /^(?:(?:please\s+)?(?:enter\s+(?:your\s+)?choice|select\s+(?:an?\s+)?option|choose\s+(?:an?\s+)?option|pick\s+one))\s*(?:\([^)]{1,24}\)|\[[^\]]{1,24}\])?\s*[:?]\s*$/i;

const SELECTION_ZH_RE = /^请选择[^:\n：？?]{0,24}[:：?？]\s*$/;

const MENU_CURSOR_LINE_RE = /^[❯›>]\s+\S/;
const MENU_NAV_HINT_RE =
  /(?:use\s+(?:the\s+)?arrow\s+keys|↑\s*\/?\s*↓|up\/down\s+arrows|press\s+enter\s+to\s+(?:select|confirm)|使用方向键|上下键选择)/i;

const TIMESTAMP_OR_BARE_URL_RE = /^(?:https?:\/\/|\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2})/;

/** Detaches V8 sliced strings so bounded tails cannot retain multi-megabyte output chunks. */
function detachShortString(value: string): string {
  return value.length === 0 ? "" : Buffer.from(value, "utf8").toString("utf8");
}

/**
 * Keeps a bounded, detached rolling suffix of command output for prompt inspection
 * without retaining unbounded build logs or parent V8 sliced strings in memory.
 */
export function appendCommandOutputTail(existing: string, chunk: string): string {
  if (chunk.length === 0) return existing;
  if (chunk.length >= MAX_TAIL_CHARS) {
    return detachShortString(chunk.slice(-MAX_TAIL_CHARS));
  }
  const combined = existing.length === 0 ? chunk : existing + chunk;
  if (combined.length <= MAX_TAIL_CHARS) return combined;
  return detachShortString(combined.slice(-MAX_TAIL_CHARS));
}

function collapseCarriageReturnLine(rawLine: string): string {
  const crSegments = rawLine.split("\r");
  for (let i = crSegments.length - 1; i >= 0; i -= 1) {
    const segment = (crSegments[i] ?? "").trim();
    if (segment.length > 0) return segment;
  }
  return "";
}

/**
 * Strips ANSI escape codes and normalizes carriage-return overwrites on the last
 * visible terminal line.
 */
export function extractLastVisibleTerminalLine(output: string): {
  readonly line: string;
  readonly recentLines: ReadonlyArray<string>;
  readonly hasTrailingNewline: boolean;
} {
  const tail = output.length <= MAX_TAIL_CHARS ? output : output.slice(-MAX_TAIL_CHARS);
  const cleaned = tail
    .replace(ANSI_ESCAPE_RE, "")
    .replace(CONTROL_NOISE_RE, "")
    .replaceAll("\r\n", "\n");

  const hasTrailingNewline = cleaned.endsWith("\n");
  const lines = cleaned.split("\n");

  const recent: Array<string> = [];
  for (let i = lines.length - 1; i >= 0 && recent.length < 8; i -= 1) {
    const visible = collapseCarriageReturnLine(lines[i] ?? "");
    if (visible.length > 0) {
      recent.push(visible);
    }
  }
  recent.reverse();

  return {
    line: recent[recent.length - 1] ?? "",
    recentLines: recent,
    hasTrailingNewline,
  };
}

/**
 * Detects whether the tail of a silent command's output strongly resembles a
 * blocking interactive terminal prompt (password, confirmation, press-enter, pager, menu)
 * using general prompt morphology rather than enumerating specific CLI names.
 */
export function detectInteractivePrompt(output: string): DetectedInteractivePrompt | undefined {
  if (output.length === 0) return undefined;
  const { line, recentLines, hasTrailingNewline } = extractLastVisibleTerminalLine(output);
  if (line.length === 0 || line.length > MAX_PROMPT_LINE_CHARS) return undefined;
  if (TIMESTAMP_OR_BARE_URL_RE.test(line)) return undefined;

  if (CONFIRMATION_EN_RE.test(line) || CONFIRMATION_ZH_RE.test(line)) {
    return { kind: "confirmation", promptLine: line };
  }
  if (
    hasTrailingNewline ? CHOICE_SUFFIX_NEWLINE_RE.test(line) : CHOICE_SUFFIX_INLINE_RE.test(line)
  ) {
    return { kind: "confirmation", promptLine: line };
  }
  if (!hasTrailingNewline && SINGLE_CHOICE_QUESTION_RE.test(line)) {
    return { kind: "confirmation", promptLine: line };
  }
  if (CONTINUE_EN_RE.test(line) || CONTINUE_ZH_RE.test(line)) {
    return { kind: "continue", promptLine: line };
  }

  // Multi-line interactive TUI menus show a cursor indicator alongside a navigation hint.
  if (
    recentLines.length >= 2 &&
    recentLines.some((entry) => MENU_CURSOR_LINE_RE.test(entry)) &&
    recentLines.some((entry) => MENU_NAV_HINT_RE.test(entry))
  ) {
    return { kind: "selection", promptLine: line };
  }

  // Credential, pager, and inline selection prompts wait inline without a trailing newline.
  if (hasTrailingNewline) return undefined;

  if (PAGER_STALL_RE.test(line)) {
    return { kind: "continue", promptLine: line };
  }
  if (CREDENTIAL_PROMPT_EN_RE.test(line) || CREDENTIAL_PROMPT_ZH_RE.test(line)) {
    return { kind: "credential", promptLine: line };
  }
  if (SELECTION_EN_RE.test(line) || SELECTION_ZH_RE.test(line)) {
    return { kind: "selection", promptLine: line };
  }

  return undefined;
}
