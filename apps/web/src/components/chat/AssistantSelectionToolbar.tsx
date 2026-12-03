import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  MessageId,
  type AssistantCitation,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { MessagesSquareIcon, QuoteIcon } from "lucide-react";
import { use, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  captureAssistantTextSelection,
  type AssistantCitationSourceAnchor,
} from "~/lib/assistantTextSelection";
import {
  clampSelectionActionPosition,
  isSelectionRectVisible,
  observeSelectionActions,
  resolveSelectionActionPosition,
  resolveSelectionLineForPointer,
  type SelectionActionPoint,
} from "~/lib/selectionActions";
import { Button } from "../ui/button";
import { BackgroundThreadContext } from "./backgroundThread";

export function AssistantSelectionToolbar({
  viewport,
  threadRef,
  onCite,
  onCiteToSideChat,
  hasOpenSideChat = false,
}: {
  viewport: HTMLElement | null;
  threadRef: ScopedThreadRef;
  onCite: (citation: AssistantCitation, sourceAnchor: AssistantCitationSourceAnchor) => boolean;
  onCiteToSideChat?: (citation: AssistantCitation) => boolean | Promise<boolean>;
  hasOpenSideChat?: boolean;
}) {
  const [selection, setSelection] = useState<{
    citation: AssistantCitation;
    position: SelectionActionPoint;
    sourceAnchor: AssistantCitationSourceAnchor;
  } | null>(null);
  const [sideChatBusy, setSideChatBusy] = useState(false);
  const toolbarRef = useRef<HTMLDivElement | HTMLButtonElement>(null);
  const primaryButtonRef = useRef<HTMLButtonElement>(null);
  const actionsRef = useRef<ReturnType<typeof observeSelectionActions> | null>(null);
  const backgroundThread = use(BackgroundThreadContext);
  const gt = useGT();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the toolbar DOM node and clamps its position inside the window before paint
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar || !selection) return;
    const rect = toolbar.getBoundingClientRect();
    const clamped = clampSelectionActionPosition(selection.position, rect, {
      width: window.innerWidth,
      height: window.innerHeight,
    });
    toolbar.style.left = `${clamped.left}px`;
    toolbar.style.top = `${clamped.top}px`;
  }, [selection]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to document selectionchange and keydown to track text selections in the viewport
  useEffect(() => {
    if (!viewport) return;
    const clear = () => setSelection(null);
    const update = (pointer: SelectionActionPoint | null) => {
      const nativeSelection = window.getSelection();
      const captured = captureAssistantTextSelection(viewport, nativeSelection);
      const messageId = captured?.source.dataset.assistantCitationSource;
      if (!captured || !messageId) {
        clear();
        return;
      }
      const rect = captured.range.getBoundingClientRect();
      const viewportRect = viewport.getBoundingClientRect();
      if (!isSelectionRectVisible(rect, [viewportRect])) {
        clear();
        return;
      }
      // A selection can cross blocks with different clipping ancestors.
      const common = captured.range.commonAncestorContainer;
      const walker = document.createTreeWalker(common, NodeFilter.SHOW_TEXT);
      let node = common.nodeType === Node.TEXT_NODE ? common : walker.nextNode();
      let visible = false;
      for (; node && !visible; node = walker.nextNode()) {
        if (!captured.range.intersectsNode(node)) continue;
        if (node.parentElement && getComputedStyle(node.parentElement).userSelect === "none")
          continue;
        const fragment = document.createRange();
        fragment.selectNodeContents(node);
        if (node === captured.range.startContainer) {
          fragment.setStart(node, captured.range.startOffset);
        }
        if (node === captured.range.endContainer) {
          fragment.setEnd(node, captured.range.endOffset);
        }
        if (!fragment.toString().trim()) continue;
        const lines = Array.from(fragment.getClientRects());
        if (!lines.some((line) => isSelectionRectVisible(line, [viewportRect]))) continue;
        const clips: Pick<DOMRect, "left" | "right" | "top" | "bottom">[] = [viewportRect];
        for (
          let element = node.parentElement;
          element && element !== viewport;
          element = element.parentElement
        ) {
          const style = getComputedStyle(element);
          const clipX = style.overflowX !== "visible";
          const clipY = style.overflowY !== "visible";
          if (!clipX && !clipY) continue;
          const bounds = element.getBoundingClientRect();
          const left = bounds.left + element.clientLeft;
          const top = bounds.top + element.clientTop;
          clips.push({
            left: clipX ? left : -Infinity,
            right: clipX ? left + element.clientWidth : Infinity,
            top: clipY ? top : -Infinity,
            bottom: clipY ? top + element.clientHeight : Infinity,
          });
        }
        visible = lines.some((line) => isSelectionRectVisible(line, clips));
      }
      if (!visible) {
        clear();
        return;
      }
      const visibleRects = Array.from(captured.range.getClientRects()).filter(
        (line) =>
          (line.width > 0 || line.height > 0) && isSelectionRectVisible(line, [viewportRect]),
      );
      const fallbackRect = visibleRects[visibleRects.length - 1] ?? rect;
      const pointerAnchor = resolveSelectionLineForPointer(
        visibleRects.length > 0 ? visibleRects : [fallbackRect],
        pointer,
      );
      setSelection({
        sourceAnchor: { source: captured.source, range: captured.range, viewport },
        citation: {
          version: 1,
          ...threadRef,
          messageId: MessageId.make(messageId),
          ...captured.selector,
        },
        position: resolveSelectionActionPosition({
          bounds: viewportRect,
          selectionRect: pointerAnchor?.line ?? fallbackRect,
          pointer: pointerAnchor?.pointer ?? null,
          viewport: { width: window.innerWidth, height: window.innerHeight },
        }),
      });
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
    // Tab belongs to the foreground chat; a background timeline only follows its selection.
    if (!backgroundThread) document.addEventListener("keydown", focusActions, true);
    document.addEventListener("selectionchange", actions.selectionChanged);
    return () => {
      document.removeEventListener("keydown", focusActions, true);
      document.removeEventListener("selectionchange", actions.selectionChanged);
      actions.dispose();
      actionsRef.current = null;
    };
  }, [backgroundThread, threadRef, viewport]);

  if (!selection) return null;
  const tooLong = selection.citation.text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH;
  const dismiss = () => {
    actionsRef.current?.cancel();
    setSelection(null);
  };
  const cite = () => {
    if (tooLong || !onCite(selection.citation, selection.sourceAnchor)) return false;
    window.getSelection()?.removeAllRanges();
    dismiss();
    return true;
  };
  const citeToSideChat = () => {
    if (tooLong || !onCiteToSideChat || sideChatBusy) return;
    setSideChatBusy(true);
    void Promise.resolve(onCiteToSideChat(selection.citation))
      .then((accepted) => {
        if (!accepted) return;
        window.getSelection()?.removeAllRanges();
        dismiss();
      })
      .finally(() => {
        setSideChatBusy(false);
      });
  };
  if (onCiteToSideChat && !tooLong) {
    const sideChatLabel = hasOpenSideChat ? gt`Add to side chat` : gt`Ask in side chat`;
    const sideChatAriaLabel = hasOpenSideChat
      ? gt`Add selection to open side chat`
      : gt`Ask about selection in a new side chat`;
    return createPortal(
      <div
        ref={(node) => {
          toolbarRef.current = node;
        }}
        role="toolbar"
        aria-label={gt`Selection actions`}
        data-assistant-selection-toolbar="true"
        className="surface-glass fixed z-50 inline-flex w-max max-w-[calc(100vw-1rem)] items-center rounded-full border border-border/60 p-0.5 whitespace-nowrap text-foreground shadow-sm before:rounded-full"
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
          aria-label={gt`Cite selection in composer`}
          className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-2.5 text-xs font-medium whitespace-nowrap text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          onClick={cite}
        >
          <QuoteIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          <span>{gt({ context: "verb, button that quotes the selected text" })`Cite`}</span>
        </button>
        <span aria-hidden="true" className="mx-0.5 h-3.5 w-px shrink-0 bg-border/70" />
        <button
          type="button"
          disabled={sideChatBusy}
          aria-label={sideChatAriaLabel}
          className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-2.5 text-xs font-medium whitespace-nowrap text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
          onClick={citeToSideChat}
        >
          <MessagesSquareIcon
            aria-hidden="true"
            className="size-3.5 shrink-0 text-muted-foreground"
          />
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
      aria-label={tooLong ? gt`Selection is too long to cite` : gt`Cite selection in composer`}
      className="fixed z-50 w-max max-w-[calc(100vw-1rem)] whitespace-nowrap"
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
        ? gt`Shorten selection`
        : gt({ context: "verb, button that quotes the selected text" })`Cite`}
    </Button>,
    document.body,
  );
}
