import { useGT } from "gt-react";
import { MessagesSquareIcon, QuoteIcon } from "lucide-react";
import { useLayoutEffect, useRef, type RefObject } from "react";
import { createPortal } from "react-dom";

import { clampSelectionActionPosition, type SelectionActionPoint } from "~/lib/selectionActions";
import { Button } from "./ui/button";

export interface SelectionActionCapsuleProps {
  readonly position: SelectionActionPoint;
  readonly tooLong?: boolean;
  readonly sideChatBusy?: boolean;
  readonly hasOpenSideChat?: boolean;
  readonly showSideChat?: boolean;
  readonly dataAttr:
    | "data-file-selection-toolbar"
    | "data-diff-selection-toolbar"
    | "data-terminal-selection-toolbar";
  readonly toolbarRef?: RefObject<HTMLDivElement | HTMLButtonElement | null>;
  readonly primaryButtonRef?: RefObject<HTMLButtonElement | null>;
  readonly onCite: () => void;
  readonly onCiteToSideChat?: () => void;
  readonly onDismiss: () => void;
}

export function SelectionActionCapsule({
  position,
  tooLong = false,
  sideChatBusy = false,
  hasOpenSideChat = false,
  showSideChat = false,
  dataAttr,
  toolbarRef: externalToolbarRef,
  primaryButtonRef,
  onCite,
  onCiteToSideChat,
  onDismiss,
}: SelectionActionCapsuleProps) {
  const internalToolbarRef = useRef<HTMLDivElement | HTMLButtonElement | null>(null);
  const toolbarRef = externalToolbarRef ?? internalToolbarRef;
  const gt = useGT();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the toolbar DOM node and clamps its position inside the window before paint
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar) return;
    const rect = toolbar.getBoundingClientRect();
    const clamped = clampSelectionActionPosition(position, rect, {
      width: window.innerWidth,
      height: window.innerHeight,
    });
    toolbar.style.left = `${clamped.left}px`;
    toolbar.style.top = `${clamped.top}px`;
  }, [position, toolbarRef]);

  const dataProps = { [dataAttr]: "true" };

  if (showSideChat && onCiteToSideChat && !tooLong) {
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
        {...dataProps}
        className="surface-glass fixed z-50 inline-flex w-max max-w-[calc(100vw-1rem)] items-center rounded-full border border-border/60 p-0.5 whitespace-nowrap text-foreground shadow-sm before:rounded-full"
        style={{ left: position.x, top: position.y }}
        onPointerDown={(event) => event.preventDefault()}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Escape" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            onDismiss();
          }
        }}
      >
        <button
          ref={primaryButtonRef}
          type="button"
          aria-label={gt`Cite selection in composer`}
          className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-2.5 text-xs font-medium whitespace-nowrap text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          onClick={onCite}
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
          onClick={onCiteToSideChat}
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
      {...dataProps}
      className="fixed z-50 w-max max-w-[calc(100vw-1rem)] whitespace-nowrap"
      style={{ left: position.x, top: position.y }}
      onPointerDown={(event) => event.preventDefault()}
      onClick={onCite}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          onDismiss();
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
