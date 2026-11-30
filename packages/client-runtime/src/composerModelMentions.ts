import type { MentionModelMode } from "@t3tools/contracts/settings";
import { rankModelPickerSearch, type ModelPickerSearchableModel } from "./modelSearch.ts";

const COMPOSER_MODEL_MENTION_LIMIT = 8;
const COMPOSER_BARE_FAVORITE_MODEL_LIMIT = 16;
const COMPOSER_BARE_ALL_MODEL_LIMIT = 24;

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** Mentions can't contain spaces, so `:`, `/` and `-` split words, as in `@gpt:traex`. */
function mentionSearchQueries(query: string): ReadonlyArray<string> {
  const spaced = query.replace(/[:/]+/gu, " ").trim();
  const unhyphenated = spaced.replace(/-+/gu, " ").trim();
  // One letter would fill the menu with models and push files out of it.
  if (unhyphenated.replace(/\s+/gu, "").length < 2) return [];
  return unhyphenated === spaced ? [spaced] : [spaced, unhyphenated];
}

/** Returns the models matching an `@` mention, best first. A bare `@` matches none. */
export function rankComposerModelMentions<T>(
  candidates: ReadonlyArray<T>,
  query: string,
  toSearchable: (candidate: T) => ModelPickerSearchableModel,
): T[] {
  for (const words of mentionSearchQueries(query)) {
    // Every word must start a word of the model's names. Fuzzy hits would push files out of the `@` menu.
    const tokens = words
      .toLowerCase()
      .split(/\s+/u)
      .map((token) => new RegExp(`(?:^|[^\\p{L}\\p{N}])${escapeRegExp(token)}`, "u"));
    const literal = candidates.filter((candidate) => {
      const model = toSearchable(candidate);
      const haystack = [
        model.name,
        model.shortName,
        model.subProvider,
        model.driverKind,
        model.providerDisplayName,
      ]
        .join(" ")
        .toLowerCase();
      return tokens.every((token) => token.test(haystack));
    });
    const ranked = rankModelPickerSearch(literal, words, toSearchable);
    if (ranked.length > 0) return ranked.slice(0, COMPOSER_MODEL_MENTION_LIMIT);
  }
  return [];
}

/**
 * Selects models for the `@` mention menu according to the configured visibility mode.
 * Bare `@` respects `all` / `favorites` / `search-only` / `off`; non-empty queries always
 * search the full model catalog (unless `off`) with favorites prioritized first.
 */
export function selectComposerModelMentions<T>(
  candidates: ReadonlyArray<T>,
  query: string,
  toSearchable: (candidate: T) => ModelPickerSearchableModel,
  options?: {
    readonly mode?: MentionModelMode;
    readonly isFavorite?: (candidate: T) => boolean;
    readonly favoriteOrder?: (candidate: T) => number;
  },
): T[] {
  const mode = options?.mode ?? "search-only";
  if (mode === "off") return [];
  const isFavorite = options?.isFavorite;
  const favoriteOrder = options?.favoriteOrder;
  const sortByFavoriteOrder = (items: T[]) =>
    favoriteOrder
      ? [...items].sort((left, right) => favoriteOrder(left) - favoriteOrder(right))
      : items;

  if (query.trim().length === 0) {
    if (mode === "search-only") return [];
    if (mode === "favorites") {
      if (!isFavorite) return [];
      return sortByFavoriteOrder(candidates.filter(isFavorite)).slice(
        0,
        COMPOSER_BARE_FAVORITE_MODEL_LIMIT,
      );
    }
    if (!isFavorite) return candidates.slice(0, COMPOSER_BARE_ALL_MODEL_LIMIT);
    const favorites = sortByFavoriteOrder(candidates.filter(isFavorite));
    const rest = candidates.filter((candidate) => !isFavorite(candidate));
    return [...favorites, ...rest].slice(0, COMPOSER_BARE_ALL_MODEL_LIMIT);
  }

  const ranked = rankComposerModelMentions(candidates, query, toSearchable);
  if (!isFavorite) return ranked;
  const matchedFavorites = ranked.filter(isFavorite);
  const matchedRest = ranked.filter((candidate) => !isFavorite(candidate));
  return [...matchedFavorites, ...matchedRest];
}

/** Prompt text naming a provider instance and model for the agent. No `@`, which the editor would turn into a file chip. */
export function formatComposerModelMention(instanceId: string, model: string): string {
  return `model:${instanceId}/${model}`;
}

export interface ComposerModelMentionOccurrence {
  readonly instanceId: string;
  readonly model: string;
  readonly source: string;
  readonly start: number;
  readonly end: number;
}

// Instance ids match ProviderInstanceId; model slugs may contain `/`, as in `opencode/anthropic/opus`.
const MODEL_MENTION_PATTERN = /(?<![^\s,(["'])model:([a-zA-Z][a-zA-Z0-9_-]*)\/([^\s,"']+)/gu;
const SENTENCE_PUNCTUATION = ".;:!?";
const CLOSING_BRACKETS: Readonly<Record<string, string>> = { ")": "(", "]": "[" };

function countOf(text: string, char: string): number {
  return text.split(char).length - 1;
}

// Slugs like `foo(bar)` or `GPT-6.1-Sol[1m]` keep balanced brackets; prose wrapping them does not.
function trimModelSlug(slug: string): string {
  let end = slug.length;
  const unmatched = new Map<string, number>();
  while (end > 0) {
    const last = slug[end - 1]!;
    if (SENTENCE_PUNCTUATION.includes(last)) {
      end -= 1;
      continue;
    }
    const opening = CLOSING_BRACKETS[last];
    if (opening === undefined) break;
    const excess = unmatched.get(last) ?? countOf(slug, last) - countOf(slug, opening);
    if (excess <= 0) break;
    unmatched.set(last, excess - 1);
    end -= 1;
  }
  return slug.slice(0, end);
}

/** Finds the `model:<instance>/<model>` references that `formatComposerModelMention` writes. */
export function collectComposerModelMentions(
  text: string,
): ReadonlyArray<ComposerModelMentionOccurrence> {
  if (!text.includes("model:")) return [];
  const occurrences: ComposerModelMentionOccurrence[] = [];
  for (const match of text.matchAll(MODEL_MENTION_PATTERN)) {
    const instanceId = match[1]!;
    const model = trimModelSlug(match[2]!);
    if (model.length === 0) continue;
    const start = match.index;
    const end = start + "model:".length + instanceId.length + 1 + model.length;
    occurrences.push({ instanceId, model, source: text.slice(start, end), start, end });
  }
  return occurrences;
}
