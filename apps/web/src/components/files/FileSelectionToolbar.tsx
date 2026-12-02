import { useGT } from "gt-react";
import { MessagesSquareIcon, QuoteIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import {
  isSelectionRectVisible,
  observeSelectionActions,
  resolveSelectionActionPosition,
  type SelectionActionPoint,
} from "~/lib/selectionActions";
import type { ReviewCommentContext } from "~/reviewCommentContext";
import { Button } from "../ui/button";
import {
  buildFileSelectionExcerpt,
  FILE_EXCERPT_MAX_TEXT_LENGTH,
  type FileSelectionLineRange,
} from "./fileSelectionQuote";

export interface FileSelectionEditorHandle {
  getViewState(): {
    readonly selections?:
      | ReadonlyArray<{
          readonly start: { readonly line: number; readonly character: number };
          readonly end: { readonly line: number; readonly character: number };
        }>
      | undefined;
  };
  getText(): string;
  setSelections(selections: []): void;
}

interface CapturedFileSelection {
  readonly excerpt: ReviewCommentContext;
  readonly rawLength: number;
  readonly position: SelectionActionPoint;
}

function isIgnoredSelectionNode(node: Node | null): boolean {
  const element = node instanceof Element ? node : node?.parentElement;
  if (!element) return false;
  return Boolean(
    element.closest(
      'input, textarea, [data-search-panel], [data-file-selection-toolbar], [data-diff-comment-form], [contenteditable="true"]:not([data-content])',
    ),
  );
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
  if (active.closest("[data-search-panel], [data-diff-comment-form]")) return true;
  return false;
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

function computeLineStarts(text: string): number[] {
  const starts = [0];
  for (const match of text.matchAll(/\r\n|\r|\n/g)) {
    starts.push(match.index + match[0].length);
  }
  return starts;
}

function sliceEditorSelection(
  text: string,
  start: { readonly line: number; readonly character: number },
  end: { readonly line: number; readonly character: number },
): { readonly selectedText: string; readonly lineRange: FileSelectionLineRange } | null {
  const ordered =
    start.line < end.line || (start.line === end.line && start.character <= end.character)
      ? { start, end }
      : { start: end, end: start };
  if (
    ordered.start.line === ordered.end.line &&
    ordered.start.character === ordered.end.character
  ) {
    return null;
  }
  const starts = computeLineStarts(text);
  const lineStartOffset = (lineIndex: number, character: number) => {
    const clampedLine = Math.max(0, Math.min(lineIndex, starts.length - 1));
    const base = starts[clampedLine] ?? text.length;
    const next = starts[clampedLine + 1] ?? text.length;
    let lineEnd = next;
    if (next < text.length) {
      if (text.startsWith("\r\n", next - 2)) lineEnd = next - 2;
      else if (text.charCodeAt(next - 1) === 10 || text.charCodeAt(next - 1) === 13) {
        lineEnd = next - 1;
      }
    }
    return Math.min(base + Math.max(0, character), lineEnd);
  };
  const from = lineStartOffset(ordered.start.line, ordered.start.character);
  const to = lineStartOffset(ordered.end.line, ordered.end.character);
  if (to <= from) return null;
  const selectedText = text.slice(from, to);
  if (selectedText.trim().length === 0) return null;
  const startLine = ordered.start.line + 1;
  const endLine =
    ordered.end.character === 0 && ordered.end.line > ordered.start.line
      ? ordered.end.line
      : ordered.end.line + 1;
  return {
    selectedText,
    lineRange: { startLine, endLine: Math.max(startLine, endLine) },
  };
}

function lineNumberOfNode(node: Node): number | null {
  const element = node instanceof Element ? node : node.parentElement;
  const raw = element?.closest<HTMLElement>("[data-line]")?.getAttribute("data-line");
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : null;
}

function resolveAnchorPosition(
  viewportRect: DOMRect,
  rects: readonly DOMRect[],
  fallbackRect: DOMRect | null,
  pointer: SelectionActionPoint | null,
): SelectionActionPoint | null {
  const visibleRects = rects.filter(
    (line) => (line.width > 0 || line.height > 0) && isSelectionRectVisible(line, [viewportRect]),
  );
  const anchorRect =
    visibleRects[visibleRects.length - 1] ??
    (fallbackRect &&
    (fallbackRect.width > 0 || fallbackRect.height > 0) &&
    isSelectionRectVisible(fallbackRect, [viewportRect])
      ? fallbackRect
      : null);
  if (!anchorRect && !pointer) return null;
  const pointerOnText =
    pointer !== null &&
    visibleRects.some(
      (line) =>
        pointer.x >= line.left - 8 &&
        pointer.x <= line.right + 8 &&
        pointer.y >= line.top - 8 &&
        pointer.y <= line.bottom + 8,
    );
  return resolveSelectionActionPosition({
    bounds: viewportRect,
    selectionRect: anchorRect,
    pointer: pointerOnText ? pointer : null,
    viewport: { width: window.innerWidth, height: window.innerHeight },
  });
}

function captureEditorSelection(input: {
  readonly viewport: HTMLElement;
  readonly viewportRect: DOMRect;
  readonly editor: FileSelectionEditorHandle;
  readonly filePath: string;
  readonly pointer: SelectionActionPoint | null;
}): CapturedFileSelection | null {
  let selections: ReturnType<FileSelectionEditorHandle["getViewState"]>["selections"];
  let text: string;
  try {
    selections = input.editor.getViewState().selections;
    text = input.editor.getText();
  } catch {
    return null;
  }
  const active = (selections ?? []).find(
    (sel) => sel.start.line !== sel.end.line || sel.start.character !== sel.end.character,
  );
  if (!active) return null;
  const sliced = sliceEditorSelection(text, active.start, active.end);
  if (!sliced) return null;

  const shadowRoot = input.viewport.querySelector("diffs-container")?.shadowRoot ?? null;
  const overlayRects = shadowRoot
    ? Array.from(shadowRoot.querySelectorAll<HTMLElement>("[data-selection-range]")).map((el) =>
        el.getBoundingClientRect(),
      )
    : [];
  let fallbackRect: DOMRect | null = null;
  if (overlayRects.length === 0 && shadowRoot) {
    const startRow = shadowRoot.querySelector<HTMLElement>(
      `[data-line="${sliced.lineRange.endLine}"]`,
    );
    fallbackRect = startRow?.getBoundingClientRect() ?? null;
  }
  const position = resolveAnchorPosition(
    input.viewportRect,
    overlayRects,
    fallbackRect,
    input.pointer,
  );
  if (!position) return null;
  const excerpt = buildFileSelectionExcerpt({
    filePath: input.filePath,
    selectedText: sliced.selectedText,
    lineRange: sliced.lineRange,
  });
  if (!excerpt) return null;
  return { excerpt, rawLength: sliced.selectedText.length, position };
}

function captureShadowSourceSelection(input: {
  readonly viewport: HTMLElement;
  readonly viewportRect: DOMRect;
  readonly filePath: string;
  readonly fileContents?: string | null | undefined;
  readonly pointer: SelectionActionPoint | null;
}): CapturedFileSelection | null {
  const shadowRoot = input.viewport.querySelector("diffs-container")?.shadowRoot;
  if (!shadowRoot) return null;
  const nativeSelection = window.getSelection();
  if (!nativeSelection || typeof nativeSelection.getComposedRanges !== "function") return null;
  const composed = nativeSelection.getComposedRanges({ shadowRoots: [shadowRoot] })[0];
  if (!composed || composed.collapsed) return null;
  if (
    composed.startContainer.getRootNode() !== shadowRoot ||
    composed.endContainer.getRootNode() !== shadowRoot
  ) {
    return null;
  }
  if (
    isIgnoredSelectionNode(composed.startContainer) ||
    isIgnoredSelectionNode(composed.endContainer)
  ) {
    return null;
  }
  const range = document.createRange();
  try {
    range.setStart(composed.startContainer, composed.startOffset);
    range.setEnd(composed.endContainer, composed.endOffset);
  } catch {
    return null;
  }
  const selectedText = range.toString();
  if (selectedText.trim().length === 0) return null;
  const startLine = lineNumberOfNode(composed.startContainer);
  const endLine = lineNumberOfNode(composed.endContainer);
  const lineRange = startLine !== null && endLine !== null ? { startLine, endLine } : null;
  const position = resolveAnchorPosition(
    input.viewportRect,
    Array.from(range.getClientRects()),
    range.getBoundingClientRect(),
    input.pointer,
  );
  if (!position) return null;
  const excerpt = buildFileSelectionExcerpt({
    filePath: input.filePath,
    selectedText,
    fileContents: input.fileContents,
    lineRange,
  });
  if (!excerpt) return null;
  return { excerpt, rawLength: selectedText.length, position };
}

function captureLightDomSelection(input: {
  readonly viewport: HTMLElement;
  readonly viewportRect: DOMRect;
  readonly filePath: string;
  readonly fileContents?: string | null | undefined;
  readonly pointer: SelectionActionPoint | null;
}): CapturedFileSelection | null {
  const nativeSelection = window.getSelection();
  if (!nativeSelection || nativeSelection.rangeCount === 0 || nativeSelection.isCollapsed) {
    return null;
  }
  const range = nativeSelection.getRangeAt(0);
  if (range.collapsed) return null;
  if (
    !input.viewport.contains(range.startContainer) ||
    !input.viewport.contains(range.endContainer)
  ) {
    return null;
  }
  if (isIgnoredSelectionNode(range.startContainer) || isIgnoredSelectionNode(range.endContainer)) {
    return null;
  }
  const selectedText = nativeSelection.toString();
  if (selectedText.trim().length === 0) return null;
  const position = resolveAnchorPosition(
    input.viewportRect,
    Array.from(range.getClientRects()),
    range.getBoundingClientRect(),
    input.pointer,
  );
  if (!position) return null;
  const excerpt = buildFileSelectionExcerpt({
    filePath: input.filePath,
    selectedText,
    fileContents: input.fileContents,
  });
  if (!excerpt) return null;
  return { excerpt, rawLength: selectedText.length, position };
}

export function FileSelectionToolbar({
  viewport,
  filePath,
  fileContents,
  editorRef,
  onCite,
  onCiteToSideChat,
  hasOpenSideChat = false,
}: {
  viewport: HTMLElement | null;
  filePath: string | null;
  fileContents?: string | null | undefined;
  editorRef?: { readonly current: FileSelectionEditorHandle | null } | undefined;
  onCite: (excerpt: ReviewCommentContext) => boolean | void;
  onCiteToSideChat?: ((excerpt: ReviewCommentContext) => boolean | Promise<boolean>) | undefined;
  hasOpenSideChat?: boolean | undefined;
}) {
  const [selection, setSelection] = useState<CapturedFileSelection | null>(null);
  const [sideChatBusy, setSideChatBusy] = useState(false);
  const toolbarRef = useRef<HTMLDivElement | HTMLButtonElement>(null);
  const primaryButtonRef = useRef<HTMLButtonElement>(null);
  const actionsRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);
  const gt = useGT();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the toolbar DOM node and clamps its position inside the window before paint
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar || !selection) return;
    const rect = toolbar.getBoundingClientRect();
    toolbar.style.left = `${Math.max(8, Math.min(selection.position.x, window.innerWidth - rect.width - 8))}px`;
    toolbar.style.top = `${Math.max(8, Math.min(selection.position.y, window.innerHeight - rect.height - 8))}px`;
  }, [selection]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to DOM and Pierre selection changes inside the file preview viewport
  useEffect(() => {
    if (!viewport || !filePath) return;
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
      const activeEditor = editorRef?.current ?? null;
      const captured =
        (activeEditor
          ? captureEditorSelection({
              viewport,
              viewportRect,
              editor: activeEditor,
              filePath,
              pointer,
            })
          : null) ??
        captureShadowSourceSelection({ viewport, viewportRect, filePath, fileContents, pointer }) ??
        captureLightDomSelection({ viewport, viewportRect, filePath, fileContents, pointer });
      setSelection(captured);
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
  }, [editorRef, fileContents, filePath, viewport]);

  if (!viewport || !filePath || !selection || selection.excerpt.filePath !== filePath) return null;
  const tooLong = selection.rawLength > FILE_EXCERPT_MAX_TEXT_LENGTH;
  const dismiss = () => {
    actionsRef.current?.cancel();
    setSelection(null);
  };
  const clearSelection = () => {
    window.getSelection()?.removeAllRanges();
    try {
      editorRef?.current?.setSelections([]);
    } catch {
      // Ignore if the editor is already detached or transitioning files.
    }
  };
  const cite = () => {
    if (tooLong) return false;
    const accepted = onCite(selection.excerpt);
    if (accepted === false) return false;
    clearSelection();
    dismiss();
    return true;
  };
  const citeToSideChat = () => {
    if (tooLong || !onCiteToSideChat || sideChatBusy) return;
    setSideChatBusy(true);
    void Promise.resolve(onCiteToSideChat(selection.excerpt))
      .then((accepted) => {
        if (!accepted) return;
        clearSelection();
        dismiss();
      })
      .finally(() => {
        setSideChatBusy(false);
      });
  };

  if (onCiteToSideChat && !tooLong) {
    const sideChatLabel = hasOpenSideChat ? gt("Add to side chat") : gt("Ask in side chat");
    const sideChatAriaLabel = hasOpenSideChat
      ? gt("Add selection to open side chat")
      : gt("Ask about selection in a new side chat");
    return createPortal(
      <div
        ref={(node) => {
          toolbarRef.current = node;
        }}
        role="toolbar"
        aria-label={gt("Selection actions")}
        data-file-selection-toolbar="true"
        className="surface-glass fixed z-50 inline-flex max-w-[calc(100vw-1rem)] items-center rounded-full border border-border/60 p-0.5 text-foreground shadow-sm before:rounded-full"
        style={{ left: selection.position.x, top: selection.position.y }}
        onPointerDown={(event) => event.preventDefault()}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Escape" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            dismiss();
          }
        }}
      >
        <button
          ref={primaryButtonRef}
          type="button"
          aria-label={gt("Cite selection in composer")}
          className="inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-full px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          onClick={cite}
        >
          <QuoteIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
          <span>{gt("Cite", { $context: "verb, button that quotes the selected text" })}</span>
        </button>
        <span aria-hidden="true" className="mx-0.5 h-3.5 w-px shrink-0 bg-border/70" />
        <button
          type="button"
          disabled={sideChatBusy}
          aria-label={sideChatAriaLabel}
          className="inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-full px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
          onClick={citeToSideChat}
        >
          <MessagesSquareIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
          <span>{sideChatLabel}</span>
        </button>
      </div>,
      document.body,
    );
  }

  return createPortal(
    <Button
      ref={(node) => {
        toolbarRef.current = node;
      }}
      type="button"
      size="xs"
      variant="glass"
      disabled={tooLong}
      aria-label={tooLong ? gt("Selection is too long to cite") : gt("Cite selection in composer")}
      data-file-selection-toolbar="true"
      className="fixed z-50 max-w-[calc(100vw-1rem)]"
      style={{ left: selection.position.x, top: selection.position.y }}
      onPointerDown={(event) => event.preventDefault()}
      onClick={cite}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          dismiss();
        }
      }}
    >
      <QuoteIcon aria-hidden="true" className="size-3.5" />
      {tooLong
        ? gt("Shorten selection")
        : gt("Cite", { $context: "verb, button that quotes the selected text" })}
    </Button>,
    document.body,
  );
}
