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
  /^(?:\[sudo\]\s*)?(?:(?:please\s+)?(?:enter|input|type|provide)\s+)?(?:(?:your|the|new|current|old|sudo|root|admin|system|login|account|user(?:name)?|ssh|gpg|pgp|keychain|vault|keyring|master|db|database|proxy|api|access|auth(?:entication)?|security|mfa|2fa|otp|verification|one[- ]time)\s+){0,3}(?:password|passphrase|passcode|pin|otp|token|secret|username|login|email|(?:verification|security|auth(?:entication)?|one[- ]time)\s+code)(?:\s*\([^)]{1,20}\))?(?:\s+for\s+[^\n]{1,120})?\s*[:?]\s*$/i;

const CREDENTIAL_PROMPT_ZH_RE =
  /^(?:请)?(?:输入|键入)?[^:\n：？?]{0,24}(?:密码|口令|密钥|通行短语|验证码|令牌|用户名)\s*[:：?？]\s*$/;

const CHOICE_SUFFIX_RE =
  /(?:\[(?:y\/n|n\/y|yes\/no|no\/yes|y\/n\/[a-z])\]|\((?:y\/n|n\/y|yes\/no|no\/yes|y\/n\/[a-z])\))\s*[:：?？]?\s*$/i;

const CONFIRMATION_EN_RE =
  /^(?:are you sure|do you want to (?:continue|proceed|overwrite|replace|delete|remove|install|uninstall|trust|connect|accept|abort|retry)|would you like to (?:continue|proceed|overwrite|replace|delete|remove|install|uninstall)|continue connecting|proceed\b|overwrite\b|replace\b|confirm\b)[^.\n]{0,120}\?\s*(?:\([^)]{1,24}\)|\[[^\]]{1,24}\])?\s*$/i;

const CONFIRMATION_ZH_RE =
  /^(?:是否|确定|确认)(?:要)?(?:继续|执行|覆盖|替换|删除|移除|安装|卸载|信任|连接)[^。\n]{0,40}[?？]\s*(?:\([^)]{1,16}\)|\[[^\]]{1,16}\])?\s*$/;

const CONTINUE_EN_RE =
  /press\s+(?:any\s+key|enter|return|return\/enter|enter\/return|<enter>|<return>|space)(?:\s+to\s+continue|\s+when\s+ready)?(?:\s+or\s+[^.\n]{1,50})?\s*(?:\.{1,3}|[.:!…])?\s*$/i;

const CONTINUE_ZH_RE =
  /^按(?:任意键|回车键?|Enter)[^。\n]{0,20}(?:继续)?\s*(?:\.{1,3}|[。.:：!…])?\s*$/i;

const SELECTION_EN_RE =
  /^(?:(?:please\s+)?(?:enter\s+(?:your\s+)?choice|select\s+(?:an?\s+)?option|choose\s+(?:an?\s+)?option|pick\s+one))\s*(?:\([^)]{1,24}\)|\[[^\]]{1,24}\])?\s*[:?]\s*$/i;

const SELECTION_ZH_RE = /^请选择[^:\n：？?]{0,24}[:：?？]\s*$/;

const TIMESTAMP_OR_BARE_URL_RE = /^(?:https?:\/\/|\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2})/;

/**
 * Keeps a bounded rolling suffix of command output for prompt inspection without
 * retaining unbounded build logs in memory.
 */
export function appendCommandOutputTail(existing: string, chunk: string): string {
  if (chunk.length === 0) return existing;
  const combined = existing.length === 0 ? chunk : existing + chunk;
  return combined.length <= MAX_TAIL_CHARS ? combined : combined.slice(-MAX_TAIL_CHARS);
}

/**
 * Strips ANSI escape codes and normalizes carriage-return overwrites on the last
 * visible terminal line.
 */
export function extractLastVisibleTerminalLine(output: string): {
  readonly line: string;
  readonly hasTrailingNewline: boolean;
} {
  const tail = output.length <= MAX_TAIL_CHARS ? output : output.slice(-MAX_TAIL_CHARS);
  const cleaned = tail
    .replace(ANSI_ESCAPE_RE, "")
    .replace(CONTROL_NOISE_RE, "")
    .replaceAll("\r\n", "\n");

  const hasTrailingNewline = cleaned.endsWith("\n");
  const lines = cleaned.split("\n");

  // Walk backward to the last non-whitespace line (skipping trailing blank lines).
  let rawLastLine = "";
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const candidate = lines[i] ?? "";
    if (candidate.trim().length > 0) {
      rawLastLine = candidate;
      break;
    }
  }
  if (rawLastLine.length === 0) {
    return { line: "", hasTrailingNewline };
  }

  // Raw `\r` overwrites the current line (spinners, progress bars); keep the last non-empty segment.
  const crSegments = rawLastLine.split("\r");
  let visible = "";
  for (let i = crSegments.length - 1; i >= 0; i -= 1) {
    const segment = crSegments[i] ?? "";
    if (segment.trim().length > 0) {
      visible = segment.trim();
      break;
    }
  }
  return { line: visible, hasTrailingNewline };
}

/**
 * Detects whether the tail of a silent command's output strongly resembles a
 * blocking interactive terminal prompt (password, confirmation, press-enter, menu)
 * using general prompt morphology rather than enumerating specific CLI names.
 */
export function detectInteractivePrompt(output: string): DetectedInteractivePrompt | undefined {
  if (output.length === 0) return undefined;
  const { line, hasTrailingNewline } = extractLastVisibleTerminalLine(output);
  if (line.length === 0 || line.length > MAX_PROMPT_LINE_CHARS) return undefined;
  if (TIMESTAMP_OR_BARE_URL_RE.test(line)) return undefined;

  // Confirmation and press-enter prompts occasionally print a trailing newline.
  if (
    CHOICE_SUFFIX_RE.test(line) ||
    CONFIRMATION_EN_RE.test(line) ||
    CONFIRMATION_ZH_RE.test(line)
  ) {
    return { kind: "confirmation", promptLine: line };
  }
  if (CONTINUE_EN_RE.test(line) || CONTINUE_ZH_RE.test(line)) {
    return { kind: "continue", promptLine: line };
  }

  // Credential and selection prompts wait inline without a trailing newline.
  if (hasTrailingNewline) return undefined;

  if (CREDENTIAL_PROMPT_EN_RE.test(line) || CREDENTIAL_PROMPT_ZH_RE.test(line)) {
    return { kind: "credential", promptLine: line };
  }
  if (SELECTION_EN_RE.test(line) || SELECTION_ZH_RE.test(line)) {
    return { kind: "selection", promptLine: line };
  }

  return undefined;
}
