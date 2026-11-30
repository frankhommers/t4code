import { describe, expect, it } from "vite-plus/test";

import { markdownTree } from "./markdown/wordsHast";
import { serializeRenderedMarkdownFragment } from "./markdown-clipboard";

describe("copying rendered Markdown details", () => {
  it("keeps literal tags in a summary as text", () => {
    const container = document.createElement("div");
    container.innerHTML =
      '<div data-markdown-details="" data-markdown-details-open="true"><button data-markdown-details-summary=""><span>Literal &lt;em&gt;example&lt;/em&gt; &amp; more</span></button><div><div data-markdown-details-content=""><p>Body</p></div></div></div>';
    const details = markdownTree(serializeRenderedMarkdownFragment(container)).children.find(
      (node) => node.type === "element",
    );
    const summary =
      details?.type === "element"
        ? details.children.find((node) => node.type === "element")
        : undefined;
    expect(summary?.type === "element" && summary.tagName).toBe("summary");
    expect(summary?.type === "element" && summary.children).toEqual([
      expect.objectContaining({ type: "text", value: "Literal <em>example</em> & more" }),
    ]);
  });
});
