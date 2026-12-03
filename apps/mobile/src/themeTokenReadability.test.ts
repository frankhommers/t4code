import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

const MOBILE_ROOT = NodePath.resolve(import.meta.dirname, "..");
const SRC_ROOT = NodePath.join(MOBILE_ROOT, "src");
const THEMES_CSS_PATH = NodePath.join(MOBILE_ROOT, "generated-uniwind-themes.css");

const TAILWIND_PALETTE_PREFIXES = new Set([
  "white",
  "black",
  "transparent",
  "current",
  "inherit",
  "slate",
  "gray",
  "zinc",
  "neutral",
  "stone",
  "red",
  "orange",
  "amber",
  "yellow",
  "lime",
  "green",
  "emerald",
  "teal",
  "cyan",
  "sky",
  "blue",
  "indigo",
  "violet",
  "purple",
  "fuchsia",
  "pink",
  "rose",
]);

const TEXT_NON_COLOR_UTILITIES = new Set([
  "3xs",
  "2xs",
  "xs",
  "sm",
  "base",
  "lg",
  "xl",
  "2xl",
  "3xl",
  "4xl",
  "5xl",
  "6xl",
  "7xl",
  "8xl",
  "9xl",
  "left",
  "center",
  "right",
  "justify",
  "start",
  "end",
  "wrap",
  "nowrap",
  "balance",
  "pretty",
  "ellipsis",
  "clip",
]);

const BORDER_NON_COLOR_UTILITIES = new Set([
  "0",
  "2",
  "4",
  "8",
  "t",
  "b",
  "l",
  "r",
  "x",
  "y",
  "s",
  "e",
  "solid",
  "dashed",
  "dotted",
  "double",
  "hidden",
  "none",
  "collapse",
  "separate",
  "continuous",
  "hairline",
]);

const BG_NON_COLOR_UTILITIES = new Set([
  "none",
  "auto",
  "cover",
  "contain",
  "bottom",
  "center",
  "left",
  "right",
  "top",
  "fixed",
  "local",
  "scroll",
  "clip",
  "origin",
  "repeat",
  "no-repeat",
  "gradient",
]);

// CSS property names that appear inside raw HTML/CSS strings embedded in TS modules.
const CSS_PROPERTY_ALLOWLIST = new Set([
  "border-radius",
  "border-box",
  "border-collapse",
  "border-spacing",
  "border-width",
  "border-style",
  "border-color",
  "text-size",
  "text-align",
  "text-decoration",
  "text-transform",
  "text-overflow",
  "text-indent",
  "text-rendering",
  "text-shadow",
  "text-variable",
]);

// Soft background-only surface tokens that have ~1.1:1 contrast when mistakenly used for text.
const BACKGROUND_ONLY_TEXT_TOKENS = new Set([
  "text-danger",
  "text-warning",
  "text-update",
  "text-secondary",
  "text-subtle",
  "text-subtle-strong",
]);

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(fullPath, out);
    } else if (
      (entry.name.endsWith(".tsx") || entry.name.endsWith(".ts")) &&
      !entry.name.endsWith(".test.ts") &&
      !entry.name.endsWith(".test.tsx")
    ) {
      out.push(fullPath);
    }
  }
  return out;
}

function loadDefinedColorTokens(): ReadonlySet<string> {
  const css = NodeFS.readFileSync(THEMES_CSS_PATH, "utf8");
  const tokens = new Set<string>();
  for (const match of css.matchAll(/--color-([a-z0-9-]+):/g)) {
    if (match[1]) tokens.add(match[1]);
  }
  return tokens;
}

describe("mobile theme token readability", () => {
  const definedColors = loadDefinedColorTokens();
  const sourceFiles = walkSourceFiles(SRC_ROOT);

  it("never references undefined Uniwind color tokens in mobile source files", () => {
    const violations: string[] = [];

    for (const filePath of sourceFiles) {
      const relativePath = NodePath.relative(MOBILE_ROOT, filePath);
      const lines = NodeFS.readFileSync(filePath, "utf8").split("\n");
      lines.forEach((line, index) => {
        for (const match of line.matchAll(
          /(?:^|[\s"`'(:])((?:text|bg|border|accent)-[a-z0-9-]+)(?:\/[0-9]+)?(?![a-zA-Z0-9_-])/g,
        )) {
          const full = match[1];
          if (!full || CSS_PROPERTY_ALLOWLIST.has(full)) continue;
          const dash = full.indexOf("-");
          const prefix = full.slice(0, dash);
          const token = full.slice(dash + 1);
          if (prefix === "text" && TEXT_NON_COLOR_UTILITIES.has(token)) continue;
          if (
            prefix === "border" &&
            (BORDER_NON_COLOR_UTILITIES.has(token) || /^[trblxyse](?:-[0-9]+)?$/.test(token))
          ) {
            continue;
          }
          if (
            prefix === "bg" &&
            (BG_NON_COLOR_UTILITIES.has(token) ||
              token.startsWith("gradient-") ||
              token.startsWith("linear-"))
          ) {
            continue;
          }
          const basePalette = token.split("-")[0] ?? "";
          if (TAILWIND_PALETTE_PREFIXES.has(basePalette)) continue;
          if (definedColors.has(token)) continue;
          violations.push(`${relativePath}:${index + 1}: ${full}`);
        }
      });
    }

    expect(violations).toEqual([]);
  });

  it("never applies background-only tint tokens or uncalibrated text-primary to text", () => {
    const violations: string[] = [];

    for (const filePath of sourceFiles) {
      const relativePath = NodePath.relative(MOBILE_ROOT, filePath);
      const lines = NodeFS.readFileSync(filePath, "utf8").split("\n");
      lines.forEach((line, index) => {
        // Non-text programmatic color reads (e.g. SVG / native activity indicator) are allowed.
        if (line.includes('useResolveClassNames("text-primary")')) return;

        for (const match of line.matchAll(
          /(?:^|[\s"`'(:])(text-[a-z0-9-]+)(?:\/[0-9]+)?(?![a-zA-Z0-9_-])/g,
        )) {
          const cls = match[1];
          if (!cls) continue;
          if (BACKGROUND_ONLY_TEXT_TOKENS.has(cls) || cls === "text-primary") {
            violations.push(`${relativePath}:${index + 1}: ${cls}`);
          }
        }
      });
    }

    expect(violations).toEqual([]);
  });

  it("never applies background-only tint tokens to icon tintColorClassName", () => {
    const GLASS_BG_TINT_ALLOWLIST = new Set([
      "src/components/ui/Button.tsx",
      "src/components/ui/IconButton.tsx",
      "src/components/ui/ControlPill.tsx",
    ]);
    const violations: string[] = [];

    for (const filePath of sourceFiles) {
      const relativePath = NodePath.relative(MOBILE_ROOT, filePath);
      if (GLASS_BG_TINT_ALLOWLIST.has(relativePath)) continue;
      const lines = NodeFS.readFileSync(filePath, "utf8").split("\n");
      lines.forEach((line, index) => {
        for (const match of line.matchAll(
          /(?:^|[\s"`'(:])(accent-(?:danger|warning|update|secondary|subtle|subtle-strong))(?![a-zA-Z0-9_-])/g,
        )) {
          violations.push(`${relativePath}:${index + 1}: ${match[1]}`);
        }
      });
    }

    expect(violations).toEqual([]);
  });
});
