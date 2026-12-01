import { describe, expect, it } from "vite-plus/test";

import { getQuestionAnswerPreview, getQuestionAnswerText } from "./userInput.js";

// Shape the web client submits for an answer holding a review-comment chip.
const answerWithReviewComment = [
  "See my note: [Review comment: notes.md L2; ref=review-comment_c1]",
  "",
  '<t3_context version="1">',
  '<context kind="review-comment" id="review-comment_c1">',
  "file: notes.md",
  "range: L2 (2-2)",
  "comment:",
  "  Rename this",
  "diff:",
  "  +line changed",
  "</context>",
  "</t3_context>",
].join("\n");

describe("question answer display", () => {
  it("keeps the provider context envelope out of answer history and preview", () => {
    const history = getQuestionAnswerText(answerWithReviewComment);
    const preview = getQuestionAnswerPreview({
      requestId: "request-1",
      answers: { q1: answerWithReviewComment },
      attachmentsByQuestionId: {},
      questionTextById: { q1: "What should change?" },
    });

    expect(history).toBe("See my note: [Review comment: notes.md L2]");
    expect(preview).toContain("See my note:");
    expect(preview).not.toContain("<t3_context");

    const typedXml =
      'Use this XML literally: <t3_context version="1"><context kind="review-comment" id="example">keep me</context></t3_context>';
    expect(getQuestionAnswerText(typedXml)).toBe(typedXml);
  });

  it("resolves provider option values (such as ask_question indices) to human-readable labels", () => {
    const questions = [
      {
        id: "q1",
        question: "这个独立展示页的项目目录希望放在哪里？",
        options: [
          { label: "独立仓库", value: "1" },
          { label: "当前仓库 docs/", value: "2" },
        ],
      },
      {
        id: "q2",
        question: "页面的语言定位是？",
        options: [
          { label: "纯中文（面向国内开发者）", value: "1" },
          { label: "中英双语", value: "2" },
        ],
      },
      {
        id: "q3",
        question: "需要包含哪些模块？",
        options: [
          { label: "核心特性", value: "1" },
          { label: "移动端截图", value: "2" },
        ],
      },
    ] as const;

    expect(getQuestionAnswerText("1", questions[1])).toBe("纯中文（面向国内开发者）");
    expect(getQuestionAnswerText(["1", "2"], questions[2])).toBe("核心特性, 移动端截图");
    expect(getQuestionAnswerText("1\n\n[Attached spec.md]", questions[1])).toBe(
      "纯中文（面向国内开发者）\n\n[Attached spec.md]",
    );
    expect(getQuestionAnswerText({ answers: ["2"] }, questions[1])).toBe("中英双语");
    expect(getQuestionAnswerText("放在 yizhe.me 下面", questions[0])).toBe("放在 yizhe.me 下面");

    expect(
      getQuestionAnswerPreview(
        {
          requestId: "req-1",
          answers: {
            q1: "放在 yizhe.me 下面",
            q2: "1",
            q3: ["1", "2"],
          },
          attachmentsByQuestionId: {},
          questionTextById: {
            q1: questions[0].question,
            q2: questions[1].question,
            q3: questions[2].question,
          },
        },
        questions,
      ),
    ).toBe("放在 yizhe.me 下面 · 纯中文（面向国内开发者） · 核心特性, 移动端截图");
  });
});
