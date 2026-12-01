import { useState } from "react";
import { observeResize } from "../../lib/observeResize";

interface MultilineMeasurementState {
  compactSlotWidth: number;
  compactSurfaceWidth: number;
}

function measureComposerMultilinePrompt(
  body: HTMLElement,
  state: MultilineMeasurementState,
): boolean | null {
  const editor = body.querySelector<HTMLElement>('[data-testid="composer-editor"]');
  if (!editor || editor.clientWidth === 0) return null;

  const surface = body.closest<HTMLElement>('[data-chat-composer-surface="true"]');
  const isInCompactPill = body.closest('[data-chat-composer-pill="true"]') !== null;
  const editorStyle = getComputedStyle(editor);
  const editorContentWidth = Math.max(
    0,
    editor.clientWidth -
      Number.parseFloat(editorStyle.paddingLeft) -
      Number.parseFloat(editorStyle.paddingRight),
  );
  if (isInCompactPill && editorContentWidth > 0) {
    state.compactSlotWidth = editorContentWidth;
    state.compactSurfaceWidth = surface?.clientWidth ?? 0;
  }

  const hasText = (editor.textContent ?? "").length > 0;
  const hasChip =
    editor.querySelector('[data-composer-citation-chip], [data-slot="context-chip"]') !== null;
  if (!hasText && !hasChip) {
    return false;
  }

  // Multiple blocks or non-paragraph rich blocks (lists, quotes, code fences, headings) always expand.
  if (editor.childElementCount > 1) {
    return true;
  }
  const firstBlock = editor.firstElementChild;
  if (firstBlock && firstBlock.tagName !== "P") {
    return true;
  }

  const bodyStyle = getComputedStyle(body);
  const expandedWidth =
    body.clientWidth -
    Number.parseFloat(bodyStyle.paddingLeft) -
    Number.parseFloat(bodyStyle.paddingRight);
  const lineHeight = Number.parseFloat(editorStyle.lineHeight);
  const range = document.createRange();
  // Select contents of the single <p> so block width doesn't mask inline text width.
  range.selectNodeContents(firstBlock ?? editor);
  const bounds = range.getBoundingClientRect();
  const blockHeight = firstBlock ? firstBlock.getBoundingClientRect().height : bounds.height;

  if (bounds.height > lineHeight + 2 || blockHeight > lineHeight + 2) {
    return true;
  }
  if (isInCompactPill) {
    return false;
  }
  // Keep expanded while content would still overflow the narrower compact pill slot, preventing collapse oscillation.
  const expectedCompactSlotWidth =
    state.compactSlotWidth > 0
      ? Math.max(
          0,
          state.compactSlotWidth +
            (surface && state.compactSurfaceWidth > 0
              ? surface.clientWidth - state.compactSurfaceWidth
              : 0),
        )
      : 0;
  const hysteresisWidth =
    expectedCompactSlotWidth > 0
      ? Math.min(expandedWidth, expectedCompactSlotWidth - 12)
      : expandedWidth;
  return bounds.width > hysteresisWidth + 1;
}

/** Whether the prompt wraps, and the ref callback that measures it on the composer body. */
export function useComposerMultilinePrompt(): readonly [
  boolean,
  (body: HTMLElement | null) => (() => void) | undefined,
] {
  const [isMultiline, setIsMultiline] = useState(false);
  const observeBody = (body: HTMLElement | null) => {
    if (!body) return;
    const state: MultilineMeasurementState = { compactSlotWidth: 0, compactSurfaceWidth: 0 };
    // Measuring reads layout, so one measurement per frame runs after all of the frame's DOM
    // writes instead of forcing a layout after each mutation.
    let frame: number | null = null;
    const measure = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        const next = measureComposerMultilinePrompt(body, state);
        if (next !== null) setIsMultiline(next);
      });
    };
    measure();
    const editor = body.querySelector<HTMLElement>('[data-testid="composer-editor"]');
    const stopObserving = observeResize(editor ? [body, editor] : body, measure);
    const mutationObserver = new MutationObserver(measure);
    mutationObserver.observe(body, { childList: true, characterData: true, subtree: true });
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      stopObserving();
      mutationObserver.disconnect();
    };
  };
  return [isMultiline, observeBody] as const;
}
