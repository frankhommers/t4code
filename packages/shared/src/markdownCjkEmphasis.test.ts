import { describe, expect, it } from "vite-plus/test";
import { fixCjkEmphasisBoundaries } from "./markdownCjkEmphasis.ts";

describe("fixCjkEmphasisBoundaries", () => {
  it("inserts hair spaces outside CJK emphasis flanked by Chinese quotes or brackets", () => {
    expect(fixCjkEmphasisBoundaries("都能转化成**“寻找隐藏周期”**的问题。")).toBe(
      "都能转化成\u200A**“寻找隐藏周期”**\u200A的问题。",
    );
    expect(fixCjkEmphasisBoundaries("中文**（括号说明）**后面")).toBe(
      "中文\u200A**（括号说明）**\u200A后面",
    );
    expect(fixCjkEmphasisBoundaries("测试**C++**语言")).toBe("测试**C++**\u200A语言");
    expect(fixCjkEmphasisBoundaries("测试***“强调”***正文")).toBe(
      "测试\u200A***“强调”***\u200A正文",
    );
  });

  it("leaves already valid CommonMark emphasis untouched", () => {
    const valid = "反推回原来的两个质数极难 **（大整数分解难题）**。";
    expect(fixCjkEmphasisBoundaries(valid)).toBe(valid);
    expect(fixCjkEmphasisBoundaries("中文**加粗**中文")).toBe("中文**加粗**中文");
    expect(fixCjkEmphasisBoundaries("a**+b+**c")).toBe("a**+b+**c");
  });

  it("never rewrites fenced code blocks, inline code spans, math, or link URLs", () => {
    const fenced = "```\n都能转化成**“寻找隐藏周期”**的问题。\n```";
    expect(fixCjkEmphasisBoundaries(fenced)).toBe(fenced);
    const inline = "用 `成**“寻找隐藏周期”**的` 表示";
    expect(fixCjkEmphasisBoundaries(inline)).toBe(inline);
    const math = "公式 $a**“b”**c$ 结束";
    expect(fixCjkEmphasisBoundaries(math)).toBe(math);
    const link = "[链接](https://example.com/成**“a”**的)";
    expect(fixCjkEmphasisBoundaries(link)).toBe(link);
  });
});
