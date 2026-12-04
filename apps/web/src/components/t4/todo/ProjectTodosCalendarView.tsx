import {
  scopeProjectRef,
  scopeThreadRef,
  scopedProjectKey,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import {
  buildCalendarMonthGrid,
  localCalendarDayKey,
  localDayWindowForCalendarDay,
  localMonthRangeForCalendar,
  projectTodoDisplayDateKey,
  shiftLocalCalendarMonth,
  todayLocalCalendarDay,
  type LocalCalendarDay,
} from "@t3tools/client-runtime/t4/project-todos";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import {
  ArchiveIcon,
  BookmarkIcon,
  CalendarIcon,
  CheckCircle2Icon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CircleIcon,
  ExternalLinkIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  SendIcon,
} from "lucide-react";
import { useState, type FormEvent } from "react";

import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { ScrollArea } from "~/components/ui/scroll-area";
import {
  Sheet,
  SheetDescription,
  SheetHeader,
  SheetPopup,
  SheetTitle,
} from "~/components/ui/sheet";
import { toastManager } from "~/components/ui/toast";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { cn } from "~/lib/utils";
import { useProjects, useQuietThreadShells, useServerConfigs } from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import {
  loadProjectTodoDispatchPrompt,
  projectTodoEnvironment,
  useMultiEnvironmentProjectTodoDailyReview,
  type ScopedProjectTodoSummary,
} from "~/state/projectTodos";
import { formatEnvironmentQueryError } from "~/state/query";
import { useEnvironmentsWithScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { newProjectTodoId, ProjectTodoFormDialog } from "./ProjectTodoFormDialog";

interface ProjectTodosCalendarViewProps {
  readonly environmentId: EnvironmentId | null;
  readonly environmentIds?: ReadonlyArray<EnvironmentId>;
  readonly projectId: ProjectId | null;
  readonly defaultProjectId?: ProjectId | null;
  readonly defaultEnvironmentId?: EnvironmentId | null;
  readonly onRequestNewTodo?: (projectId?: ProjectId, environmentId?: EnvironmentId) => void;
}

const WEEKDAY_KEYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
const MAX_CELL_ITEMS = 3;

function formatMonthLabel(year: number, month: number): string {
  return new Intl.DateTimeFormat(undefined, { year: "numeric", month: "long" }).format(
    new Date(year, month - 1, 1),
  );
}

function formatFullDayLabel(day: LocalCalendarDay): string {
  return new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    weekday: "short",
  }).format(new Date(day.year, day.month - 1, day.day));
}

function buildWeekdayHeaders(): ReadonlyArray<{ readonly key: string; readonly label: string }> {
  const formatter = new Intl.DateTimeFormat(undefined, { weekday: "short" });
  // 2026-01-05 is a Monday.
  return WEEKDAY_KEYS.map((key, offset) => ({
    key,
    label: formatter.format(new Date(2026, 0, 5 + offset)),
  }));
}

interface CalendarDayBucket {
  readonly unfinished: ScopedProjectTodoSummary[];
  readonly completed: ScopedProjectTodoSummary[];
}

export function ProjectTodosCalendarView(props: ProjectTodosCalendarViewProps) {
  const gt = useGT();
  const navigate = useNavigate();
  const handleNewThread = useNewThreadHandler();
  const projects = useProjects();
  const threads = useQuietThreadShells();
  const serverConfigs = useServerConfigs();
  const { environments } = useEnvironments();

  const [today] = useState(() => todayLocalCalendarDay());
  const [visibleMonth, setVisibleMonth] = useState<{
    readonly year: number;
    readonly month: number;
  }>(() => ({ year: today.year, month: today.month }));
  const [activeDay, setActiveDay] = useState<LocalCalendarDay | null>(null);
  const [editingEntry, setEditingEntry] = useState<ScopedProjectTodoSummary | null>(null);
  const [quickTitle, setQuickTitle] = useState("");
  const [quickProjectScopedKey, setQuickProjectScopedKey] = useState<string | null>(null);
  const [isCreating, setIsCreating] = useState(false);

  const requestedEnvironmentIds =
    props.environmentIds !== undefined
      ? props.environmentIds
      : props.environmentId !== null
        ? [props.environmentId]
        : [];
  const targetEnvironmentIds = requestedEnvironmentIds.filter(
    (environmentId) =>
      serverConfigs.get(environmentId)?.environment.capabilities.projectTodos === true,
  );
  const targetEnvironmentIdSet = new Set(targetEnvironmentIds);
  const isMultiEnvironment = targetEnvironmentIds.length > 1;

  const operableEnvironmentIds = useEnvironmentsWithScope(
    targetEnvironmentIds.map((environmentId) => ({ environmentId })),
    AuthOrchestrationOperateScope,
  );
  const environmentLabelById = new Map(
    environments.map((environment) => [environment.environmentId, environment.label] as const),
  );

  const todayKey = localCalendarDayKey(today);
  const dayBounds = localDayWindowForCalendarDay(activeDay ?? today);
  const monthBounds = localMonthRangeForCalendar(visibleMonth.year, visibleMonth.month);
  const calendarCells = buildCalendarMonthGrid(visibleMonth.year, visibleMonth.month);
  const weekdayHeaders = buildWeekdayHeaders();

  const reviewTargets = targetEnvironmentIds.map((environmentId) => ({
    environmentId,
    input: {
      ...(props.projectId !== null ? { projectId: props.projectId } : {}),
      dayStartIso: dayBounds.dayStartIso,
      dayEndIso: dayBounds.dayEndIso,
      rangeStartIso: monthBounds.rangeStartIso,
      rangeEndIso: monthBounds.rangeEndIso,
      rangeStartDate: monthBounds.rangeStartDate,
      rangeEndDate: monthBounds.rangeEndDate,
    },
  }));
  const reviewQuery = useMultiEnvironmentProjectTodoDailyReview(reviewTargets);

  const createCommand = useAtomCommand(projectTodoEnvironment.create, { reportFailure: false });
  const updateCommand = useAtomCommand(projectTodoEnvironment.update, { reportFailure: false });

  const envProjects = projects.filter(
    (project) =>
      targetEnvironmentIdSet.has(project.environmentId) &&
      project.archivedAt === null &&
      !isScratchProject(project, serverConfigs.get(project.environmentId)?.scratchWorkspaceRoot),
  );
  const projectByScopedKey = new Map(
    envProjects.map(
      (project) =>
        [scopedProjectKey(scopeProjectRef(project.environmentId, project.id)), project] as const,
    ),
  );
  const threadByScopedKey = new Map(
    threads
      .filter((thread) => targetEnvironmentIdSet.has(thread.environmentId))
      .map(
        (thread) =>
          [scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)), thread] as const,
      ),
  );

  const byDayKey = new Map<string, CalendarDayBucket>();
  let monthUnfinishedCount = 0;
  let monthCompletedCount = 0;

  for (const entry of reviewQuery.calendarItems) {
    const isCompleted = entry.item.completedAt !== null;
    const targetKey = projectTodoDisplayDateKey(entry.item);
    let bucket = byDayKey.get(targetKey);
    if (bucket === undefined) {
      bucket = { unfinished: [], completed: [] };
      byDayKey.set(targetKey, bucket);
    }
    if (isCompleted) {
      bucket.completed.push(entry);
      monthCompletedCount += 1;
    } else {
      bucket.unfinished.push(entry);
      monthUnfinishedCount += 1;
    }
  }

  for (const bucket of byDayKey.values()) {
    bucket.unfinished.sort((left, right) => {
      if (left.item.priority !== right.item.priority) return left.item.priority === "high" ? -1 : 1;
      if (left.item.pinned !== right.item.pinned) return left.item.pinned ? -1 : 1;
      return right.item.createdAt.localeCompare(left.item.createdAt);
    });
    bucket.completed.sort((left, right) =>
      (right.item.completedAt ?? right.item.updatedAt).localeCompare(
        left.item.completedAt ?? left.item.updatedAt,
      ),
    );
  }

  if (targetEnvironmentIds.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-xs text-muted-foreground">
        <T>Select a T4 Code environment to view the project todo calendar.</T>
      </div>
    );
  }

  const operableProjects = envProjects.filter((project) =>
    operableEnvironmentIds.has(project.environmentId),
  );
  const selectedDayBucket =
    activeDay !== null ? byDayKey.get(localCalendarDayKey(activeDay)) : undefined;
  const activeDayFirstEntry =
    selectedDayBucket?.unfinished[0] ?? selectedDayBucket?.completed[0] ?? null;

  const preferredQuickProject =
    (props.projectId !== null
      ? operableProjects.find(
          (project) =>
            project.id === props.projectId &&
            (props.environmentId === null || project.environmentId === props.environmentId),
        )
      : undefined) ??
    (quickProjectScopedKey !== null
      ? operableProjects.find(
          (project) =>
            scopedProjectKey(scopeProjectRef(project.environmentId, project.id)) ===
            quickProjectScopedKey,
        )
      : undefined) ??
    (props.defaultProjectId != null
      ? operableProjects.find(
          (project) =>
            project.id === props.defaultProjectId &&
            (props.defaultEnvironmentId == null ||
              project.environmentId === props.defaultEnvironmentId),
        )
      : undefined) ??
    (activeDayFirstEntry !== null
      ? operableProjects.find(
          (project) =>
            project.environmentId === activeDayFirstEntry.environmentId &&
            project.id === activeDayFirstEntry.item.projectId,
        )
      : undefined) ??
    operableProjects[0] ??
    null;

  const canOperateAny = operableEnvironmentIds.size > 0;

  const handleToggleCompleted = async (entry: ScopedProjectTodoSummary) => {
    if (!operableEnvironmentIds.has(entry.environmentId)) return;
    const result = await updateCommand({
      environmentId: entry.environmentId,
      input: {
        id: entry.item.id,
        projectId: entry.item.projectId,
        expectedRevision: entry.item.revision,
        completed: entry.item.completedAt === null,
      },
    });
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Update failed`,
        description: formatEnvironmentQueryError(result.cause),
      });
    }
    reviewQuery.refresh();
  };

  const handleArchive = async (entry: ScopedProjectTodoSummary) => {
    if (!operableEnvironmentIds.has(entry.environmentId)) return;
    const result = await updateCommand({
      environmentId: entry.environmentId,
      input: {
        id: entry.item.id,
        projectId: entry.item.projectId,
        expectedRevision: entry.item.revision,
        archived: true,
      },
    });
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Update failed`,
        description: formatEnvironmentQueryError(result.cause),
      });
    }
    reviewQuery.refresh();
  };

  const handleDispatch = async (entry: ScopedProjectTodoSummary) => {
    const prompt = await loadProjectTodoDispatchPrompt(entry.environmentId, entry.item);
    await handleNewThread(scopeProjectRef(entry.environmentId, entry.item.projectId), {
      prompt,
    });
  };

  const handleOpenThread = (environmentId: EnvironmentId, threadId: ThreadId) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
    });
  };

  const handleQuickAddInSheet = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = quickTitle.trim();
    if (trimmed.length === 0 || preferredQuickProject === null || isCreating) {
      return;
    }
    setIsCreating(true);
    const activeDayDueDate = activeDay !== null ? localCalendarDayKey(activeDay) : undefined;
    const result = await createCommand({
      environmentId: preferredQuickProject.environmentId,
      input: {
        id: newProjectTodoId(),
        projectId: preferredQuickProject.id,
        title: trimmed,
        kind: "todo",
        ...(activeDayDueDate !== undefined ? { dueDate: activeDayDueDate } : {}),
      },
    });
    setIsCreating(false);
    if (result._tag === "Success") {
      setQuickTitle("");
      toastManager.add({ type: "success", title: gt`Todo added` });
      reviewQuery.refresh();
      return;
    }
    toastManager.add({
      type: "error",
      title: gt`Could not save item`,
      description: formatEnvironmentQueryError(result.cause),
    });
  };

  const activeDayKey = activeDay !== null ? localCalendarDayKey(activeDay) : null;
  const activeDayBucket =
    activeDayKey !== null
      ? (byDayKey.get(activeDayKey) ?? { unfinished: [], completed: [] })
      : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-5 pb-4">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 pb-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold tracking-tight text-foreground">
            {formatMonthLabel(visibleMonth.year, visibleMonth.month)}
          </h2>

          <div className="flex items-center gap-0.5">
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Previous month`}
              onClick={() =>
                setVisibleMonth((prev) => shiftLocalCalendarMonth(prev.year, prev.month, -1))
              }
            >
              <ChevronLeftIcon className="size-3.5" />
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => setVisibleMonth({ year: today.year, month: today.month })}
            >
              <T>Today</T>
            </Button>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Next month`}
              onClick={() =>
                setVisibleMonth((prev) => shiftLocalCalendarMonth(prev.year, prev.month, 1))
              }
            >
              <ChevronRightIcon className="size-3.5" />
            </Button>
          </div>

          <span className="hidden text-xs text-muted-foreground sm:inline">
            {gt`${{ open: monthUnfinishedCount }} unfinished · ${{ done: monthCompletedCount }} completed`}
          </span>

          {reviewQuery.calendarTruncated ? (
            <Badge size="sm" variant="secondary">
              <T>Showing latest 200 items</T>
            </Badge>
          ) : null}
        </div>

        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Refresh project todos`}
          onClick={() => reviewQuery.refresh()}
        >
          <RefreshCwIcon className="size-3.5" />
        </Button>
      </div>

      {reviewQuery.error ? (
        <div className="mb-3 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {reviewQuery.error}
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1 flex-col overflow-auto rounded-xl border border-border/60 bg-background">
        <div className="grid min-w-180 shrink-0 grid-cols-7 border-b border-border/50 bg-muted/15">
          {weekdayHeaders.map((weekday) => (
            <div
              key={weekday.key}
              className="border-r border-border/40 px-2.5 py-1.5 text-xs font-medium text-muted-foreground last:border-r-0"
            >
              {weekday.label}
            </div>
          ))}
        </div>

        <div
          data-testid="project-todos-calendar-grid"
          className="grid min-h-0 min-w-180 flex-1 grid-cols-7 grid-rows-6"
        >
          {calendarCells.map((cell) => {
            const isTodayCell = cell.key === todayKey;
            const bucket = byDayKey.get(cell.key);
            const unfinished = bucket?.unfinished ?? [];
            const completed = bucket?.completed ?? [];
            const combined = [...unfinished, ...completed];
            const visibleItems = combined.slice(0, MAX_CELL_ITEMS);
            const overflowCount = Math.max(0, combined.length - visibleItems.length);

            return (
              <div
                key={cell.key}
                data-calendar-day={cell.key}
                onClick={() => setActiveDay(cell)}
                className={cn(
                  "group/day relative flex min-h-28 cursor-pointer flex-col gap-1 border-r border-b border-border/50 p-1.5 transition-colors hover:bg-accent/25",
                  !cell.inMonth && "bg-muted/20 text-muted-foreground/60",
                  isTodayCell && "bg-primary/5",
                )}
              >
                <div className="flex items-center justify-between gap-1">
                  <button
                    type="button"
                    aria-label={cell.key}
                    onClick={(event) => {
                      event.stopPropagation();
                      setActiveDay(cell);
                    }}
                    className={cn(
                      "inline-flex size-6 items-center justify-center rounded-full text-xs font-medium transition-colors",
                      isTodayCell
                        ? "bg-primary font-semibold text-primary-foreground"
                        : cell.inMonth
                          ? "text-foreground hover:bg-accent"
                          : "text-muted-foreground/60 hover:bg-accent",
                    )}
                  >
                    {cell.day}
                  </button>

                  <div className="flex items-center gap-1">
                    {unfinished.length > 0 ? (
                      <span
                        aria-label={gt`${{ count: unfinished.length }} unfinished`}
                        className="inline-flex items-center gap-0.5 rounded-full bg-warning/15 px-1.5 py-0.5 text-3xs font-medium text-warning"
                      >
                        <CircleIcon className="size-2.5" />
                        <span>{unfinished.length}</span>
                      </span>
                    ) : null}
                    {completed.length > 0 ? (
                      <span
                        aria-label={gt`${{ count: completed.length }} completed`}
                        className="inline-flex items-center gap-0.5 rounded-full bg-success/15 px-1.5 py-0.5 text-3xs font-medium text-success"
                      >
                        <CheckCircle2Icon className="size-2.5" />
                        <span>{completed.length}</span>
                      </span>
                    ) : null}
                    {canOperateAny && props.onRequestNewTodo !== undefined ? (
                      <button
                        type="button"
                        aria-label={gt`Add todo on ${{ date: cell.key }}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          props.onRequestNewTodo?.(
                            props.projectId ?? undefined,
                            props.defaultEnvironmentId ?? undefined,
                          );
                        }}
                        className="inline-flex size-5 items-center justify-center rounded text-muted-foreground opacity-0 transition-opacity hover:bg-accent hover:text-foreground group-hover/day:opacity-100 focus-visible:opacity-100"
                      >
                        <PlusIcon className="size-3" />
                      </button>
                    ) : null}
                  </div>
                </div>

                <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-hidden">
                  {visibleItems.map((entry) => {
                    const { item, environmentId } = entry;
                    const isCompleted = item.completedAt !== null;
                    const canOperateEntry = operableEnvironmentIds.has(environmentId);
                    const projectTitle =
                      props.projectId === null
                        ? projectByScopedKey.get(
                            scopedProjectKey(scopeProjectRef(environmentId, item.projectId)),
                          )?.title
                        : undefined;
                    return (
                      <div
                        key={`${environmentId}:${item.id}`}
                        onClick={(event) => event.stopPropagation()}
                        className={cn(
                          "flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-left text-2xs transition-colors",
                          isCompleted
                            ? "border-success/25 bg-success/10 text-muted-foreground"
                            : item.priority === "high"
                              ? "border-warning/40 bg-warning/10 text-foreground"
                              : "border-border/70 bg-card/95 text-foreground hover:border-border",
                        )}
                      >
                        {canOperateEntry ? (
                          <button
                            type="button"
                            aria-label={isCompleted ? gt`Mark as open` : gt`Mark as completed`}
                            onClick={() => void handleToggleCompleted(entry)}
                            className="shrink-0 text-muted-foreground transition-colors hover:text-foreground"
                          >
                            {isCompleted ? (
                              <CheckCircle2Icon className="size-3 text-success" />
                            ) : (
                              <CircleIcon className="size-3 text-warning" />
                            )}
                          </button>
                        ) : (
                          <span className="shrink-0">
                            {isCompleted ? (
                              <CheckCircle2Icon className="size-3 text-success" />
                            ) : (
                              <CircleIcon className="size-3 text-warning" />
                            )}
                          </span>
                        )}

                        <button
                          type="button"
                          onClick={() => setEditingEntry(entry)}
                          className="flex min-w-0 flex-1 items-center gap-1 text-left"
                        >
                          {item.kind === "note" ? (
                            <BookmarkIcon className="size-2.5 shrink-0 text-muted-foreground" />
                          ) : null}
                          <span
                            className={cn(
                              "min-w-0 flex-1 truncate leading-snug",
                              isCompleted && "line-through",
                            )}
                          >
                            {item.title}
                          </span>
                          {projectTitle ? (
                            <span className="hidden max-w-14 shrink-0 truncate rounded bg-muted px-1 text-3xs text-muted-foreground xl:inline">
                              {projectTitle}
                            </span>
                          ) : null}
                        </button>
                      </div>
                    );
                  })}

                  {overflowCount > 0 ? (
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        setActiveDay(cell);
                      }}
                      className="px-1 text-left text-3xs font-medium text-muted-foreground hover:text-foreground"
                    >
                      {gt`+${{ count: overflowCount }} more`}
                    </button>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <Sheet
        open={activeDay !== null}
        onOpenChange={(open) => {
          if (!open) setActiveDay(null);
        }}
      >
        <SheetPopup side="right" layer="dialog" className="w-full max-w-md">
          <SheetHeader>
            <SheetTitle>
              <span className="inline-flex items-center gap-2">
                <CalendarIcon className="size-4 text-muted-foreground" />
                <span>{activeDay !== null ? formatFullDayLabel(activeDay) : ""}</span>
              </span>
            </SheetTitle>
            <SheetDescription>
              <T>
                Review unfinished and completed items for this day. Draft in thread prefills the
                composer without sending.
              </T>
            </SheetDescription>
          </SheetHeader>

          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden px-4 pb-4">
            {preferredQuickProject !== null ? (
              <form
                onSubmit={(event) => void handleQuickAddInSheet(event)}
                className="flex flex-col gap-2 rounded-lg border border-border/60 bg-muted/15 p-2.5"
              >
                {props.projectId === null && operableProjects.length > 1 ? (
                  <select
                    aria-label={gt`Project`}
                    value={scopedProjectKey(
                      scopeProjectRef(
                        preferredQuickProject.environmentId,
                        preferredQuickProject.id,
                      ),
                    )}
                    onChange={(event) => setQuickProjectScopedKey(event.currentTarget.value)}
                    className="h-7 w-full rounded-md border border-input bg-background px-2 text-xs text-foreground outline-none focus:ring-2 focus:ring-inset focus:ring-ring"
                  >
                    {operableProjects.map((project) => {
                      const key = scopedProjectKey(
                        scopeProjectRef(project.environmentId, project.id),
                      );
                      const envLabel = isMultiEnvironment
                        ? environmentLabelById.get(project.environmentId)
                        : undefined;
                      return (
                        <option key={key} value={key}>
                          {envLabel ? `${project.title} (${envLabel})` : project.title}
                        </option>
                      );
                    })}
                  </select>
                ) : null}
                <div className="flex items-center gap-1.5">
                  <Input
                    value={quickTitle}
                    onChange={(event) => setQuickTitle(event.currentTarget.value)}
                    placeholder={gt`Capture idea or todo, press Enter...`}
                    size="sm"
                    className="min-w-0 flex-1"
                    disabled={isCreating}
                  />
                  <Button
                    type="submit"
                    size="xs"
                    disabled={isCreating || quickTitle.trim().length === 0}
                  >
                    <PlusIcon className="size-3.5" />
                    <span>
                      <T>Add</T>
                    </span>
                  </Button>
                </div>
              </form>
            ) : null}

            <ScrollArea className="min-h-0 flex-1">
              <div className="flex flex-col gap-4 pr-1">
                <section className="flex flex-col gap-2">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-foreground/90">
                      <CircleIcon className="size-3.5 text-warning" />
                      <span>
                        <T>Unfinished</T>
                      </span>
                    </div>
                    <Badge size="sm" variant="warning">
                      {activeDayBucket?.unfinished.length ?? 0}
                    </Badge>
                  </div>

                  {(activeDayBucket?.unfinished.length ?? 0) === 0 ? (
                    <p className="rounded-lg border border-dashed border-border/60 px-3 py-4 text-center text-xs text-muted-foreground">
                      <T>No unfinished items recorded on this day.</T>
                    </p>
                  ) : (
                    activeDayBucket!.unfinished.map((entry) => {
                      const { item, environmentId } = entry;
                      const canOperateEntry = operableEnvironmentIds.has(environmentId);
                      const projectTitle = projectByScopedKey.get(
                        scopedProjectKey(scopeProjectRef(environmentId, item.projectId)),
                      )?.title;
                      const envLabel = isMultiEnvironment
                        ? environmentLabelById.get(environmentId)
                        : undefined;
                      const linkedThread =
                        item.linkedThreadId !== null
                          ? (threadByScopedKey.get(
                              scopedThreadKey(scopeThreadRef(environmentId, item.linkedThreadId)),
                            ) ?? null)
                          : null;
                      const linkedSettled =
                        linkedThread !== null &&
                        linkedThread.settledOverride === "settled" &&
                        !isThreadWorking(linkedThread);
                      return (
                        <div
                          key={`open:${scopedProjectKey(scopeProjectRef(environmentId, item.projectId))}:${item.id}`}
                          className="flex flex-col gap-1.5 rounded-lg border border-border/70 bg-card/95 p-2.5"
                        >
                          <div className="flex items-start gap-2">
                            {canOperateEntry ? (
                              <button
                                type="button"
                                aria-label={gt`Mark as completed`}
                                onClick={() => void handleToggleCompleted(entry)}
                                className="mt-0.5 shrink-0 text-warning transition-colors hover:text-success"
                              >
                                <CircleIcon className="size-4" />
                              </button>
                            ) : (
                              <CircleIcon className="mt-0.5 size-4 shrink-0 text-warning" />
                            )}
                            <div className="min-w-0 flex-1">
                              <button
                                type="button"
                                onClick={() => setEditingEntry(entry)}
                                className="text-left text-xs font-medium text-foreground hover:underline"
                              >
                                {item.title}
                              </button>
                              {item.bodyPreview.length > 0 ? (
                                <p className="mt-0.5 line-clamp-2 select-text text-2xs text-muted-foreground">
                                  {item.bodyPreview}
                                </p>
                              ) : null}
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center justify-between gap-1.5 pl-6">
                            <div className="flex flex-wrap items-center gap-1.5">
                              {projectTitle ? (
                                <Badge size="sm" variant="secondary">
                                  {projectTitle}
                                </Badge>
                              ) : null}
                              {envLabel ? (
                                <Badge size="sm" variant="outline">
                                  {envLabel}
                                </Badge>
                              ) : null}
                              {item.linkedThreadId !== null ? (
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="ghost"
                                  onClick={() =>
                                    handleOpenThread(environmentId, item.linkedThreadId!)
                                  }
                                >
                                  <ExternalLinkIcon className="size-3" />
                                  <span className="max-w-28 truncate">
                                    {linkedThread ? linkedThread.title : gt`Linked thread`}
                                  </span>
                                </Button>
                              ) : null}
                            </div>

                            <div className="flex items-center gap-1">
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                onClick={() => void handleDispatch(entry)}
                              >
                                <SendIcon className="size-3" />
                                <span>
                                  <T>Draft in thread</T>
                                </span>
                              </Button>
                              {canOperateEntry && linkedSettled ? (
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="secondary"
                                  onClick={() => void handleToggleCompleted(entry)}
                                >
                                  <T>Mark done?</T>
                                </Button>
                              ) : null}
                              {canOperateEntry ? (
                                <Button
                                  type="button"
                                  size="icon-xs"
                                  variant="ghost"
                                  aria-label={gt`Edit item`}
                                  onClick={() => setEditingEntry(entry)}
                                >
                                  <PencilIcon className="size-3" />
                                </Button>
                              ) : null}
                              {canOperateEntry ? (
                                <Button
                                  type="button"
                                  size="icon-xs"
                                  variant="ghost"
                                  aria-label={gt`Archive item`}
                                  onClick={() => void handleArchive(entry)}
                                >
                                  <ArchiveIcon className="size-3" />
                                </Button>
                              ) : null}
                            </div>
                          </div>
                        </div>
                      );
                    })
                  )}
                </section>

                <section className="flex flex-col gap-2">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-foreground/90">
                      <CheckCircle2Icon className="size-3.5 text-success" />
                      <span>
                        <T>Completed</T>
                      </span>
                    </div>
                    <Badge size="sm" variant="success">
                      {activeDayBucket?.completed.length ?? 0}
                    </Badge>
                  </div>

                  {(activeDayBucket?.completed.length ?? 0) === 0 ? (
                    <p className="rounded-lg border border-dashed border-border/60 px-3 py-4 text-center text-xs text-muted-foreground">
                      <T>Nothing completed on this date.</T>
                    </p>
                  ) : (
                    activeDayBucket!.completed.map((entry) => {
                      const { item, environmentId } = entry;
                      const canOperateEntry = operableEnvironmentIds.has(environmentId);
                      const projectTitle = projectByScopedKey.get(
                        scopedProjectKey(scopeProjectRef(environmentId, item.projectId)),
                      )?.title;
                      const envLabel = isMultiEnvironment
                        ? environmentLabelById.get(environmentId)
                        : undefined;
                      return (
                        <div
                          key={`done:${scopedProjectKey(scopeProjectRef(environmentId, item.projectId))}:${item.id}`}
                          className="flex items-center justify-between gap-2 rounded-lg border border-success/25 bg-success/5 p-2.5"
                        >
                          <div className="flex min-w-0 flex-1 items-start gap-2">
                            {canOperateEntry ? (
                              <button
                                type="button"
                                aria-label={gt`Mark as open`}
                                onClick={() => void handleToggleCompleted(entry)}
                                className="mt-0.5 shrink-0 text-success transition-colors hover:text-muted-foreground"
                              >
                                <CheckCircle2Icon className="size-4" />
                              </button>
                            ) : (
                              <CheckCircle2Icon className="mt-0.5 size-4 shrink-0 text-success" />
                            )}
                            <div className="min-w-0 flex-1">
                              <button
                                type="button"
                                onClick={() => setEditingEntry(entry)}
                                className="text-left text-xs text-muted-foreground line-through hover:text-foreground"
                              >
                                {item.title}
                              </button>
                              {projectTitle || envLabel ? (
                                <div className="mt-1 flex flex-wrap items-center gap-1">
                                  {projectTitle ? (
                                    <Badge size="sm" variant="secondary">
                                      {projectTitle}
                                    </Badge>
                                  ) : null}
                                  {envLabel ? (
                                    <Badge size="sm" variant="outline">
                                      {envLabel}
                                    </Badge>
                                  ) : null}
                                </div>
                              ) : null}
                            </div>
                          </div>

                          {canOperateEntry ? (
                            <div className="flex shrink-0 items-center gap-0.5">
                              <Button
                                type="button"
                                size="icon-xs"
                                variant="ghost"
                                aria-label={gt`Edit item`}
                                onClick={() => setEditingEntry(entry)}
                              >
                                <PencilIcon className="size-3" />
                              </Button>
                              <Button
                                type="button"
                                size="icon-xs"
                                variant="ghost"
                                aria-label={gt`Archive item`}
                                onClick={() => void handleArchive(entry)}
                              >
                                <ArchiveIcon className="size-3" />
                              </Button>
                            </div>
                          ) : null}
                        </div>
                      );
                    })
                  )}
                </section>
              </div>
            </ScrollArea>
          </div>
        </SheetPopup>
      </Sheet>

      {editingEntry !== null ? (
        <ProjectTodoFormDialog
          open
          onOpenChange={(open) => {
            if (!open) setEditingEntry(null);
          }}
          environmentId={editingEntry.environmentId}
          projectId={editingEntry.item.projectId}
          {...(projectByScopedKey.get(
            scopedProjectKey(
              scopeProjectRef(editingEntry.environmentId, editingEntry.item.projectId),
            ),
          ) !== undefined
            ? {
                projectName: projectByScopedKey.get(
                  scopedProjectKey(
                    scopeProjectRef(editingEntry.environmentId, editingEntry.item.projectId),
                  ),
                )!.title,
              }
            : {})}
          editSummary={editingEntry.item}
          onSaved={() => reviewQuery.refresh()}
          onDeleted={() => reviewQuery.refresh()}
        />
      ) : null}
    </div>
  );
}
