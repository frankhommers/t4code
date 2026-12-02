import type { UsageProviderKind } from "@t3tools/contracts";

import { formatCodexModelName, formatModelSlugName } from "./model.ts";
import { matchProviderBrandIconId, type ProviderBrandIconId } from "./providerBrandIcons.ts";

export interface UsageModelPresentation {
  /** Human-readable model name (e.g. "Gemini 4 Neon", "Claude Opus 5.5", "GPT-6.2-Sol"). */
  readonly displayName: string;
  /** Stripped routing/gateway prefix when present (e.g. "group/auto", "anthropic"). */
  readonly routePrefix: string | null;
  /** Vendor brand icon matched from the model family first, or null to fall back to the harness icon. */
  readonly brandIconId: ProviderBrandIconId | null;
}

const KNOWN_MODEL_FAMILY_PREFIX =
  /^(claude|gemini|gpt|grok|composer|deepseek|qwen|kimi|moonshot|glm|chatglm|minimax|doubao|o[134])(?=[-.\d]|$)/i;

const KNOWN_ROUTING_PREFIX = /^(auto|default|fast|smart|route|router|proxy)-(.+)$/i;

const DOT_VENDOR_PREFIX =
  /^(openai|anthropic|google|xai|deepseek|qwen|moonshot|zhipu|minimax)\.(.+)$/i;

const MODEL_BRAND_MATCHERS: ReadonlyArray<readonly [RegExp, ProviderBrandIconId]> = [
  [/^(?:gpt(?:[-.\d]|$)|o[134](?:-|$)|chatgpt|codex)|\bgpt-/i, "openai"],
  [/^claude(?:[-.\d]|$)|\bclaude-/i, "claude"],
  [/^gemini(?:[-.\d]|$)|\bgemini-/i, "gemini"],
  [/^grok(?:[-.\d]|$)|\bgrok-/i, "grok"],
  [/^composer(?:[-.\d]|$)/i, "cursor"],
  [/^deepseek(?:[-.\d]|$)|\bdeepseek-/i, "deepseek"],
  [/^qwen/i, "qwen"],
  [/^kimi(?:[-.\d]|$)|\bmoonshot\b/i, "kimi"],
  [/^(?:chat)?glm(?:[-.\d]|$)|\bzhipu\b/i, "zhipu"],
  [/^minimax(?:[-.\d]|$)/i, "minimax"],
  [/^doubao(?:[-.\d]|$)/i, "doubao"],
];

function splitRouteAndCore(rawModel: string): {
  readonly routePrefix: string | null;
  readonly core: string;
} {
  const parts: string[] = [];
  let core = rawModel.trim();

  const lastSlash = core.lastIndexOf("/");
  if (lastSlash > 0 && lastSlash < core.length - 1) {
    const slashPrefix = core.slice(0, lastSlash).trim();
    const afterSlash = core.slice(lastSlash + 1).trim();
    if (slashPrefix.length > 0 && afterSlash.length > 0) {
      parts.push(slashPrefix);
      core = afterSlash;
    }
  }

  const dotMatch = DOT_VENDOR_PREFIX.exec(core);
  if (dotMatch && dotMatch[1] && dotMatch[2] && KNOWN_MODEL_FAMILY_PREFIX.test(dotMatch[2])) {
    parts.push(dotMatch[1]);
    core = dotMatch[2];
  }

  const routeMatch = KNOWN_ROUTING_PREFIX.exec(core);
  if (
    routeMatch &&
    routeMatch[1] &&
    routeMatch[2] &&
    KNOWN_MODEL_FAMILY_PREFIX.test(routeMatch[2])
  ) {
    parts.push(routeMatch[1]);
    core = routeMatch[2];
  }

  return {
    routePrefix: parts.length > 0 ? parts.join("/") : null,
    core,
  };
}

function capitalizeSegment(segment: string): string {
  if (/^[rv]\d/i.test(segment) || /^k\d/i.test(segment) || /^m\d/i.test(segment)) {
    return segment.charAt(0).toUpperCase() + segment.slice(1);
  }
  return segment.charAt(0).toUpperCase() + segment.slice(1);
}

function formatThirdPartyModelCore(core: string): string | null {
  // Legacy Claude 3.x ordering: claude-3-5-sonnet(-20241022) -> Claude 3.5 Sonnet (20241022)
  const legacyClaude = /^claude-(\d+)-(\d{1,2})-(opus|sonnet|haiku|fable)(?:-(.+))?$/i.exec(core);
  if (legacyClaude) {
    const [, major, minor, family, rest] = legacyClaude;
    const base = `Claude ${major}.${minor} ${capitalizeSegment(family!.toLowerCase())}`;
    if (!rest) return base;
    return `${base} ${rest
      .split("-")
      .map((part) => capitalizeSegment(part))
      .join(" ")}`;
  }

  const grokNamed = /^grok-([a-z][a-z0-9]*(?:-[a-z0-9.]+)*)$/i.exec(core);
  if (grokNamed && grokNamed[1]) {
    return `Grok ${grokNamed[1]
      .split("-")
      .map((part) => capitalizeSegment(part))
      .join(" ")}`;
  }

  const brandPrefixes: ReadonlyArray<readonly [RegExp, string]> = [
    [/^deepseek-(.+)$/i, "DeepSeek"],
    [/^minimax-(.+)$/i, "MiniMax"],
    [/^kimi-(.+)$/i, "Kimi"],
    [/^doubao-(.+)$/i, "Doubao"],
    [/^glm-(.+)$/i, "GLM"],
    [/^qwen(\d+(?:\.\d+)?)-(.*)$/i, "Qwen$1"],
    [/^qwen-(.+)$/i, "Qwen"],
  ];

  for (const [pattern, label] of brandPrefixes) {
    const match = pattern.exec(core);
    if (!match) continue;
    if (label === "Qwen$1" && match[1] && match[2]) {
      const rest = match[2]
        .split("-")
        .filter(Boolean)
        .map((part) => capitalizeSegment(part))
        .join(" ");
      return rest ? `Qwen${match[1]} ${rest}` : `Qwen${match[1]}`;
    }
    const tail = match[1];
    if (!tail) continue;
    const rest = tail
      .split("-")
      .filter(Boolean)
      .map((part) => capitalizeSegment(part))
      .join(" ");
    return rest ? `${label} ${rest}` : label;
  }

  return null;
}

function formatModelCore(core: string): string {
  const bracketMatch = /^(.+?)\[([a-z0-9]+)\]$/i.exec(core);
  const baseCore = bracketMatch?.[1] ?? core;
  const contextTag = bracketMatch?.[2] ? bracketMatch[2].toUpperCase() : null;

  let formatted: string;
  if (/^gpt-\d/i.test(baseCore)) {
    formatted = formatCodexModelName(baseCore);
  } else {
    const standard = formatModelSlugName(baseCore);
    if (standard !== baseCore) {
      formatted = standard;
    } else {
      formatted = formatThirdPartyModelCore(baseCore) ?? baseCore;
    }
  }

  return contextTag ? `${formatted} (${contextTag})` : formatted;
}

function matchModelBrandIcon(core: string, rawModel: string): ProviderBrandIconId | null {
  for (const [pattern, iconId] of MODEL_BRAND_MATCHERS) {
    if (pattern.test(core)) return iconId;
  }
  return matchProviderBrandIconId(rawModel);
}

export function parseUsageModelDisplay(
  rawModel: string,
  _provider?: UsageProviderKind,
): UsageModelPresentation {
  const trimmed = rawModel.trim();
  if (!trimmed) {
    return {
      displayName: rawModel,
      routePrefix: null,
      brandIconId: null,
    };
  }

  const { routePrefix, core } = splitRouteAndCore(trimmed);
  const displayName = formatModelCore(core);
  const brandIconId = matchModelBrandIcon(core, trimmed);

  return {
    displayName,
    routePrefix,
    brandIconId,
  };
}
