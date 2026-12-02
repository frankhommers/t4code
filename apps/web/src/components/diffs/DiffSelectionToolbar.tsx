import { useEffect, useRef, useState } from "react";

import {
  isSelectionRectVisible,
  observeSelectionActions,
  resolveSelectionActionPosition,
  type SelectionActionPoint,
} from "~/lib/selectionActions";
import type { ReviewCommentContext } from "~/reviewCommentContext";
import {
  buildFileSelectionExcerpt,
  FILE_EXCERPT_MAX_TEXT_LENGTH,
} from "../files/fileSelectionQuote";
import { SelectionActionCapsule } from "../SelectionActionCapsule";

interface CapturedDiffSelection {
  readonly excerpt: ReviewCommentContext;
  readonly rawLength: number;
  readonly position: SelectionActionPoint;
}

function isIgnoredDiffSelectionNode(node: Node | null): boolean {
  const element = node instanceof Element ? node : node?.parentElement;
  if (!element) return false;
  return Boolean(
    element.closest(
      'input, textarea, [data-search-panel], [data-diff-selection-toolbar], [data-diffs-header], [data-file-info], [data-line-annotation], [contenteditable="true"]',
    ),
  );
}

function isInsideViewportShadow(viewport: HTMLElement, node: Node): boolean {
  let current: Node | null = node;
  while (current) {
    if (current === viewport) return true;
    const root = current.getRootNode();
    if (root instanceof ShadowRoot) {
      current = root.host;
    } else {
      return false;
    }
  }
  return false;
}

function isEditableFormFocused(viewport: HTMLElement): boolean {
  let active: Element | null = document.activeElement;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  if (!active || (!viewport.contains(active) && !isInsideViewportShadow(viewport, active))) {
    return false;
  }
  if (active.matches("input, textarea")) return true;
  if (active.closest("[data-search-panel], [data-line-annotation]")) return true;
  return false;
}

function lineNumberOfNode(node: Node): number | null {
  const element = node instanceof Element ? node : node.parentElement;
  const raw = element?.closest<HTMLElement>("[data-line]")?.getAttribute("data-line");
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : null;
}

function resolveDiffContainerFilePath(
  shadowRoot: ShadowRoot,
  knownFilePaths: readonly string[],
): string | null {
  const title = shadowRoot.querySelector("[data-title]")?.textContent?.trim();
  if (title) {
    const exact = knownFilePaths.find((path) => path === title);
    if (exact) return exact;
    const suffixMatch = knownFilePaths.find(
      (path) => path.endsWith(`/${title}`) || path.endsWith(`\\${title}`),
    );
    if (suffixMatch) return suffixMatch;
    return title;
  }
  return knownFilePaths.length === 1 ? (knownFilePaths[0] ?? null) : null;
}

function captureDiffSelection(input: {
  readonly viewport: HTMLElement;
  readonly viewportRect: DOMRect;
  readonly knownFilePaths: readonly string[];
  readonly pointer: SelectionActionPoint | null;
}): CapturedDiffSelection | null {
  const nativeSelection = window.getSelection();
  if (!nativeSelection || typeof nativeSelection.getComposedRanges !== "function") return null;

  const containers = input.viewport.querySelectorAll("diffs-container");
  for (const container of containers) {
    const shadowRoot = container.shadowRoot;
    if (!shadowRoot) continue;
    const composed = nativeSelection.getComposedRanges({ shadowRoots: [shadowRoot] })[0];
    if (!composed || composed.collapsed) continue;
    if (
      composed.startContainer.getRootNode() !== shadowRoot ||
      composed.endContainer.getRootNode() !== shadowRoot
    ) {
      continue;
    }
    if (
      isIgnoredDiffSelectionNode(composed.startContainer) ||
      isIgnoredDiffSelectionNode(composed.endContainer)
    ) {
      return null;
    }
    const range = document.createRange();
    try {
      range.setStart(composed.startContainer, composed.startOffset);
      range.setEnd(composed.endContainer, composed.endOffset);
    } catch {
      continue;
    }
    const selectedText = range.toString();
    if (selectedText.trim().length === 0) return null;
    const filePath = resolveDiffContainerFilePath(shadowRoot, input.knownFilePaths);
    if (!filePath) return null;
    const startLine = lineNumberOfNode(composed.startContainer);
    const endLine = lineNumberOfNode(composed.endContainer);
    const lineRange = startLine !== null && endLine !== null ? { startLine, endLine } : null;

    const rects = Array.from(range.getClientRects()).filter(
      (line) =>
        (line.width > 0 || line.height > 0) && isSelectionRectVisible(line, [input.viewportRect]),
    );
    const bounding = range.getBoundingClientRect();
    const anchorRect =
      rects[rects.length - 1] ??
      ((bounding.width > 0 || bounding.height > 0) &&
      isSelectionRectVisible(bounding, [input.viewportRect])
        ? bounding
        : null);
    if (!anchorRect && !input.pointer) return null;
    const pointerOnText =
      input.pointer !== null &&
      rects.some(
        (line) =>
          input.pointer!.x >= line.left - 8 &&
          input.pointer!.x <= line.right + 8 &&
          input.pointer!.y >= line.top - 8 &&
          input.pointer!.y <= line.bottom + 8,
      );
    const position = resolveSelectionActionPosition({
      bounds: input.viewportRect,
      selectionRect: anchorRect,
      pointer: pointerOnText ? input.pointer : null,
      viewport: { width: window.innerWidth, height: window.innerHeight },
    });
    const excerpt = buildFileSelectionExcerpt({
      filePath,
      selectedText,
      lineRange,
    });
    if (!excerpt) return null;
    return { excerpt, rawLength: selectedText.length, position };
  }

  return null;
}

export function DiffSelectionToolbar({
  viewport,
  knownFilePaths,
  disabled = false,
  onCite,
  onCiteToSideChat,
  hasOpenSideChat = false,
}: {
  viewport: HTMLElement | null;
  knownFilePaths: readonly string[];
  disabled?: boolean;
  onCite: (excerpt: ReviewCommentContext) => boolean | void;
  onCiteToSideChat?: ((excerpt: ReviewCommentContext) => boolean | Promise<boolean>) | undefined;
  hasOpenSideChat?: boolean | undefined;
}) {
  const [selection, setSelection] = useState<CapturedDiffSelection | null>(null);
  const [sideChatBusy, setSideChatBusy] = useState(false);
  const toolbarRef = useRef<HTMLDivElement | HTMLButtonElement>(null);
  const primaryButtonRef = useRef<HTMLButtonElement>(null);
  const actionsRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to Shadow DOM selections inside Pierre diff containers
  useEffect(() => {
    if (!viewport || disabled) return;
    const clear = () => setSelection(null);
    const update = (pointer: SelectionActionPoint | null) => {
      if (isEditableFormFocused(viewport)) {
        clear();
        return;
      }
      const viewportRect = viewport.getBoundingClientRect();
      if (viewportRect.width <= 0 || viewportRect.height <= 0) {
        clear();
        return;
      }
      setSelection(captureDiffSelection({ viewport, viewportRect, knownFilePaths, pointer }));
    };
    const actions = observeSelectionActions({
      element: viewport,
      getActionElement: () => toolbarRef.current,
      restoreAfterScroll: true,
      immediateMultiClick: true,
      onSelection: update,
      onDismiss: clear,
    });
    actionsRef.current = actions;
    const focusActions = (event: KeyboardEvent) => {
      const toolbar = toolbarRef.current;
      if (
        event.key !== "Tab" ||
        event.shiftKey ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.isComposing ||
        event.defaultPrevented ||
        !toolbar ||
        toolbar.contains(event.target as Node)
      ) {
        return;
      }
      const focusTarget = primaryButtonRef.current ?? toolbar;
      if (focusTarget instanceof HTMLButtonElement && focusTarget.disabled) return;
      event.preventDefault();
      event.stopPropagation();
      focusTarget.focus({ preventScroll: true });
    };
    document.addEventListener("keydown", focusActions, true);
    document.addEventListener("selectionchange", actions.selectionChanged);
    return () => {
      document.removeEventListener("keydown", focusActions, true);
      document.removeEventListener("selectionchange", actions.selectionChanged);
      actions.dispose();
      actionsRef.current = null;
    };
  }, [disabled, knownFilePaths, viewport]);

  if (!viewport || disabled || !selection) return null;
  const tooLong = selection.rawLength > FILE_EXCERPT_MAX_TEXT_LENGTH;
  const dismiss = () => {
    actionsRef.current?.cancel();
    setSelection(null);
  };
  const cite = () => {
    if (tooLong) return;
    const accepted = onCite(selection.excerpt);
    if (accepted === false) return;
    window.getSelection()?.removeAllRanges();
    dismiss();
  };
  const citeToSideChat = () => {
    if (tooLong || !onCiteToSideChat || sideChatBusy) return;
    setSideChatBusy(true);
    void Promise.resolve(onCiteToSideChat(selection.excerpt))
      .then((accepted) => {
        if (!accepted) return;
        window.getSelection()?.removeAllRanges();
        dismiss();
      })
      .finally(() => {
        setSideChatBusy(false);
      });
  };

  return (
    <SelectionActionCapsule
      position={selection.position}
      tooLong={tooLong}
      sideChatBusy={sideChatBusy}
      hasOpenSideChat={hasOpenSideChat}
      showSideChat={onCiteToSideChat !== undefined}
      dataAttr="data-diff-selection-toolbar"
      toolbarRef={toolbarRef}
      primaryButtonRef={primaryButtonRef}
      onCite={cite}
      onCiteToSideChat={citeToSideChat}
      onDismiss={dismiss}
    />
  );
}
