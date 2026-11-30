import { describe, expect, it } from "vite-plus/test";
import { ENRICHED_INLINE_FILE_LINK_REGEX } from "./enrichedLinkPresentation";
import {
  inlineCodeWebUrl,
  markdownWithEscapedSingleTildes,
  markdownWithNativeAutolinks,
  parseMarkdownDocument,
  prepareNativeMarkdown,
} from "./markdownDocument";

describe("markdownWithNativeAutolinks", () => {
  it("wraps bare URLs adjacent to CJK punctuation and prose in angle-bracket autolinks", () => {
    const input = [
      "- **贡献墙（中文）**：https://virginia-collectors-routers-reunion.trycloudflare.com/contributors/",
      "- **按版本时间线**：https://virginia-collectors-routers-reunion.trycloudflare.com/contributors/#releases",
      "- **专属 3D 卡片（GitHub 贡献者 `@sammy8362`）**：https://virginia-collectors-routers-reunion.trycloudflare.com/contributors/sammy8362/",
      "- 括号内（https://example.com/a_(b)）以及逗号后https://example.com/next，请看。",
      "- 打开https://example.com看看",
      "- 地址:https://example.com:8080/path?a=1&b=2#top",
      "- **标题：**https://example.com/bold-adjacent",
    ].join("\n");

    expect(markdownWithNativeAutolinks(input)).toBe(
      [
        "- **贡献墙（中文）**：<https://virginia-collectors-routers-reunion.trycloudflare.com/contributors/>",
        "- **按版本时间线**：<https://virginia-collectors-routers-reunion.trycloudflare.com/contributors/#releases>",
        "- **专属 3D 卡片（GitHub 贡献者 `@sammy8362`）**：<https://virginia-collectors-routers-reunion.trycloudflare.com/contributors/sammy8362/>",
        "- 括号内（<https://example.com/a_(b)>）以及逗号后<https://example.com/next>，请看。",
        "- 打开<https://example.com>看看",
        "- 地址:<https://example.com:8080/path?a=1&b=2#top>",
        "- **标题：**<https://example.com/bold-adjacent>",
      ].join("\n"),
    );
  });

  it("preserves balanced parentheses, query params, unicode paths, and localhost/port URLs while trimming trailing punctuation", () => {
    expect(
      markdownWithNativeAutolinks(
        "See (https://en.wikipedia.org/wiki/Foo_(bar)), http://localhost:18780., and https://zh.wikipedia.org/wiki/人工智能，不错！",
      ),
    ).toBe(
      "See (<https://en.wikipedia.org/wiki/Foo_(bar)>), <http://localhost:18780>., and <https://zh.wikipedia.org/wiki/人工智能>，不错！",
    );
    expect(
      markdownWithNativeAutolinks(
        "Keep ~~https://example.com/old~~ and **https://example.com/b**.",
      ),
    ).toBe("Keep ~~<https://example.com/old>~~ and **<https://example.com/b>**.");
    expect(markdownWithNativeAutolinks("Single-label dev host http://work-mbp:41444/ota")).toBe(
      "Single-label dev host <http://work-mbp:41444/ota>",
    );
  });

  it("leaves explicit links, autolinks, code, HTML, definitions, math, and partial prefixes untouched", () => {
    const cases = [
      "Already [linked](https://example.com/a) and [https://example.com/b](https://other.com).",
      "Already <https://example.com/angle>.",
      "Inline `https://example.com/code` and\n```\nhttps://example.com/block\n```",
      "[ref]: https://example.com/ref",
      '<a href="https://example.com/html">link</a>',
      "Math $\\text{https://example.com/math}$ stays literal.",
      "Not a scheme boundary: myhttps://example.com or git+https://example.com.",
      "Streaming prefixes: https:// and https://partial and <https://unclosed.com and [lbl](https://unclosed.com",
    ];
    for (const sample of cases) {
      expect(markdownWithNativeAutolinks(sample), sample).toBe(sample);
    }
  });

  it("stops before table pipes and interacts cleanly with single-tilde escaping", () => {
    expect(markdownWithNativeAutolinks("| 链接：https://example.com/~user/a~b | 说明 |")).toBe(
      "| 链接：<https://example.com/~user/a~b> | 说明 |",
    );

    expect(
      markdownWithEscapedSingleTildes(
        markdownWithNativeAutolinks("访问：https://example.com/~user/a~b，耗时 10~20ms"),
      ),
    ).toBe("访问：<https://example.com/~user/a~b>，耗时 10\\~20ms");

    const parsed = parseMarkdownDocument(
      markdownWithNativeAutolinks("贡献墙（中文）：https://example.com/contributors/"),
    );
    expect(JSON.stringify(parsed)).toContain(
      '"type":"link","title":null,"url":"https://example.com/contributors/"',
    );
  });
});

describe("inlineCodeWebUrl & prepareNativeMarkdown", () => {
  it("recognizes inline-code URLs and bare web domains while rejecting code tokens and cookie prefixes", () => {
    expect(inlineCodeWebUrl("https://calends.date/")).toBe("https://calends.date/");
    expect(inlineCodeWebUrl("https://calends.date/contributors/")).toBe(
      "https://calends.date/contributors/",
    );
    expect(inlineCodeWebUrl("calends.date")).toBe("https://calends.date");
    expect(inlineCodeWebUrl("docs.calends.date")).toBe("https://docs.calends.date");
    expect(inlineCodeWebUrl("calends.date/contributors/")).toBe(
      "https://calends.date/contributors/",
    );
    expect(inlineCodeWebUrl("innei.in/posts/tech/lody-ios")).toBe(
      "https://innei.in/posts/tech/lody-ios",
    );

    for (const nonUrl of [
      ".calends.date",
      "/en/...",
      "4fd29cd",
      "origin/main",
      "bash deploy/deploy.sh --rollback",
      "deploy/deploy.sh",
      "package.json",
      "App.tsx",
      "v1.9.2",
      "1.2.3",
      "user.id",
      "arr.at",
      "console.log",
    ]) {
      expect(inlineCodeWebUrl(nonUrl), nonUrl).toBeNull();
    }
  });

  it("links inline-code URLs subtly in one cached AST pass without breaking prose links or tildes", () => {
    const sample = [
      "- **官网（`calends.date`）**：`https://calends.date/` 与 `https://calends.date/contributors/`",
      "- **文档站（`docs.calends.date`）**：`https://docs.calends.date/` 与 `.calends.date` Cookie",
      "- 打开 `calends.date/contributors/`，耗时 10~20ms，访问：https://example.com/~user/a~b",
      "- 回滚：`bash deploy/deploy.sh --rollback`（分支 `origin/main`）",
    ].join("\n");

    const first = prepareNativeMarkdown(sample, ENRICHED_INLINE_FILE_LINK_REGEX);
    expect(first.markdown).toContain("[`calends.date`](<https://calends.date>)");
    expect(first.markdown).toContain("[`https://calends.date/`](<https://calends.date/>)");
    expect(first.markdown).toContain(
      "[`https://calends.date/contributors/`](<https://calends.date/contributors/>)",
    );
    expect(first.markdown).toContain("[`docs.calends.date`](<https://docs.calends.date>)");
    expect(first.markdown).toContain(
      "[`calends.date/contributors/`](<https://calends.date/contributors/>)",
    );
    expect(first.markdown).toContain("`.calends.date` Cookie");
    expect(first.markdown).toContain("`bash deploy/deploy.sh --rollback`");
    expect(first.markdown).toContain("`origin/main`");
    expect(first.markdown).toContain("10\\~20ms");
    expect(first.markdown).toContain("<https://example.com/~user/a~b>");
    expect(first.inlineCodeUrls).toEqual(
      new Set([
        "https://calends.date",
        "https://calends.date/",
        "https://calends.date/contributors/",
        "https://docs.calends.date",
        "https://docs.calends.date/",
      ]),
    );

    // Module-level LRU cache returns the exact prepared object on repeat scrolls.
    const second = prepareNativeMarkdown(sample, ENRICHED_INLINE_FILE_LINK_REGEX);
    expect(second).toBe(first);
  });

  it("keeps explicit prose links styled normally even if the same URL also appears in inline code", () => {
    const md = "点击 [官网](https://calends.date/) 或查看 `https://calends.date/`";
    const prepared = prepareNativeMarkdown(md, ENRICHED_INLINE_FILE_LINK_REGEX);
    expect(prepared.inlineCodeUrls.has("https://calends.date/")).toBe(false);
  });
});
