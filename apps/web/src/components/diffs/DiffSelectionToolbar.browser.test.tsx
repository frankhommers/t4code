import { useEffect, useRef, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";

import type { ReviewCommentContext } from "~/reviewCommentContext";
import { DiffSelectionToolbar } from "./DiffSelectionToolbar";

function ShadowDiffHarness({
  filePath = "apps/web/src/app.ts",
  onCite,
  onCiteToSideChat,
  hasOpenSideChat = false,
}: {
  filePath?: string;
  onCite: (excerpt: ReviewCommentContext) => boolean | void;
  onCiteToSideChat?: (excerpt: ReviewCommentContext) => boolean | Promise<boolean>;
  hasOpenSideChat?: boolean;
}) {
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const container = document.createElement("diffs-container");
    const shadow = container.attachShadow({ mode: "open" });
    shadow.innerHTML = `
      <div data-diffs-header="true"><span data-title="true">${filePath}</span></div>
      <div data-line="42"><span data-test-line="42">const before = compute(a);</span></div>
      <div data-line="43"><span data-test-line="43">const after = compute(b);</span></div>
    `;
    host.replaceChildren(container);
    return () => {
      host.replaceChildren();
    };
  }, [filePath]);

  return (
    <div
      ref={setViewport}
      data-testid="diff-viewport"
      style={{ width: 640, height: 320, padding: 16, overflow: "auto" }}
    >
      <div ref={hostRef} />
      <DiffSelectionToolbar
        viewport={viewport}
        knownFilePaths={[filePath]}
        onCite={onCite}
        onCiteToSideChat={onCiteToSideChat}
        hasOpenSideChat={hasOpenSideChat}
      />
    </div>
  );
}

describe("DiffSelectionToolbar", () => {
  it("captures Shadow DOM diff selection with exact file path and line range for Cite and side chat", async () => {
    const onCite = vi.fn<(excerpt: ReviewCommentContext) => boolean>(() => true);
    const onCiteToSideChat = vi.fn<(excerpt: ReviewCommentContext) => Promise<boolean>>(
      async () => true,
    );

    await using screen = await render(
      <ShadowDiffHarness
        onCite={onCite}
        onCiteToSideChat={onCiteToSideChat}
        hasOpenSideChat={true}
      />,
    );

    const container = screen.container.querySelector("diffs-container") as HTMLElement;
    const shadow = container.shadowRoot!;
    const line42 = shadow.querySelector('[data-test-line="42"]')!.firstChild as Text;
    const line43 = shadow.querySelector('[data-test-line="43"]')!.firstChild as Text;
    const rect = (shadow.querySelector('[data-line="42"]') as HTMLElement).getBoundingClientRect();

    container.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        composed: true,
        isPrimary: true,
        button: 0,
        clientX: rect.left + 8,
        clientY: rect.top + 8,
      }),
    );
    window.getSelection()!.setBaseAndExtent(line42, 0, line43, line43.data.length);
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
      expect(document.querySelector('[data-diff-selection-toolbar="true"]')).not.toBeNull();
    });

    const toolbar = document.querySelector('[data-diff-selection-toolbar="true"]') as HTMLElement;
    expect(toolbar.textContent).toContain("Cite");
    expect(toolbar.textContent).toContain("Add to side chat");

    const sideChatButton = toolbar.querySelector(
      'button[aria-label="Add selection to open side chat"]',
    ) as HTMLButtonElement;
    sideChatButton.click();

    await vi.waitFor(() => {
      expect(onCiteToSideChat).toHaveBeenCalledOnce();
    });
    expect(onCiteToSideChat.mock.calls[0]![0]).toMatchObject({
      filePath: "apps/web/src/app.ts",
      sectionId: "file:apps/web/src/app.ts",
      sectionTitle: "File excerpt",
      rangeLabel: "L42 to L43",
      startIndex: 41,
      endIndex: 42,
      text: "",
      fenceLanguage: "ts",
    });
    expect(onCiteToSideChat.mock.calls[0]![0].diff).toContain("const before = compute(a);");
    expect(onCiteToSideChat.mock.calls[0]![0].diff).toContain("const after = compute(b);");

    await vi.waitFor(() => {
      expect(document.querySelector('[data-diff-selection-toolbar="true"]')).toBeNull();
    });
  });
});
