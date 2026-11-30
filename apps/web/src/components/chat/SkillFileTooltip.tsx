import type { EnvironmentId, ServerProviderSkill } from "@t3tools/contracts";
import {
  formatProviderSkillDisplayName,
  parseSkillFrontmatter,
  skillFolderNameFromPath,
} from "@t3tools/shared/inlineSkills";

import { useProjectFileQuery } from "../files/projectFilesQueryState";
import { SkillChipIcon, skillPopoverDescription } from "./SkillInlineText";
import { WorkspaceEntryTooltip } from "./WorkspaceEntryIcon";

const FALLBACK_ENV_ID = "" as EnvironmentId;

export function SkillFileTooltip(props: {
  readonly skill: ServerProviderSkill | undefined;
  readonly path: string;
  readonly targetPath: string;
  readonly panelPath: string | null;
  readonly cwd: string | undefined;
  readonly environmentId: EnvironmentId | null;
}) {
  const readPath = props.panelPath ?? props.path;
  // Only read SKILL.md frontmatter on hover when the skill is absent from the loaded catalog.
  const shouldReadFrontmatter =
    props.skill === undefined && props.environmentId !== null && readPath.length > 0;
  const fileQuery = useProjectFileQuery(
    props.environmentId ?? FALLBACK_ENV_ID,
    props.cwd ?? "",
    shouldReadFrontmatter ? readPath : null,
    shouldReadFrontmatter,
  );
  const frontmatter =
    shouldReadFrontmatter && fileQuery.data?.contents
      ? parseSkillFrontmatter(fileQuery.data.contents)
      : undefined;

  const skillName =
    props.skill !== undefined
      ? formatProviderSkillDisplayName(props.skill)
      : (frontmatter?.name ?? skillFolderNameFromPath(props.path));
  const description =
    props.skill !== undefined
      ? skillPopoverDescription(props.skill)
      : (frontmatter?.description ?? null);

  if (!skillName && !description) {
    return (
      <WorkspaceEntryTooltip
        path={props.path}
        label={props.targetPath}
        environmentId={props.environmentId}
      />
    );
  }

  return (
    <div className="flex flex-col gap-1.5 py-0.5 text-left" data-slot="skill-file-tooltip">
      <div className="flex items-center gap-1.5">
        <span className="inline-flex size-3.5 shrink-0 items-center justify-center text-muted-foreground">
          <SkillChipIcon />
        </span>
        <span className="truncate font-semibold text-foreground text-xs">{skillName}</span>
      </div>
      {description ? (
        <p className="line-clamp-4 text-muted-foreground text-xs leading-relaxed">{description}</p>
      ) : null}
      <p className="truncate border-t border-border/50 pt-1 font-mono text-2xs text-muted-foreground/80">
        {props.targetPath}
      </p>
    </div>
  );
}
