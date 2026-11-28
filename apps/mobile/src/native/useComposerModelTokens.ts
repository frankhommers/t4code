import { useMemo, useState } from "react";

import { collectComposerModelTokens } from "../lib/composerContext";
import type { SelectableMarkdownModel } from "./SelectableMarkdownText.types";

const EMPTY_MODEL_TOKENS: ReadonlyArray<ReturnType<typeof collectComposerModelTokens>[number]> = [];

/** Render-phase state, like the editors' inline tokens, so an abandoned render leaves no chip behind. */
export function useComposerModelTokens(
  value: string,
  models: ReadonlyArray<SelectableMarkdownModel>,
) {
  const modelsBySource = useMemo(
    () => new Map(models.map((model) => [model.source, model])),
    [models],
  );
  const [confirmed, setConfirmed] = useState(() => ({
    value,
    modelsBySource,
    tokens:
      modelsBySource.size === 0 ? EMPTY_MODEL_TOKENS : collectComposerModelTokens(value, modelsBySource),
  }));
  let tokens = confirmed.tokens;
  if (confirmed.value !== value || confirmed.modelsBySource !== modelsBySource) {
    tokens =
      modelsBySource.size === 0
        ? EMPTY_MODEL_TOKENS
        : collectComposerModelTokens(value, modelsBySource, confirmed.tokens);
    if (confirmed.tokens.length > 0 || tokens.length > 0) {
      setConfirmed({ value, modelsBySource, tokens });
    }
  }
  return { modelsBySource, modelTokens: tokens };
}
