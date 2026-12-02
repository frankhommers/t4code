import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { describe, expect, it } from "vite-plus/test";
import {
  hasUserMessageCitations,
  splitUserMessageCitationSegments,
} from "./userMessageCitationSegments";

function makeCitation(text: string, comment?: string) {
  return serializeAssistantCitation({
    version: 1,
    environmentId: EnvironmentId.make("env-1"),
    threadId: ThreadId.make("thread-1"),
    messageId: MessageId.make("msg-1"),
    text,
    start: 0,
    end: text.length,
    prefix: "",
    suffix: "",
    ...(comment !== undefined ? { comment } : {}),
  });
}

describe("userMessageCitationSegments", () => {
  it("splits consecutive commented citations and trailing prose cleanly", () => {
    const first = makeCitation("方案 A：直接走 US5", "这里我记得昨天沟通过这个问题，直接定方案 A");
    const second = makeCitation("旧教学流配置", "teachingflow 彻底删除不需要保留");
    const message = `${first}\n${second}\n\n我觉得按照前面的答案直接做吧`;

    expect(hasUserMessageCitations(message)).toBe(true);
    const segments = splitUserMessageCitationSegments(message, "seg-0");
    expect(segments.map((segment) => segment.kind)).toEqual(["citation", "citation", "text"]);
    expect(segments[0]).toMatchObject({
      kind: "citation",
      citation: {
        text: "方案 A：直接走 US5",
        comment: "这里我记得昨天沟通过这个问题，直接定方案 A",
      },
    });
    expect(segments[1]).toMatchObject({
      kind: "citation",
      citation: {
        text: "旧教学流配置",
        comment: "teachingflow 彻底删除不需要保留",
      },
    });
    expect(segments[2]).toMatchObject({
      kind: "text",
      text: "我觉得按照前面的答案直接做吧",
    });
  });

  it("ignores citation markdown inside fenced or inline code spans", () => {
    const citation = makeCitation("quoted text", "my comment");
    const fenced = `Example:\n\n\`\`\`markdown\n${citation}\n\`\`\``;
    const inline = `Literal \`${citation}\` here`;

    expect(hasUserMessageCitations(fenced)).toBe(false);
    expect(hasUserMessageCitations(inline)).toBe(false);
    expect(splitUserMessageCitationSegments(fenced, "seg-1")).toEqual([
      { kind: "text", id: "seg-1:text:0", text: fenced },
    ]);
    expect(splitUserMessageCitationSegments(inline, "seg-2")).toEqual([
      { kind: "text", id: "seg-2:text:0", text: inline },
    ]);
  });

  it("keeps inline prose before and after a citation", () => {
    const citation = makeCitation("Keep latency low");
    const message = `Before\n\n${citation}\n\nAfter`;
    const segments = splitUserMessageCitationSegments(message, "seg-3");
    expect(segments.map((segment) => segment.kind)).toEqual(["text", "citation", "text"]);
    expect(segments[0]).toMatchObject({ kind: "text", text: "Before" });
    expect(segments[1]).toMatchObject({ kind: "citation", citation: { text: "Keep latency low" } });
    expect(segments[2]).toMatchObject({ kind: "text", text: "After" });
  });
});
