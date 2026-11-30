import type {
  ProviderContextBreakdown,
  ProviderContextCategoryId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import { msg, T, useGT, useLocale, useMessages } from "gt-react";
import {
  BookOpenIcon,
  ChevronDownIcon,
  FileTextIcon,
  RefreshCwIcon,
  WrenchIcon,
} from "lucide-react";
import { useState } from "react";

import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { useRightPanelStore } from "../../rightPanelStore";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { formatContextWindowCompactionMessage } from "./compaction.logic";
import {
  buildContextBreakdownView,
  formatCompactFilePath,
  type ContextBreakdownSegment,
  type ContextSegmentTone,
} from "./ThreadDetailsContext.logic";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
  THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS,
} from "./threadDetailsPanelStyles";

export interface ThreadDetailsCompactionInput {
  readonly available: boolean;
  readonly disabled: boolean;
  readonly running: boolean;
  readonly onCompact: () => void;
}

const TONE_DOT_CLASS: Record<ContextSegmentTone, string> = {
  messages: "bg-blue-500",
  mcp: "bg-orange-500",
  systemTools: "bg-emerald-500",
  systemPrompt: "bg-amber-500",
  skills: "bg-zinc-500 dark:bg-zinc-400",
  memory: "bg-slate-400 dark:bg-slate-500",
  tools: "bg-zinc-400 dark:bg-zinc-500",
  buffer: "bg-muted-foreground/35",
  free: "bg-muted-foreground/15",
};

const CATEGORY_LABELS: Partial<Record<ProviderContextCategoryId, string>> = {
  system_prompt: msg("System prompt"),
  system_tools: msg("System tools"),
  mcp_tools: msg("MCP tools"),
  mcp_instructions: msg("MCP server instructions"),
  mcp_tools_deferred: msg("MCP tools (deferred)"),
  system_tools_deferred: msg("System tools (deferred)"),
  custom_agents: msg("Custom agents"),
  memory_files: msg("Memory files"),
  skills: msg("Skills"),
  messages: msg("Messages"),
  input: msg("Input"),
  cached_input: msg("Cached input"),
  output: msg("Output"),
  reasoning: msg("Reasoning"),
  autocompact_buffer: msg("Autocompact buffer"),
  compact_buffer: msg("Compact buffer"),
  free_space: msg("Free space"),
};

function categoryDisplayName(
  segment: ContextBreakdownSegment,
  resolve: ReturnType<typeof useMessages>,
): string {
  if (segment.id !== undefined) {
    const known = CATEGORY_LABELS[segment.id];
    if (known !== undefined) return resolve(known);
  }
  return segment.name;
}

export function ThreadDetailsContext({
  threadRef,
  usage,
  breakdown,
  workspacePath,
  loading,
  onRefresh,
  compaction,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly usage: ContextWindowSnapshot | null;
  readonly breakdown: ProviderContextBreakdown | null;
  readonly workspacePath: string | null;
  readonly loading: boolean;
  readonly onRefresh?: () => void;
  readonly compaction?: ThreadDetailsCompactionInput;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const [expanded, setExpanded] = useState(false);
  const [hoveredSegmentKey, setHoveredSegmentKey] = useState<string | null>(null);
  const [mcpToolsOpen, setMcpToolsOpen] = useState(false);
  const [memoryFilesOpen, setMemoryFilesOpen] = useState(false);
  const [skillsOpen, setSkillsOpen] = useState(false);

  const view = buildContextBreakdownView(breakdown, usage);
  if (view === null) return null;

  const usedTokensText = formatContextWindowTokens(view.totalTokens);
  const maxTokensText = view.maxTokens !== null ? formatContextWindowTokens(view.maxTokens) : null;
  const compactValue =
    maxTokensText !== null ? `${usedTokensText} / ${maxTokensText}` : usedTokensText;
  const tone =
    view.usedPercent === null
      ? null
      : view.usedPercent >= 90
        ? "error"
        : view.usedPercent >= 80
          ? "warning"
          : null;

  const nativeBreakdown = view.isNativeBreakdown ? breakdown : null;
  const mcpTools = nativeBreakdown?.mcpTools ?? [];
  const memoryFiles = nativeBreakdown?.memoryFiles ?? [];
  const skills = nativeBreakdown?.skills ?? [];
  const hasExpandableDetails =
    view.isNativeBreakdown &&
    (view.usedRows.length > 0 ||
      view.spaceRows.length > 0 ||
      view.deferredRows.length > 0 ||
      mcpTools.length > 0 ||
      memoryFiles.length > 0 ||
      skills.length > 0);
  const isExpanded = expanded && hasExpandableDetails;

  const showCompactAction = Boolean(compaction?.available);
  const showCompactionFooter =
    showCompactAction ||
    (view.tokensUntilAutoCompact !== null && view.autoCompactThreshold !== null);

  const openFile = (filePath: string) => {
    useRightPanelStore.getState().openFile(threadRef, filePath);
  };

  const renderProgressBar = (heightClass: string, interactive: boolean) => (
    <span
      className={cn(
        "relative flex w-full gap-px overflow-hidden rounded-full bg-muted-foreground/22 dark:bg-muted-foreground/20",
        heightClass,
      )}
    >
      {view.barSegments.length > 0 ? (
        view.barSegments.map((segment) => (
          <span
            key={segment.key}
            className={cn(
              "h-full shrink-0 transition-opacity",
              TONE_DOT_CLASS[segment.tone],
              interactive &&
                hoveredSegmentKey !== null &&
                hoveredSegmentKey !== segment.key &&
                "opacity-35",
            )}
            style={{ width: `${segment.barWidthPercent}%` }}
          />
        ))
      ) : view.usedPercent !== null && view.usedPercent > 0 ? (
        <span
          className={cn(
            "h-full rounded-full",
            tone === "error" ? "bg-error" : tone === "warning" ? "bg-warning" : "bg-foreground/75",
          )}
          style={{ width: `max(${view.usedPercent}%, 6px)` }}
        />
      ) : null}
      {view.autoCompactTickPercent !== null ? (
        <span
          aria-hidden
          className="absolute inset-y-0 w-[1.5px] -translate-x-1/2 bg-foreground/75"
          style={{ left: `clamp(0.75px, ${view.autoCompactTickPercent}%, calc(100% - 0.75px))` }}
        />
      ) : null}
    </span>
  );

  const rowAriaLabel =
    view.usedPercent !== null
      ? gt("Context: {used}% used", { used: view.usedPercent })
      : gt("Context: {usedTokens} tokens used", { usedTokens: usedTokensText });

  const percentLabel = (
    <span
      className={cn(
        "shrink-0 text-xs font-medium tabular-nums",
        tone === "error"
          ? "text-error-foreground"
          : tone === "warning"
            ? "text-warning-foreground"
            : "text-foreground/80",
      )}
    >
      {view.usedPercent !== null ? `${view.usedPercent}%` : usedTokensText}
    </span>
  );

  return (
    <ThreadDetailsSection
      headingId="thread-details-context-heading"
      title={gt("Context window")}
      showHeading={false}
    >
      <div className="flex flex-col">
        <Tooltip>
          <TooltipTrigger
            render={
              hasExpandableDetails ? (
                <ThreadDetailsControl
                  variant="ghost"
                  size="sm"
                  part="row"
                  aria-expanded={isExpanded}
                  aria-label={rowAriaLabel}
                  onClick={() => {
                    const next = !expanded;
                    setExpanded(next);
                    if (next) onRefresh?.();
                  }}
                />
              ) : (
                <div
                  tabIndex={0}
                  aria-label={rowAriaLabel}
                  className={cn(
                    "flex cursor-default items-center outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    THREAD_DETAILS_PANEL_LOCKED_ROW_CLASS,
                  )}
                />
              )
            }
          >
            <span
              className={cn(
                "shrink-0 truncate",
                isExpanded && "min-w-0 flex-1",
                THREAD_DETAILS_PANEL_LABEL_CLASS,
              )}
            >
              {gt("Context", { $context: "context window row label" })}
            </span>
            {isExpanded ? null : (
              <span className="flex min-w-10 flex-1 items-center">
                {renderProgressBar("h-1", false)}
              </span>
            )}
            {percentLabel}
            {hasExpandableDetails ? (
              <ChevronDownIcon
                aria-hidden
                className={cn(
                  THREAD_DETAILS_PANEL_CHEVRON_CLASS,
                  "transition-transform",
                  !isExpanded && "-rotate-90",
                )}
              />
            ) : null}
          </TooltipTrigger>
          <TooltipPopup side="left" sideOffset={16}>
            <div className="flex flex-col gap-0.5">
              <span className="text-foreground">{rowAriaLabel}</span>
              {view.maxTokens !== null ? (
                <span className="text-muted-foreground">
                  {gt("{used} of {max} tokens", {
                    used: view.totalTokens.toLocaleString(locale),
                    max: view.maxTokens.toLocaleString(locale),
                  })}
                </span>
              ) : null}
              {view.autoCompactThreshold !== null && view.autoCompactThreshold > 0 ? (
                <span className="text-muted-foreground">
                  {formatContextWindowCompactionMessage(view.autoCompactThreshold, m)}
                </span>
              ) : null}
              {hasExpandableDetails ? (
                <span className="text-muted-foreground">
                  {isExpanded
                    ? gt("Click to collapse breakdown")
                    : gt("Click to inspect breakdown")}
                </span>
              ) : null}
            </div>
          </TooltipPopup>
        </Tooltip>

        {isExpanded ? (
          <div
            data-thread-details-context-overflow
            className="mt-1 flex flex-col gap-2.5 px-2.5 pb-1 text-xs"
          >
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2 text-2xs text-muted-foreground">
                <span
                  className={cn(
                    "font-medium tabular-nums",
                    tone === "error"
                      ? "text-error-foreground"
                      : tone === "warning"
                        ? "text-warning-foreground"
                        : "text-foreground/80",
                  )}
                >
                  {gt("{value} tokens", { value: compactValue })}
                </span>
                {onRefresh ? (
                  <button
                    type="button"
                    aria-label={gt("Refresh context breakdown")}
                    disabled={loading}
                    onClick={onRefresh}
                    className="inline-flex size-5 items-center justify-center rounded-md text-muted-foreground hover:bg-black/[0.04] hover:text-foreground disabled:opacity-50 dark:hover:bg-white/[0.08]"
                  >
                    <RefreshCwIcon
                      className={cn("size-3", loading && "animate-spin")}
                      aria-hidden
                    />
                  </button>
                ) : null}
              </div>

              {renderProgressBar("h-1.5", true)}
            </div>

            {view.usedRows.length > 0 ? (
              <div className="flex flex-col gap-1">
                {view.usedRows.map((segment) => (
                  <div
                    key={segment.key}
                    onMouseEnter={() => setHoveredSegmentKey(segment.key)}
                    onMouseLeave={() =>
                      setHoveredSegmentKey((current) => (current === segment.key ? null : current))
                    }
                    className="grid grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-x-2 rounded-sm px-0.5 text-2xs leading-4 transition-colors hover:bg-black/[0.03] dark:hover:bg-white/[0.06]"
                  >
                    <span
                      aria-hidden
                      className={cn("size-2 shrink-0 rounded-xs", TONE_DOT_CLASS[segment.tone])}
                    />
                    <span className="truncate text-muted-foreground">
                      {categoryDisplayName(segment, m)}
                    </span>
                    <span className="text-end font-medium text-foreground/80 tabular-nums">
                      {formatContextWindowTokens(segment.tokens)}
                    </span>
                    <span className="w-10 text-end text-muted-foreground tabular-nums">
                      {segment.percent !== null ? `${segment.percent.toFixed(1)}%` : "-"}
                    </span>
                  </div>
                ))}
              </div>
            ) : null}

            {view.spaceRows.length > 0 ? (
              <div className="flex flex-col gap-1 border-t border-border/50 pt-1.5">
                {view.spaceRows.map((segment) => (
                  <div
                    key={segment.key}
                    className="grid grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-x-2 px-0.5 text-2xs leading-4 text-muted-foreground"
                  >
                    <span
                      aria-hidden
                      className={cn("size-2 shrink-0 rounded-xs", TONE_DOT_CLASS[segment.tone])}
                    />
                    <span className="truncate">{categoryDisplayName(segment, m)}</span>
                    <span className="text-end tabular-nums">
                      {formatContextWindowTokens(segment.tokens)}
                    </span>
                    <span className="w-10 text-end tabular-nums">
                      {segment.percent !== null ? `${segment.percent.toFixed(1)}%` : "-"}
                    </span>
                  </div>
                ))}
              </div>
            ) : null}

            {view.deferredRows.length > 0 ? (
              <div className="flex flex-col gap-1 border-t border-border/50 pt-1.5">
                {view.deferredRows.map((segment) => (
                  <div
                    key={segment.key}
                    className="grid grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-x-2 px-0.5 text-2xs leading-4 text-muted-foreground"
                  >
                    <span
                      aria-hidden
                      className="size-2 shrink-0 rounded-xs bg-muted-foreground/30"
                    />
                    <span className="truncate">{categoryDisplayName(segment, m)}</span>
                    <span className="text-end tabular-nums">
                      {formatContextWindowTokens(segment.tokens)}
                    </span>
                    <span className="w-10 text-end tabular-nums">-</span>
                  </div>
                ))}
              </div>
            ) : null}

            {mcpTools.length > 0 || memoryFiles.length > 0 || skills.length > 0 ? (
              <div className="flex flex-col gap-0.5 border-t border-border/50 pt-1.5">
                {mcpTools.length > 0 ? (
                  <div>
                    <button
                      type="button"
                      aria-expanded={mcpToolsOpen}
                      onClick={() => setMcpToolsOpen((open) => !open)}
                      className="flex h-6 w-full cursor-pointer items-center justify-between gap-2 rounded-md px-1 text-2xs text-muted-foreground hover:bg-black/[0.035] hover:text-foreground dark:hover:bg-white/[0.08]"
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <ChevronDownIcon
                          className={cn(
                            "size-3 shrink-0 transition-transform",
                            !mcpToolsOpen && "-rotate-90",
                          )}
                          aria-hidden
                        />
                        <WrenchIcon className="size-3 shrink-0" aria-hidden />
                        <span className="truncate">
                          <T>MCP tools</T>
                        </span>
                      </span>
                      <span className="shrink-0 tabular-nums">{mcpTools.length}</span>
                    </button>
                    {mcpToolsOpen ? (
                      <div className="mt-1 max-h-40 space-y-1.5 overflow-y-auto pl-4 pr-1">
                        {view.groupedMcpTools.map((group) => (
                          <div key={group.serverName} className="space-y-0.5">
                            <div className="flex items-center justify-between gap-2 text-3xs font-medium text-foreground/75">
                              <span className="truncate">{group.serverName}</span>
                              <span className="shrink-0 text-muted-foreground tabular-nums">
                                {group.totalTokens !== null
                                  ? formatContextWindowTokens(group.totalTokens)
                                  : group.tools.length}
                              </span>
                            </div>
                            {group.tools.map((tool) => (
                              <div
                                key={`${group.serverName}:${tool.name}`}
                                className="flex items-center justify-between gap-2 pl-2 text-3xs text-muted-foreground"
                              >
                                <span className="truncate font-mono">{tool.displayName}</span>
                                {tool.tokens !== undefined && tool.tokens > 0 ? (
                                  <span className="shrink-0 tabular-nums">
                                    {formatContextWindowTokens(tool.tokens)}
                                  </span>
                                ) : null}
                              </div>
                            ))}
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {memoryFiles.length > 0 ? (
                  <div>
                    <button
                      type="button"
                      aria-expanded={memoryFilesOpen}
                      onClick={() => setMemoryFilesOpen((open) => !open)}
                      className="flex h-6 w-full cursor-pointer items-center justify-between gap-2 rounded-md px-1 text-2xs text-muted-foreground hover:bg-black/[0.035] hover:text-foreground dark:hover:bg-white/[0.08]"
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <ChevronDownIcon
                          className={cn(
                            "size-3 shrink-0 transition-transform",
                            !memoryFilesOpen && "-rotate-90",
                          )}
                          aria-hidden
                        />
                        <FileTextIcon className="size-3 shrink-0" aria-hidden />
                        <span className="truncate">
                          <T>Memory files</T>
                        </span>
                      </span>
                      <span className="shrink-0 tabular-nums">{memoryFiles.length}</span>
                    </button>
                    {memoryFilesOpen ? (
                      <div className="mt-1 max-h-36 space-y-0.5 overflow-y-auto pl-4 pr-1">
                        {memoryFiles.map((file) => {
                          const displayPath = formatCompactFilePath(file.path, workspacePath);
                          return (
                            <Tooltip key={`${file.type}:${file.path}`}>
                              <TooltipTrigger
                                render={
                                  <button
                                    type="button"
                                    onClick={() => openFile(file.path)}
                                    className="flex w-full cursor-pointer items-center justify-between gap-2 rounded px-1 py-0.5 text-left text-3xs text-muted-foreground hover:bg-black/[0.04] hover:text-foreground dark:hover:bg-white/[0.08]"
                                  />
                                }
                              >
                                <span className="min-w-0 truncate font-mono">{displayPath}</span>
                                <span className="shrink-0 tabular-nums">
                                  {file.tokens !== undefined && file.tokens > 0
                                    ? formatContextWindowTokens(file.tokens)
                                    : file.type}
                                </span>
                              </TooltipTrigger>
                              <TooltipPopup side="left" sideOffset={8}>
                                <span className="font-mono">{file.path}</span>
                              </TooltipPopup>
                            </Tooltip>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {skills.length > 0 ? (
                  <div>
                    <button
                      type="button"
                      aria-expanded={skillsOpen}
                      onClick={() => setSkillsOpen((open) => !open)}
                      className="flex h-6 w-full cursor-pointer items-center justify-between gap-2 rounded-md px-1 text-2xs text-muted-foreground hover:bg-black/[0.035] hover:text-foreground dark:hover:bg-white/[0.08]"
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <ChevronDownIcon
                          className={cn(
                            "size-3 shrink-0 transition-transform",
                            !skillsOpen && "-rotate-90",
                          )}
                          aria-hidden
                        />
                        <BookOpenIcon className="size-3 shrink-0" aria-hidden />
                        <span className="truncate">
                          <T>Skills</T>
                        </span>
                      </span>
                      <span className="shrink-0 tabular-nums">{skills.length}</span>
                    </button>
                    {skillsOpen ? (
                      <div className="mt-1 max-h-36 space-y-0.5 overflow-y-auto pl-4 pr-1">
                        {skills.map((skill) => {
                          const key = `${skill.source}:${skill.pluginName ?? ""}:${skill.name}`;
                          const rightLabel =
                            skill.tokens !== undefined && skill.tokens > 0
                              ? formatContextWindowTokens(skill.tokens)
                              : (skill.pluginName ?? skill.source);
                          return skill.path ? (
                            <Tooltip key={key}>
                              <TooltipTrigger
                                render={
                                  <button
                                    type="button"
                                    onClick={() => openFile(skill.path!)}
                                    className="flex w-full cursor-pointer items-center justify-between gap-2 rounded px-1 py-0.5 text-left text-3xs text-muted-foreground hover:bg-black/[0.04] hover:text-foreground dark:hover:bg-white/[0.08]"
                                  />
                                }
                              >
                                <span className="min-w-0 truncate">{skill.name}</span>
                                <span className="shrink-0 tabular-nums">{rightLabel}</span>
                              </TooltipTrigger>
                              <TooltipPopup side="left" sideOffset={8}>
                                <span className="font-mono">{skill.path}</span>
                              </TooltipPopup>
                            </Tooltip>
                          ) : (
                            <div
                              key={key}
                              className="flex items-center justify-between gap-2 px-1 py-0.5 text-3xs text-muted-foreground"
                            >
                              <span className="min-w-0 truncate">{skill.name}</span>
                              <span className="shrink-0 tabular-nums">{rightLabel}</span>
                            </div>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}

            {showCompactionFooter ? (
              <div className="flex items-center justify-between gap-2 border-t border-border/50 pt-2">
                {view.tokensUntilAutoCompact !== null ? (
                  <span
                    className={cn(
                      "min-w-0 truncate text-2xs tabular-nums",
                      tone === "error"
                        ? "font-medium text-error-foreground"
                        : tone === "warning"
                          ? "font-medium text-warning-foreground"
                          : "text-muted-foreground",
                    )}
                  >
                    {gt("{tokens} until auto-compact", {
                      tokens: formatContextWindowTokens(view.tokensUntilAutoCompact),
                    })}
                  </span>
                ) : (
                  <span />
                )}
                {showCompactAction && compaction ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={compaction.disabled || compaction.running}
                    onClick={compaction.onCompact}
                  >
                    {compaction.running ? (
                      <>
                        <Spinner size="xs" aria-hidden />
                        <T>Compacting…</T>
                      </>
                    ) : (
                      <T>Compact session</T>
                    )}
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}
