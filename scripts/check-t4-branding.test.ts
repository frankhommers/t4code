import { describe, expect, it } from "vitest";
import { scanSourceText, stripJsCommentsPreservingLines } from "./check-t4-branding.ts";

describe("check-t4-branding", () => {
  it("does not treat /* or // inside string literals as comments", () => {
    const sample = [
      'const glob = "assets/*";',
      'const url = "https://example.com//path";',
      'const leaked = "Welcome to T3 Code";',
      'const afterInlineSlash = "foo // bar" + "T3 Connect";',
    ].join("\n");

    const stripped = stripJsCommentsPreservingLines(sample);
    expect(stripped).toContain("Welcome to T3 Code");
    expect(stripped).toContain("T3 Connect");

    const findings = scanSourceText("apps/web/src/sample.ts", sample, []);
    expect(findings.map((f) => f.location)).toEqual([
      "apps/web/src/sample.ts:3",
      "apps/web/src/sample.ts:4",
    ]);
  });

  it("ignores real line and block comments while catching split JSX brand text", () => {
    const sample = [
      "// T3 Code is mentioned in a comment only",
      "/* T3 Connect",
      "   in a block comment */",
      'export const view = <span>T3{" "}Code</span>;',
    ].join("\n");

    const findings = scanSourceText("apps/web/src/sample.tsx", sample, []);
    expect(findings.map((f) => f.location)).toEqual(["apps/web/src/sample.tsx:4"]);
  });

  it("catches inflected T3 brand forms such as Swedish genitive T3 Codes", () => {
    const sample = [
      'const sv1 = "T3 Codes bakgrundstjänst";',
      'const sv2 = "T3 Connects anslutning";',
      'export const jsx = <span>T3{" "}Codes</span>;',
      'const ok = "T4 Codes bakgrundstjänst";',
    ].join("\n");

    const findings = scanSourceText("apps/web/src/sample.tsx", sample, []);
    expect(findings.map((f) => f.location)).toEqual([
      "apps/web/src/sample.tsx:1",
      "apps/web/src/sample.tsx:2",
      "apps/web/src/sample.tsx:3",
    ]);
  });

  it("handles regex literals containing quotes inside template expressions without desyncing", () => {
    const sample = [
      "const quoted = `'${word.replace(/['\\u2018\\u2019]/g, \"$&$&\")}'`;",
      "// Through a shim T3 Code runs whatever mise resolves.",
      'const ok = "T4 Code";',
    ].join("\n");

    expect(scanSourceText("apps/web/src/sample.ts", sample, [])).toEqual([]);
  });
});
