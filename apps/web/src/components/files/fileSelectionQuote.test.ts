import { describe, expect, it } from "vite-plus/test";

import {
  buildFileSelectionExcerpt,
  FILE_EXCERPT_FALLBACK_RANGE_LABEL,
  FILE_EXCERPT_SECTION_TITLE,
  inferSelectionLineRange,
} from "./fileSelectionQuote";

describe("inferSelectionLineRange", () => {
  it("matches exact single-line and multi-line selections in source text", () => {
    const contents = [
      "const a = 1;",
      "function greet(name: string) {",
      "  return `hello ${name}`;",
      "}",
    ].join("\n");

    expect(inferSelectionLineRange(contents, "return `hello ${name}`;")).toEqual({
      startLine: 3,
      endLine: 3,
    });
    expect(
      inferSelectionLineRange(
        contents,
        "function greet(name: string) {\n  return `hello ${name}`;",
      ),
    ).toEqual({
      startLine: 2,
      endLine: 3,
    });
  });

  it("matches rendered Markdown text after inline syntax is stripped", () => {
    const markdown = [
      "## 试过 RoamRun，最后卡死在两个现实条件上",
      "",
      "第一个绕不开的问题是手机上的网络环境。我的 **iPhone** 上 24 小时开着",
      "`Surge`，而 [iOS](https://apple.com) 同一时间只能生效一个系统 VPN。",
    ].join("\n");

    expect(
      inferSelectionLineRange(
        markdown,
        "第一个绕不开的问题是手机上的网络环境。我的 iPhone 上 24 小时开着 Surge，而 iOS 同一时间只能生效一个系统 VPN。",
      ),
    ).toEqual({
      startLine: 3,
      endLine: 4,
    });
  });

  it("returns null when the selection cannot be matched in the file", () => {
    expect(inferSelectionLineRange("alpha\nbeta\n", "completely unrelated")).toBeNull();
    expect(inferSelectionLineRange(null, "anything")).toBeNull();
  });
});

describe("buildFileSelectionExcerpt", () => {
  it("builds a ReviewCommentContext with inferred lines and unique ids", () => {
    const first = buildFileSelectionExcerpt({
      filePath: "docs/post.md",
      selectedText: "second paragraph",
      fileContents: "# Title\n\nfirst paragraph\nsecond paragraph\n",
    });
    const second = buildFileSelectionExcerpt({
      filePath: "docs/post.md",
      selectedText: "second paragraph",
      fileContents: "# Title\n\nfirst paragraph\nsecond paragraph\n",
    });

    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(first!.id).not.toBe(second!.id);
    expect(first).toMatchObject({
      sectionId: "file:docs/post.md",
      sectionTitle: FILE_EXCERPT_SECTION_TITLE,
      filePath: "docs/post.md",
      startIndex: 3,
      endIndex: 3,
      rangeLabel: "L4",
      text: "",
      diff: "second paragraph",
      fenceLanguage: "md",
    });
  });

  it("uses explicit line ranges when provided and normalizes reversed bounds", () => {
    const excerpt = buildFileSelectionExcerpt({
      filePath: "src/app.ts",
      selectedText: "const x = 1;\nconst y = 2;",
      lineRange: { startLine: 12, endLine: 10 },
    });

    expect(excerpt).toMatchObject({
      startIndex: 9,
      endIndex: 11,
      rangeLabel: "L10 to L12",
      fenceLanguage: "ts",
    });
  });

  it("falls back cleanly to Selection when no line range can be inferred", () => {
    const excerpt = buildFileSelectionExcerpt({
      filePath: "notes/draft.md",
      selectedText: "rendered table cell value",
      fileContents: null,
    });

    expect(excerpt).toMatchObject({
      startIndex: 0,
      endIndex: 0,
      rangeLabel: FILE_EXCERPT_FALLBACK_RANGE_LABEL,
      text: "",
      diff: "rendered table cell value",
    });
  });

  it("returns null for empty or whitespace-only selections", () => {
    expect(
      buildFileSelectionExcerpt({
        filePath: "src/app.ts",
        selectedText: "   \n\t  ",
      }),
    ).toBeNull();
  });
});
