#!/usr/bin/env node
/**
 * Guards against unexpected "T3 Code" / "T3 Connect" branding in UI, agent copy, and i18n catalogs.
 * Run with `vp run check:t4-branding`.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const defaultRepoRoot = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "..",
);

export const SOURCE_DIRS = [
  "apps/web/src",
  "apps/mobile/src",
  "apps/desktop/src",
  "packages/client-runtime/src",
] as const;

export const SOURCE_FILES = [
  "packages/provider-core/src/server/orchestrationInstructions.ts",
  "packages/provider-core/src/server/runtimeInstructions.ts",
  "packages/provider-core/src/server/textGenerationPrompts.ts",
  "packages/provider-core/src/server/compatibility.ts",
  "packages/provider-core/src/server/failure.ts",
  "packages/provider-core/src/server/maintenanceResolver.ts",
  "packages/contracts/src/orchestrationV2.ts",
  "packages/contracts/src/orchestratorMcp.ts",
  "packages/contracts/src/pullRequest.ts",
  "packages/contracts/src/preview.ts",
  "packages/contracts/src/managedPolicy.ts",
  "packages/contracts/src/browserImport.ts",
  "packages/contracts/src/server.ts",
  "packages/contracts/src/guestShare.ts",
  "packages/contracts/src/device.ts",
  "packages/shared/src/relayClient.ts",
  "packages/shared/src/promptLinksCopy.ts",
  "packages/shared/src/promptLinks.ts",
  "packages/shared/src/usageLimits.ts",
  "packages/shared/src/codexAuthHandoff.ts",
  "packages/shared/src/codexAuthCallback.ts",
  "packages/shared/src/managedPolicyFile.ts",
  "packages/shared/src/authScopeOptions.ts",
  "packages/shared/src/themeCss.ts",
] as const;

export const I18N_DIRS = [
  "apps/web/src/i18n/translations",
  "apps/mobile/src/i18n/translations",
  "apps/desktop/src/i18n/translations",
] as const;

export interface AllowlistRule {
  readonly file: string;
  readonly pattern: RegExp;
  readonly reason: string;
}

// Verified runtime compatibility markers that must keep legacy "T3 Code" strings.
export const SOURCE_ALLOWLIST: readonly AllowlistRule[] = [
  {
    file: "apps/desktop/src/app/DesktopCliShim.ts",
    pattern: /export const MARKER = "Written by T3 Code:/u,
    reason: "CLI shim ownership marker checked before replacing existing shims",
  },
  {
    file: "apps/desktop/src/app/DesktopCliCommand.ts",
    pattern: /# Added by T3 Code|left another T3 Code app's t3 command/u,
    reason: "Shell RC compatibility marker and internal log message",
  },
  {
    file: "apps/desktop/src/app/DesktopUserData.ts",
    pattern: /legacy:\s*"T3 Code \((?:Dev|Alpha)\)"/u,
    reason: "Legacy user-data directory migration",
  },
  {
    file: "apps/desktop/src/app/DesktopLegacyLocalStorage.ts",
    pattern: /V1_PROFILE_NAMES\s*=\s*\["T3 Code \(Alpha\)"/u,
    reason: "Legacy v1 localStorage profile migration",
  },
  {
    file: "apps/desktop/src/snapShot/KdeSnapShot.ts",
    pattern: /"Name=T3 Code SnapShots"/u,
    reason: "Matches KDE capture helper desktop entry name",
  },
  {
    file: "apps/web/src/components/settings/SnapShotSetupDialog.tsx",
    pattern: /T3 Code SnapShots/u,
    reason: "Matches GNOME SnapShots extension metadata name",
  },
  {
    file: "apps/web/src/components/settings/LinkedEnvironmentsSettings.tsx",
    pattern: /T3 Code · …/u,
    reason: "Matches PeerLinks.ts LINK_CLIENT_NAME_PREFIX for existing linked sessions",
  },
  {
    file: "apps/web/src/cloud/useCloudLinkController.ts",
    pattern: /console\.error\("\[t3-connect\]/u,
    reason: "Internal console diagnostic log",
  },
];

// i18n keys whose English source intentionally references a verified compat name.
export const I18N_ALLOWLIST_KEYS = new Set<string>([
  "17acf807aa38a29a", // Revoke "T3 Code · …"
  "d68983a388835743", // Enable T3 Code SnapShots
  "b699ae86604091ff", // Check T3 Code SnapShots
]);

const BRAND_PATTERN = /\bT3(?:[\s-]|%20)(?:Code|Connect)s?\b/u;
const JSX_SPLIT_BRAND_PATTERN = /\bT3\s*\{\s*["']\s+["']\s*\}\s*(?:Code|Connect)s?\b/u;
const MULTILINE_BRAND_PATTERN = /\bT3[ \t]*\r?\n[ \t]*(?:Code|Connect)s?\b/gu;

export interface BrandingFinding {
  readonly location: string;
  readonly snippet: string;
}

function toPosix(relativePath: string): string {
  return relativePath.split(NodePath.sep).join("/");
}

function isScannedSourceFile(relativePosix: string): boolean {
  if (!/\.(?:[cm]?[jt]sx?)$/u.test(relativePosix)) return false;
  if (/\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(relativePosix)) return false;
  if (relativePosix.includes("/__tests__/") || relativePosix.includes("/translations/")) {
    return false;
  }
  return true;
}

function walkFiles(dirAbsolute: string, results: string[]): void {
  for (const entry of NodeFS.readdirSync(dirAbsolute, { withFileTypes: true })) {
    const full = NodePath.join(dirAbsolute, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "translations") {
        continue;
      }
      walkFiles(full, results);
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
}

/**
 * Strips `//` line comments and `/* ... *\/` block comments while respecting string literals,
 * template literals (including `${...}` expressions), and regex literals so `"/*"`, `"//"`, or
 * `/[']/` never blind lines or desync string state. Preserves `\r` and `\n` for exact line numbers.
 */
export function stripJsCommentsPreservingLines(source: string): string {
  let out = "";
  let i = 0;
  const len = source.length;
  const templateBraceDepths: number[] = [];
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inRegex = false;
  let inRegexClass = false;
  let inLineComment = false;
  let inBlockComment = false;
  let canStartRegex = true;

  const isRegexPrecedingKeyword = (endIdx: number): boolean => {
    let start = endIdx - 1;
    while (start >= 0 && /[\w$]/u.test(source[start]!)) start--;
    const word = source.slice(start + 1, endIdx);
    return (
      word === "return" ||
      word === "case" ||
      word === "throw" ||
      word === "in" ||
      word === "of" ||
      word === "typeof" ||
      word === "void" ||
      word === "delete" ||
      word === "new" ||
      word === "yield" ||
      word === "await" ||
      word === "else"
    );
  };

  while (i < len) {
    const ch = source[i]!;
    const next = i + 1 < len ? source[i + 1]! : "";

    if (inLineComment) {
      if (ch === "\n" || ch === "\r") {
        inLineComment = false;
        out += ch;
      } else {
        out += " ";
      }
      i++;
      continue;
    }

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        out += "  ";
        i += 2;
      } else if (ch === "\n" || ch === "\r") {
        out += ch;
        i++;
      } else {
        out += " ";
        i++;
      }
      continue;
    }

    if (inRegex) {
      out += ch;
      if (ch === "\\" && i + 1 < len) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === "[") inRegexClass = true;
      else if (ch === "]") inRegexClass = false;
      else if (ch === "/" && !inRegexClass) {
        inRegex = false;
        canStartRegex = false;
      } else if (ch === "\n") {
        inRegex = false;
        inRegexClass = false;
      }
      i++;
      continue;
    }

    if (inSingle) {
      out += ch;
      if (ch === "\\" && i + 1 < len) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === "'" || ch === "\n") {
        inSingle = false;
        canStartRegex = false;
      }
      i++;
      continue;
    }

    if (inDouble) {
      out += ch;
      if (ch === "\\" && i + 1 < len) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '"' || ch === "\n") {
        inDouble = false;
        canStartRegex = false;
      }
      i++;
      continue;
    }

    if (inTemplate) {
      out += ch;
      if (ch === "\\" && i + 1 < len) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === "`") {
        inTemplate = false;
        canStartRegex = false;
        i++;
        continue;
      }
      if (ch === "$" && next === "{") {
        out += "{";
        templateBraceDepths.push(1);
        inTemplate = false;
        canStartRegex = true;
        i += 2;
        continue;
      }
      i++;
      continue;
    }

    // Normal code state
    if (ch === "/" && next === "/") {
      inLineComment = true;
      out += "  ";
      i += 2;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      out += "  ";
      i += 2;
      continue;
    }
    if (ch === "/" && canStartRegex) {
      inRegex = true;
      inRegexClass = false;
      out += ch;
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === "`") {
      inTemplate = true;
      out += ch;
      i++;
      continue;
    }
    if (templateBraceDepths.length > 0) {
      if (ch === "{") {
        templateBraceDepths[templateBraceDepths.length - 1]! += 1;
      } else if (ch === "}") {
        templateBraceDepths[templateBraceDepths.length - 1]! -= 1;
        if (templateBraceDepths[templateBraceDepths.length - 1] === 0) {
          templateBraceDepths.pop();
          inTemplate = true;
          out += ch;
          i++;
          continue;
        }
      }
    }

    if (!/\s/u.test(ch)) {
      if (/[([{:;,=!?&|+\-*~^%<>]/u.test(ch)) {
        canStartRegex = true;
      } else if (/[)\]}]/u.test(ch)) {
        canStartRegex = false;
      } else if (/[\w$]/u.test(ch)) {
        // Check on the final char of an identifier whether it is a keyword that can precede a regex.
        const isLastWordChar = i + 1 >= len || !/[\w$]/u.test(source[i + 1]!);
        if (isLastWordChar) {
          canStartRegex = isRegexPrecedingKeyword(i + 1);
        }
      }
    }

    out += ch;
    i++;
  }

  return out;
}

function stripContextHints(line: string): string {
  return line
    .replace(/\$context:\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/gu, "")
    .replace(
      /\b(?:gt|msg)\(\s*\{\s*context:\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\s*,?\s*\}\s*\)/gu,
      "gt()",
    );
}

function isAllowedSourceLine(
  relativePosix: string,
  line: string,
  allowlist: readonly AllowlistRule[],
): boolean {
  return allowlist.some((rule) => rule.file === relativePosix && rule.pattern.test(line));
}

export function scanSourceText(
  relativePosix: string,
  raw: string,
  allowlist: readonly AllowlistRule[] = SOURCE_ALLOWLIST,
): BrandingFinding[] {
  const findings: BrandingFinding[] = [];
  const stripped = stripJsCommentsPreservingLines(raw);
  const lines = stripped.split(/\r?\n/u);
  const rawLines = raw.split(/\r?\n/u);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const withoutContext = stripContextHints(line);
    if (!BRAND_PATTERN.test(withoutContext) && !JSX_SPLIT_BRAND_PATTERN.test(withoutContext)) {
      continue;
    }
    if (isAllowedSourceLine(relativePosix, rawLines[i] ?? line, allowlist)) continue;
    findings.push({
      location: `${relativePosix}:${i + 1}`,
      snippet: trimmed.slice(0, 140),
    });
  }

  for (const match of stripped.matchAll(MULTILINE_BRAND_PATTERN)) {
    const index = match.index ?? 0;
    const lineNumber = stripped.slice(0, index).split(/\r?\n/u).length;
    const firstLine = (lines[lineNumber - 1] ?? "").trim();
    const secondLine = (lines[lineNumber] ?? "").trim();
    if (firstLine.length === 0 || secondLine.length === 0) continue;
    if (
      isAllowedSourceLine(relativePosix, rawLines[lineNumber - 1] ?? firstLine, allowlist) ||
      isAllowedSourceLine(relativePosix, rawLines[lineNumber] ?? secondLine, allowlist)
    ) {
      continue;
    }
    findings.push({
      location: `${relativePosix}:${lineNumber}`,
      snippet: `${firstLine} ${secondLine}`.slice(0, 140),
    });
  }

  return findings;
}

function main(): void {
  const repoRoot = defaultRepoRoot;
  const findings: BrandingFinding[] = [];
  const sourcePaths = new Set<string>();

  for (const dir of SOURCE_DIRS) {
    const fullDir = NodePath.join(repoRoot, dir);
    if (!NodeFS.existsSync(fullDir)) {
      findings.push({
        location: dir,
        snippet: `Configured SOURCE_DIRS entry is missing on disk`,
      });
      continue;
    }
    const files: string[] = [];
    walkFiles(fullDir, files);
    for (const file of files) {
      const rel = toPosix(NodePath.relative(repoRoot, file));
      if (isScannedSourceFile(rel)) sourcePaths.add(rel);
    }
  }

  for (const file of SOURCE_FILES) {
    const full = NodePath.join(repoRoot, file);
    if (!NodeFS.existsSync(full)) {
      findings.push({
        location: file,
        snippet: `Configured SOURCE_FILES entry is missing on disk (update scripts/check-t4-branding.ts)`,
      });
      continue;
    }
    sourcePaths.add(file);
  }

  for (const rel of [...sourcePaths].sort()) {
    const raw = NodeFS.readFileSync(NodePath.join(repoRoot, rel), "utf8");
    findings.push(...scanSourceText(rel, raw));
  }

  let catalogCount = 0;
  for (const dir of I18N_DIRS) {
    const fullDir = NodePath.join(repoRoot, dir);
    if (!NodeFS.existsSync(fullDir)) continue;
    const files = NodeFS.readdirSync(fullDir)
      .filter((name) => name.endsWith(".json"))
      .sort();
    for (const name of files) {
      catalogCount++;
      const rel = `${dir}/${name}`;
      const catalog = JSON.parse(
        NodeFS.readFileSync(NodePath.join(fullDir, name), "utf8"),
      ) as Record<string, unknown>;
      for (const [key, value] of Object.entries(catalog)) {
        if (I18N_ALLOWLIST_KEYS.has(key)) continue;
        const serialized = JSON.stringify(value);
        if (BRAND_PATTERN.test(serialized)) {
          findings.push({
            location: `${rel} [${key}]`,
            snippet: serialized.slice(0, 140),
          });
        }
      }
    }
  }

  if (findings.length === 0) {
    console.log(
      `[check:t4-branding] OK — scanned ${sourcePaths.size} source file(s) and ${catalogCount} i18n catalog(s), 0 unexpected T3 Code / T3 Connect brand strings.`,
    );
    process.exit(0);
  }

  console.error(
    `[check:t4-branding] FAILED — found ${findings.length} unexpected T3 Code / T3 Connect brand string(s):`,
  );
  for (const finding of findings) {
    console.error(`  - ${finding.location}: ${finding.snippet}`);
  }
  console.error(
    `\nUpdate user-facing/agent-facing copy to T4 Code / T4 Connect (or allowlist verified runtime compatibility markers in scripts/check-t4-branding.ts).`,
  );
  process.exit(1);
}

const isMain =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url);

if (isMain) {
  main();
}
