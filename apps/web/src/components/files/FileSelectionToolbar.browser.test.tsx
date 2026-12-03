import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";

import "~/index.css";
import type { ReviewCommentContext } from "~/reviewCommentContext";
import { FileSelectionToolbar, type FileSelectionEditorHandle } from "./FileSelectionToolbar";

function selectTextNode(node: Text, start = 0, end = node.data.length) {
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  return range;
}

function Harness({
  filePath = "docs/draft.md",
  fileContents = "# Heading\n\nFirst **important** sentence in the draft.\nSecond line.\n",
  editorRef,
  onCite,
  onCiteToSideChat,
  hasOpenSideChat = false,
}: {
  filePath?: string;
  fileContents?: string;
  editorRef?: { readonly current: FileSelectionEditorHandle | null };
  onCite: (excerpt: ReviewCommentContext) => boolean | void;
  onCiteToSideChat?: (excerpt: ReviewCommentContext) => boolean | Promise<boolean>;
  hasOpenSideChat?: boolean;
}) {
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  return (
    <div
      ref={setViewport}
      data-testid="file-viewport"
      style={{ width: 640, height: 320, padding: 16, overflow: "auto" }}
    >
      <article>
        <p data-testid="rendered-paragraph">First important sentence in the draft.</p>
      </article>
      <div data-search-panel="true">
        <input data-testid="search-input" defaultValue="search query" />
      </div>
      <FileSelectionToolbar
        viewport={viewport}
        filePath={filePath}
        fileContents={fileContents}
        editorRef={editorRef}
        onCite={onCite}
        onCiteToSideChat={onCiteToSideChat}
        hasOpenSideChat={hasOpenSideChat}
      />
    </div>
  );
}

describe("FileSelectionToolbar", () => {
  it("shows the dual-button toolbar on Markdown selection and cites into the main chat", async () => {
    const onCite = vi.fn<(excerpt: ReviewCommentContext) => boolean>(() => true);
    const onCiteToSideChat = vi.fn<(excerpt: ReviewCommentContext) => boolean>(() => true);

    await using screen = await render(
      <Harness onCite={onCite} onCiteToSideChat={onCiteToSideChat} hasOpenSideChat={false} />,
    );

    const paragraph = screen.getByTestId("rendered-paragraph").element() as HTMLElement;
    const textNode = paragraph.firstChild as Text;
    const rect = paragraph.getBoundingClientRect();

    paragraph.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        isPrimary: true,
        button: 0,
        clientX: rect.left + 8,
        clientY: rect.top + 8,
      }),
    );
    selectTextNode(textNode, 0, textNode.data.length);
    window.dispatchEvent(
      new MouseEvent("mouseup", {
        bubbles: true,
        button: 0,
        detail: 1,
        clientX: rect.left + 120,
        clientY: rect.top + 8,
      }),
    );

    await vi.waitFor(() => {
      expect(document.querySelector('[data-file-selection-toolbar="true"]')).not.toBeNull();
    });

    const toolbar = document.querySelector('[data-file-selection-toolbar="true"]') as HTMLElement;
    expect(toolbar.textContent).toContain("Cite");
    expect(toolbar.textContent).toContain("Ask in side chat");

    const citeButton = toolbar.querySelector(
      'button[aria-label="Cite selection in composer"]',
    ) as HTMLButtonElement;
    citeButton.click();

    expect(onCite).toHaveBeenCalledOnce();
    const excerpt = onCite.mock.calls[0]![0];
    expect(excerpt).toMatchObject({
      filePath: "docs/draft.md",
      sectionId: "file:docs/draft.md",
      sectionTitle: "File excerpt",
      rangeLabel: "L3",
      startIndex: 2,
      endIndex: 2,
      text: "",
      diff: "First important sentence in the draft.",
      fenceLanguage: "md",
    });

    await vi.waitFor(() => {
      expect(document.querySelector('[data-file-selection-toolbar="true"]')).toBeNull();
    });
  });

  it("shows Add to side chat when a side chat is already open and routes excerpts there", async () => {
    const onCite = vi.fn<(excerpt: ReviewCommentContext) => boolean>(() => true);
    const onCiteToSideChat = vi.fn<(excerpt: ReviewCommentContext) => Promise<boolean>>(
      async () => true,
    );

    await using screen = await render(
      <Harness onCite={onCite} onCiteToSideChat={onCiteToSideChat} hasOpenSideChat={true} />,
    );

    const paragraph = screen.getByTestId("rendered-paragraph").element() as HTMLElement;
    const textNode = paragraph.firstChild as Text;
    const rect = paragraph.getBoundingClientRect();

    paragraph.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        isPrimary: true,
        button: 0,
        clientX: rect.left + 8,
        clientY: rect.top + 8,
      }),
    );
    selectTextNode(textNode, 0, textNode.data.length);
    window.dispatchEvent(
      new MouseEvent("mouseup", {
        bubbles: true,
        button: 0,
        detail: 1,
        clientX: rect.left + 120,
        clientY: rect.top + 8,
      }),
    );

    await vi.waitFor(() => {
      expect(document.querySelector('[data-file-selection-toolbar="true"]')).not.toBeNull();
    });

    const toolbar = document.querySelector('[data-file-selection-toolbar="true"]') as HTMLElement;
    expect(toolbar.textContent).toContain("Add to side chat");

    const sideChatButton = toolbar.querySelector(
      'button[aria-label="Add selection to open side chat"]',
    ) as HTMLButtonElement;
    sideChatButton.click();

    await vi.waitFor(() => {
      expect(onCiteToSideChat).toHaveBeenCalledOnce();
    });
    expect(onCiteToSideChat.mock.calls[0]![0]).toMatchObject({
      filePath: "docs/draft.md",
      rangeLabel: "L3",
      diff: "First important sentence in the draft.",
    });
    await vi.waitFor(() => {
      expect(document.querySelector('[data-file-selection-toolbar="true"]')).toBeNull();
    });
  });

  it("captures exact line range and clears editor selections when using a Pierre editor handle", async () => {
    const onCite = vi.fn<(excerpt: ReviewCommentContext) => boolean>(() => true);
    const setSelections = vi.fn();
    const editorRef = {
      current: {
        getViewState: () => ({
          selections: [{ start: { line: 1, character: 2 }, end: { line: 2, character: 11 } }],
        }),
        getText: () => "line 1\n  const foo = 1;\n  const bar = 2;\nline 4",
        setSelections,
      } satisfies FileSelectionEditorHandle,
    };

    await using screen = await render(
      <Harness
        filePath="src/example.ts"
        fileContents={editorRef.current.getText()}
        editorRef={editorRef}
        onCite={onCite}
      />,
    );

    const viewport = screen.getByTestId("file-viewport").element() as HTMLElement;
    const rect = viewport.getBoundingClientRect();

    viewport.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        isPrimary: true,
        button: 0,
        clientX: rect.left + 20,
        clientY: rect.top + 20,
      }),
    );
    window.dispatchEvent(
      new MouseEvent("mouseup", {
        bubbles: true,
        button: 0,
        detail: 1,
        clientX: rect.left + 120,
        clientY: rect.top + 24,
      }),
    );

    await vi.waitFor(() => {
      expect(document.querySelector('[data-file-selection-toolbar="true"]')).not.toBeNull();
    });

    const citeButton = document.querySelector(
      '[data-file-selection-toolbar="true"]',
    ) as HTMLButtonElement;
    citeButton.click();

    expect(onCite).toHaveBeenCalledOnce();
    expect(onCite.mock.calls[0]![0]).toMatchObject({
      filePath: "src/example.ts",
      rangeLabel: "L2 to L3",
      startIndex: 1,
      endIndex: 2,
      diff: "const foo = 1;\n  const bar",
      fenceLanguage: "ts",
    });
    expect(setSelections).toHaveBeenCalledWith([]);
  });

  it("keeps the floating capsule near the cursor X and below the line on double-click full-line selection", async () => {
    const onCite = vi.fn<(excerpt: ReviewCommentContext) => boolean>(() => true);
    const onCiteToSideChat = vi.fn<(excerpt: ReviewCommentContext) => boolean>(() => true);
    const longLine =
      "1. Architecture and coupling: this is a very long full-line sentence that extends far to the right edge of the panel.";

    await using screen = await render(
      <Harness
        fileContents={`${longLine}\n`}
        onCite={onCite}
        onCiteToSideChat={onCiteToSideChat}
      />,
    );

    const paragraph = screen.getByTestId("rendered-paragraph").element() as HTMLElement;
    paragraph.style.whiteSpace = "nowrap";
    paragraph.textContent = longLine;
    const textNode = paragraph.firstChild as Text;
    const range = selectTextNode(textNode, 0, textNode.data.length);
    const lineRect = range.getClientRects().item(0)!;
    const clickX = Math.round(lineRect.left + 80);
    const clickY = Math.round(lineRect.top + lineRect.height / 2);

    paragraph.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        isPrimary: true,
        button: 0,
        clientX: clickX,
        clientY: clickY,
      }),
    );
    selectTextNode(textNode, 0, textNode.data.length);
    window.dispatchEvent(
      new MouseEvent("mouseup", {
        bubbles: true,
        button: 0,
        detail: 2,
        clientX: clickX,
        clientY: clickY,
      }),
    );

    await vi.waitFor(() => {
      expect(document.querySelector('[data-file-selection-toolbar="true"]')).not.toBeNull();
    });

    const toolbar = document.querySelector('[data-file-selection-toolbar="true"]') as HTMLElement;
    const toolbarRect = toolbar.getBoundingClientRect();
    expect(Math.abs(toolbarRect.left - clickX)).toBeLessThanOrEqual(4);
    expect(toolbarRect.left).toBeLessThan(lineRect.right - 150);
    expect(toolbarRect.top).toBeGreaterThanOrEqual(lineRect.bottom);
    expect(toolbarRect.top).toBeGreaterThan(clickY);
  });
});
