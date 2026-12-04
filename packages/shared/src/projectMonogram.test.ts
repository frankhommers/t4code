import { describe, expect, it } from "vite-plus/test";

import { projectMonogram } from "./projectMonogram.ts";

describe("projectMonogram", () => {
  it("uses two letters for Latin names", () => {
    expect(projectMonogram("Paseo")).toBe("PO");
    expect(projectMonogram("OpenLess")).toBe("OS");
    expect(projectMonogram("Auto Monogram")).toBe("AM");
    expect(projectMonogram("web2 app")).toBe("W2");
    expect(projectMonogram("Café Ünïcode")).toBe("CÜ");
  });

  it("uses one character for CJK names", () => {
    expect(projectMonogram("健康顾问")).toBe("健");
    expect(projectMonogram("定时任务与编排")).toBe("定");
    expect(projectMonogram("ひらがな")).toBe("ひ");
    expect(projectMonogram("カタカナ")).toBe("カ");
    expect(projectMonogram("건강 상담")).toBe("건");
    expect(projectMonogram("〆切管理")).toBe("〆");
    expect(projectMonogram("ー長")).toBe("ー");
  });

  it("normalizes width and keeps supplementary ideographs whole", () => {
    expect(projectMonogram("ｶﾞﾅ")).toBe("ガ");
    expect(projectMonogram("𠮷野家")).toBe("𠮷");
  });

  it("keys mixed names on their first letter or number", () => {
    expect(projectMonogram("健康App")).toBe("健");
    expect(projectMonogram("  健康 Paseo")).toBe("健");
    expect(projectMonogram("Paseo 健康")).toBe("P健");
    expect(projectMonogram("AI助手")).toBe("A手");
  });

  it("keeps Brahmic, Khmer, Myanmar, and Balinese conjuncts intact", () => {
    expect(projectMonogram("ශ්\u200Dරී")).toBe("ශ්\u200Dරී");
    expect(projectMonogram("ශ්\u200Dරී ලංකා")).toBe("ශ්\u200Dරීලං");
    expect(projectMonogram("ප්\u200Dරොජෙක්ට්")).toBe("ප්\u200Dරොට්");
    expect(projectMonogram("ක්\u200DAPI2")).toBe("ක්A");
    expect(projectMonogram("\u1000\u1039\u1000 Alpha")).toBe("\u1000\u1039\u1000A");
    expect(projectMonogram("\u1B13\u1B44\u1B31 Alpha")).toBe("\u1B13\u1B44\u1B31A");
    expect(projectMonogram("\u1000\u1039\u1000")).toBe("\u1000\u1039\u1000");
    expect(projectMonogram("\u1B05\u1B44")).toBe("\u1B05\u1B44\u1B05\u1B44");
    expect(projectMonogram("\uA98F\uA9C0\uA9B1 Alpha")).toBe("\uA98F\uA9C0\uA9B1A");
    expect(projectMonogram("\uA98F\uA9C0\uA9B1")).toBe("\uA98F\uA9C0\uA9B1");
    expect(projectMonogram("\u1A20\u1A60\u1A20 Alpha")).toBe("\u1A20\u1A60\u1A20A");
    expect(projectMonogram("\u1A20\u1A60\u1A20")).toBe("\u1A20\u1A60\u1A20");
    expect(projectMonogram("\u1A20\u1A65\u1A75\u1A60\u200D\u1A36 Alpha")).toBe(
      "\u1A20\u1A65\u1A60\u1A75\u200D\u1A36A",
    );
  });

  it("falls back when the name has no letters or digits", () => {
    expect(projectMonogram("")).toBe("PR");
    expect(projectMonogram("—")).toBe("PR");
  });
});
