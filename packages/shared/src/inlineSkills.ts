import type { ServerProviderSkill } from "@t3tools/contracts";

export type InlineSkill = Pick<ServerProviderSkill, "name" | "displayName">;

export function formatProviderSkillDisplayName(
  skill: Pick<ServerProviderSkill, "name"> & { readonly displayName?: string | null | undefined },
): string {
  return skill.displayName?.trim() || skill.name;
}

const SKILL_TOKEN_REGEX =
  /(^|\s)\p{Sc}(?![0-9][0-9_]*(?:[kKmMbBtT]|[eE][0-9]+)?(?:\s|$))(?=[a-zA-Z0-9:_-]*[a-zA-Z])([a-zA-Z0-9][a-zA-Z0-9:_-]*)(?=\s|$)/gu;

export function* matchInlineSkills<Skill extends InlineSkill>(
  text: string,
  skills: readonly Skill[],
) {
  const byName = new Map<string, Skill | undefined>();
  for (const match of text.matchAll(SKILL_TOKEN_REGEX)) {
    const name = match[2] ?? "";
    if (!byName.has(name)) {
      byName.set(
        name,
        skills.find((candidate) => candidate.name === name),
      );
    }
    const skill = byName.get(name);
    if (!skill) continue;
    const start = match.index + (match[1]?.length ?? 0);
    yield { start, end: match.index + match[0].length, skill, rawText: `$${name}` };
  }
}

function normalizedPathSegments(filePath: string): string[] {
  return filePath
    .replaceAll("\\", "/")
    .split("/")
    .filter((segment) => segment.length > 0);
}

export function isSkillMarkdownPath(filePath: string): boolean {
  const segments = normalizedPathSegments(filePath);
  const basename = segments[segments.length - 1];
  return basename !== undefined && basename.toLowerCase() === "skill.md";
}

export function skillFolderNameFromPath(filePath: string): string | null {
  if (!isSkillMarkdownPath(filePath)) return null;
  const segments = normalizedPathSegments(filePath);
  const folder = segments[segments.length - 2];
  if (folder === undefined || folder === "." || folder === ".." || /^[A-Za-z]:$/.test(folder)) {
    return null;
  }
  return folder.normalize("NFC");
}

/**
 * Matches a `SKILL.md` file path against the provider's loaded skill catalog.
 * Checks normalized full/suffix path first, then falls back to enclosing skill folder name
 * when the link points through a symlinked or alternate skills directory.
 */
export function findSkillForFilePath<
  Skill extends { readonly name: string; readonly path?: string | null | undefined },
>(filePath: string, skills: readonly Skill[]): Skill | undefined {
  if (skills.length === 0 || !isSkillMarkdownPath(filePath)) return undefined;
  const target = filePath.replaceAll("\\", "/").replace(/\/+$/, "").normalize("NFC");

  for (const skill of skills) {
    if (!skill.path) continue;
    const skillPath = skill.path.replaceAll("\\", "/").replace(/\/+$/, "").normalize("NFC");
    if (
      skillPath === target ||
      skillPath.endsWith(`/${target}`) ||
      target.endsWith(`/${skillPath}`)
    ) {
      return skill;
    }
  }

  const folderName = skillFolderNameFromPath(filePath);
  if (!folderName) return undefined;
  const folderLower = folderName.toLowerCase();
  return (
    skills.find((skill) => skill.name.normalize("NFC") === folderName) ??
    skills.find((skill) => skill.name.normalize("NFC").toLowerCase() === folderLower)
  );
}

export interface ParsedSkillFrontmatter {
  readonly name?: string;
  readonly description?: string;
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replaceAll('\\"', '"')
      .replaceAll("\\n", " ")
      .replaceAll("\\\\", "\\")
      .trim();
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replaceAll("''", "'").trim();
  }
  return trimmed;
}

/**
 * Lightweight YAML frontmatter extractor for `SKILL.md` hover fallback when a linked
 * skill file is not yet in the active provider's skill catalog.
 */
export function parseSkillFrontmatter(markdown: string): ParsedSkillFrontmatter {
  const normalized = markdown.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
  if (!normalized.startsWith("---\n")) return {};
  const endIndex = normalized.indexOf("\n---", 4);
  if (endIndex < 0) return {};

  const lines = normalized.slice(4, endIndex).split("\n");
  let name: string | undefined;
  let description: string | undefined;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const match = /^(name|description)\s*:\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1];
    const rest = (match[2] ?? "").trim();

    let value: string;
    if (rest === "|" || rest === "|-" || rest === ">" || rest === ">-") {
      const folded = rest.startsWith(">");
      const blockLines: string[] = [];
      let blockIndent: number | null = null;
      while (i + 1 < lines.length) {
        const nextLine = lines[i + 1] ?? "";
        if (nextLine.trim().length === 0) {
          blockLines.push("");
          i += 1;
          continue;
        }
        const indentMatch = /^(\s+)/.exec(nextLine);
        if (!indentMatch) break;
        const indent = indentMatch[1]!.length;
        if (blockIndent === null) blockIndent = indent;
        if (indent < blockIndent) break;
        blockLines.push(nextLine.slice(blockIndent));
        i += 1;
      }
      value = (folded ? blockLines.join(" ").replace(/\s+/g, " ") : blockLines.join("\n")).trim();
    } else {
      value = unquoteYamlScalar(rest);
    }

    if (value.length === 0) continue;
    if (key === "name" && name === undefined) name = value;
    if (key === "description" && description === undefined) description = value;
  }

  return {
    ...(name !== undefined ? { name } : {}),
    ...(description !== undefined ? { description } : {}),
  };
}
