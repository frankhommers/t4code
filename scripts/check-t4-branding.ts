#!/usr/bin/env node
/**
 * Guards against unexpected "T3 Code" / "T3 Connect" branding in UI, agent copy, and i18n catalogs.
 * Run with `vp run check:t4-branding`.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const repoRoot = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");

const SOURCE_DIRS = [
  "apps/web/src",
  "apps/mobile/src",
  "apps/desktop/src",
  "packages/client-runtime/src",
] as const;

const SOURCE_FILES = [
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

const I18N_DIRS = [
  "apps/web/src/i18n/translations",
  "apps/mobile/src/i18n/translations",
  "apps/desktop/src/i18n/translations",
] as const;

interface AllowlistRule {
  readonly file: string;
  readonly pattern: RegExp;
  readonly reason: string;
}

// Verified runtime compatibility markers that must keep legacy "T3 Code" strings.
const SOURCE_ALLOWLIST: readonly AllowlistRule[] = [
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
const I18N_ALLOWLIST_KEYS = new Set<string>([
  "34ccbdf619b83be3", // Revoke "T3 Code · …"
  "badde72b8abcf6f1", // Enable T3 Code SnapShots
  "ccf65aac5ca40975", // Check T3 Code SnapShots
]);

const BRAND_PATTERN = /\bT3(?:[\s-]|%20)(?:Code|Connect)\b/u;
const MULTILINE_BRAND_PATTERN = /\bT3[ \t]*\r?\n[ \t]*(?:Code|Connect)\b/gu;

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

/** Replace block comments with spaces while preserving newlines for exact line numbers. */
function stripBlockComments(content: string): string {
  return content.replace(/\/\*[\s\S]*?\*\//gu, (match) => match.replace(/[^\r\n]/gu, " "));
}

function stripContextHints(line: string): string {
  return line.replace(/\$context:\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/gu, "");
}

function isAllowedSourceLine(relativePosix: string, line: string): boolean {
  return SOURCE_ALLOWLIST.some((rule) => rule.file === relativePosix && rule.pattern.test(line));
}

interface Finding {
  readonly location: string;
  readonly snippet: string;
}

const findings: Finding[] = [];
const sourcePaths = new Set<string>();

for (const dir of SOURCE_DIRS) {
  const fullDir = NodePath.join(repoRoot, dir);
  if (!NodeFS.existsSync(fullDir)) continue;
  const files: string[] = [];
  walkFiles(fullDir, files);
  for (const file of files) {
    const rel = toPosix(NodePath.relative(repoRoot, file));
    if (isScannedSourceFile(rel)) sourcePaths.add(rel);
  }
}

for (const file of SOURCE_FILES) {
  if (NodeFS.existsSync(NodePath.join(repoRoot, file))) {
    sourcePaths.add(file);
  }
}

for (const rel of [...sourcePaths].sort()) {
  const raw = NodeFS.readFileSync(NodePath.join(repoRoot, rel), "utf8");
  const stripped = stripBlockComments(raw);
  const lines = stripped.split(/\r?\n/u);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (trimmed.startsWith("//") || trimmed.startsWith("*")) continue;
    const withoutContext = stripContextHints(line);
    // Ignore trailing single-line comments without slicing URI schemes like `https://` or `t3code://`.
    const commentMatch = /(?<!:)\/\//u.exec(withoutContext);
    const codePart = commentMatch ? withoutContext.slice(0, commentMatch.index) : withoutContext;
    if (!BRAND_PATTERN.test(codePart)) continue;
    if (isAllowedSourceLine(rel, line)) continue;
    findings.push({
      location: `${rel}:${i + 1}`,
      snippet: trimmed.slice(0, 140),
    });
  }

  for (const match of stripped.matchAll(MULTILINE_BRAND_PATTERN)) {
    const index = match.index ?? 0;
    const lineNumber = stripped.slice(0, index).split(/\r?\n/u).length;
    const firstLine = (lines[lineNumber - 1] ?? "").trim();
    const secondLine = (lines[lineNumber] ?? "").trim();
    if (firstLine.startsWith("//") || secondLine.startsWith("//")) continue;
    if (firstLine.startsWith("*") || secondLine.startsWith("*")) continue;
    findings.push({
      location: `${rel}:${lineNumber}`,
      snippet: `${firstLine} ${secondLine}`.slice(0, 140),
    });
  }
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
    const catalog = JSON.parse(NodeFS.readFileSync(NodePath.join(fullDir, name), "utf8")) as Record<
      string,
      unknown
    >;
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
