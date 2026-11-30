import { describe, expect, it } from "vite-plus/test";
import {
  markdownWithEscapedSingleTildes,
  markdownWithNativeAutolinks,
  parseMarkdownDocument,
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
