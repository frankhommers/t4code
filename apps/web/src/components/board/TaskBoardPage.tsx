import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import { restrictToHorizontalAxis, restrictToParentElement } from "@dnd-kit/modifiers";
import {
  horizontalListSortingStrategy,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS as DndCss } from "@dnd-kit/utilities";
import { useAtomValue } from "@effect/atom-react";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedProjectKey,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  formatActiveWaitBadge,
  summarizeThreadActiveWaits,
} from "@t3tools/client-runtime/t4/active-waits";
import {
  AuthOrchestrationOperateScope,
  ProviderDriverKind,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import {
  AlertCircleIcon,
  ArchiveXIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  CircleDotIcon,
  Columns4Icon,
  GitBranchIcon,
  GripVerticalIcon,
  Loader2Icon,
  PinIcon,
  PinOffIcon,
  PlusIcon,
  RotateCcwIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import {
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type MouseEvent,
  type ReactNode,
} from "react";

import { isElectron } from "~/env";
import { useHandleNewThread } from "../../hooks/useHandleNewThread";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useThreadActions } from "../../hooks/useThreadActions";
import { cn } from "../../lib/utils";
import {
  useDelegatedUnderParent,
  useProjects,
  useQuietThreadShell,
  useQuietThreadShells,
} from "../../state/entities";
import { shouldShowInstanceBadge } from "../../providerInstances";
import { threadActiveWaitsAtom } from "../../state/activeWaits";
import { useEnvironments } from "../../state/environments";
import { environmentSession, sessionHasScope } from "../../state/session";
import { environmentSupportsSafeKillAtom } from "../../state/threadLifecycle";
import { SafeKillDialog, type SafeKillDialogTarget } from "../t4/lifecycle/SafeKillDialog";
import { registerCommands } from "../../shortcuts/dispatcher";
import { buildThreadRouteParams } from "../../threadRoutes";
import { ProviderInstanceIcon, providerTextColor } from "../chat/ProviderInstanceIcon";
import { getTriggerDisplayModelName } from "../chat/providerIconUtils";
import { ProjectFavicon } from "../ProjectFavicon";
import { sidebarProviderEntriesAtom } from "../Sidebar";
import type { SidebarProviderEntry } from "../sidebar/SidebarThreadRow";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/menu";
import { ScrollArea } from "../ui/scroll-area";
import { SidebarInset } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  classifyTaskBoardColumn,
  DEFAULT_TASK_BOARD_COLUMN_ORDER,
  isTaskBoardColumnId,
  moveTaskBoardColumn,
  orderTaskBoardColumns,
  partitionTaskBoardThreads,
  resolveDockedTaskBoardColumn,
  TaskBoardColumnOrderSchema,
  type TaskBoardAttentionReason,
  type TaskBoardCardItem,
  type TaskBoardColumnId,
} from "./taskBoard.logic";
import { TaskBoardThreadPane, type TaskBoardStatusBadge } from "./TaskBoardThreadPane";

const SETTLED_PAGE_SIZE = 25;
const ALL_FILTER_VALUE = "__all__";
const TASK_BOARD_COLUMN_ORDER_STORAGE_KEY = "t4code:task-board-column-order";
const COLUMN_DRAG_MODIFIERS = [restrictToHorizontalAxis, restrictToParentElement];

interface TaskBoardColumnDef {
  readonly id: TaskBoardColumnId;
  readonly title: string;
  readonly icon: ReactNode;
  readonly accentClass: string;
  readonly dockedTabActiveClass: string;
  readonly dockedCardClass: string;
  readonly dockedSelectedCardClass: string;
  readonly items: ReadonlyArray<TaskBoardCardItem>;
  readonly totalCount: number;
  readonly droppable: boolean;
}

function formatRelativeTime(iso: string): string {
  const diffMs = Math.max(0, Date.now() - Date.parse(iso));
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return `${days}d`;
}

function attentionReasonLabel(
  reason: TaskBoardAttentionReason,
  gt: ReturnType<typeof useGT>,
): string | null {
  switch (reason) {
    case "approval":
      return gt`Approval needed`;
    case "input":
      return gt`Waiting for input`;
    case "plan":
      return gt`Plan ready`;
    case "subagent":
      return gt`Subagent waiting`;
    case "guest":
      return gt`Guest message`;
    case "failed":
      return gt`Failed`;
    case null:
      return null;
  }
}

function isEscapeCapturedTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return (
    target.closest(
      'input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"], [data-slot="popover-popup"]',
    ) !== null
  );
}

function focusTaskBoardThreadPane(root: HTMLElement | null) {
  if (!root) return;
  const target =
    root.querySelector<HTMLElement>("[data-task-board-pane-title]") ??
    root.querySelector<HTMLElement>('[data-testid="task-board-thread-pane"]');
  target?.focus();
}

function SortableTaskBoardColumn({
  column,
  isDropTarget,
  onDragOver,
  onDragLeave,
  onDrop,
  dragHandleLabel,
  children,
}: {
  readonly column: TaskBoardColumnDef;
  readonly isDropTarget: boolean;
  readonly onDragOver: (event: DragEvent<HTMLElement>) => void;
  readonly onDragLeave: () => void;
  readonly onDrop: (event: DragEvent<HTMLElement>) => void;
  readonly dragHandleLabel: string;
  readonly children: ReactNode;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: column.id });

  return (
    <section
      ref={setNodeRef}
      style={{
        transform: DndCss.Transform.toString(transform),
        transition,
      }}
      tabIndex={-1}
      aria-label={column.title}
      data-task-board-column={column.id}
      data-dragging-column={isDragging ? "true" : undefined}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      className={cn(
        "flex min-h-0 flex-col rounded-xl border p-2.5 transition-colors focus:outline-hidden",
        column.accentClass,
        isDropTarget && "ring-2 ring-primary/60",
        isDragging && "z-20 shadow-lg ring-1 ring-foreground/15",
      )}
    >
      <div
        ref={setActivatorNodeRef}
        data-task-board-column-drag-handle={column.id}
        {...attributes}
        {...listeners}
        aria-label={dragHandleLabel}
        className="group/col-header mb-2 flex shrink-0 cursor-grab items-center justify-between gap-2 rounded-md px-1 py-0.5 select-none active:cursor-grabbing focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <GripVerticalIcon
            aria-hidden
            className="size-3 shrink-0 text-muted-foreground/45 transition-colors group-hover/col-header:text-muted-foreground/90"
          />
          {column.icon}
          <h2 className="truncate text-xs font-semibold tracking-wide text-foreground/90 uppercase">
            {column.title}
          </h2>
        </div>
        <Badge size="sm" variant="secondary">
          {column.totalCount}
        </Badge>
      </div>
      {children}
    </section>
  );
}

function TaskBoardActiveWaitBadge({ scopedKey }: { readonly scopedKey: string }) {
  const messages = useMessages();
  const activeWaits = useAtomValue(threadActiveWaitsAtom(scopedKey));
  const summary = summarizeThreadActiveWaits(activeWaits);
  if (!summary) return null;
  return (
    <Badge size="sm" variant={summary.needsAttention ? "warning" : "info"}>
      {formatActiveWaitBadge(summary, messages)}
    </Badge>
  );
}

function TaskBoardSafeKillActionButton({
  environmentId,
  onClick,
}: {
  readonly environmentId: EnvironmentId;
  readonly onClick: () => void;
}) {
  const gt = useGT();
  const supportsSafeKill = useAtomValue(environmentSupportsSafeKillAtom(environmentId));
  const sessionState = useAtomValue(environmentSession.sessionStateAtom(environmentId));
  if (!supportsSafeKill || !sessionHasScope(sessionState, AuthOrchestrationOperateScope)) {
    return null;
  }
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Stop & clean thread`}
            onClick={onClick}
          />
        }
      >
        <ArchiveXIcon className="size-3" />
      </TooltipTrigger>
      <TooltipPopup>{gt`Stop & clean thread`}</TooltipPopup>
    </Tooltip>
  );
}

const EMPTY_PROVIDER_ENTRIES: ReadonlyMap<string, SidebarProviderEntry> = new Map();

function TaskBoardCardModelBadge({
  thread,
  providerEntryByInstanceId,
}: {
  readonly thread: TaskBoardCardItem["thread"];
  readonly providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>;
}) {
  const modelSlug = thread.modelSelection?.model;
  if (!modelSlug) return null;
  const instanceId =
    thread.runtime?.providerInstanceId ??
    thread.modelSelection?.instanceId ??
    thread.providerInstanceId;
  const providerEntry = providerEntryByInstanceId.get(instanceId) ?? null;
  const driverKind = providerEntry?.driverKind ?? ProviderDriverKind.make(instanceId);
  const showInstanceBadge =
    providerEntry !== null &&
    shouldShowInstanceBadge(providerEntry, providerEntryByInstanceId.values());
  const selectedModel = providerEntry?.models.find((model) => model.slug === modelSlug);
  const modelLabel = selectedModel
    ? getTriggerDisplayModelName(selectedModel, providerEntry?.driverKind)
    : modelSlug;
  const iconTone = providerTextColor(driverKind);
  return (
    <span
      data-task-board-card-model=""
      className="inline-flex max-w-36 min-w-0 items-center gap-1 text-3xs text-muted-foreground/85"
    >
      <span
        className={cn("inline-flex shrink-0 items-center", iconTone.className)}
        style={iconTone.style}
      >
        <ProviderInstanceIcon
          driverKind={driverKind}
          displayName={providerEntry?.displayName ?? driverKind}
          accentColor={providerEntry?.accentColor}
          acpRegistryAgentId={providerEntry?.acpRegistryAgentId}
          acpRegistryIconUrl={providerEntry?.acpRegistryIconUrl}
          showBadge={showInstanceBadge}
          size="compact"
          className="size-3.5"
          iconClassName="size-3"
        />
      </span>
      <span className="truncate">{modelLabel}</span>
    </span>
  );
}

export function TaskBoardPage() {
  const gt = useGT();
  const navigate = useNavigate();
  const threads = useQuietThreadShells();
  const projects = useProjects();
  const delegatedUnderParent = useDelegatedUnderParent();
  const { environments: environmentPresentations } = useEnvironments();
  const providerEntriesByEnvironment = useAtomValue(sidebarProviderEntriesAtom);
  const { pinThread, unpinThread, settleThread, unsettleThread } = useThreadActions();
  const { handleNewThread, defaultProjectRef } = useHandleNewThread();

  const [searchQuery, setSearchQuery] = useState("");
  const [selectedEnvironmentId, setSelectedEnvironmentId] = useState<EnvironmentId | null>(null);
  const [selectedProjectScopedKey, setSelectedProjectScopedKey] = useState<string | null>(null);
  const [showSettled, setShowSettled] = useState(true);
  const [savedColumnOrder, setSavedColumnOrder] = useLocalStorage(
    TASK_BOARD_COLUMN_ORDER_STORAGE_KEY,
    [...DEFAULT_TASK_BOARD_COLUMN_ORDER],
    TaskBoardColumnOrderSchema,
  );
  const [settledLimit, setSettledLimit] = useState(SETTLED_PAGE_SIZE);
  const [draggingKey, setDraggingKey] = useState<string | null>(null);
  const [dragOverColumn, setDragOverColumn] = useState<TaskBoardColumnId | null>(null);
  const [selectedThreadRef, setSelectedThreadRef] = useState<ScopedThreadRef | null>(null);
  const [safeKillTarget, setSafeKillTarget] = useState<SafeKillDialogTarget | null>(null);
  const [dockedColumnId, setDockedColumnId] = useState<TaskBoardColumnId>("working");
  const columnSensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const boardBodyRef = useRef<HTMLDivElement | null>(null);
  const pendingFocusRef = useRef<
    | { readonly kind: "pane" }
    | { readonly kind: "card"; readonly key: string; readonly columnId: TaskBoardColumnId }
    | null
  >(null);

  const selectedThreadShell = useQuietThreadShell(selectedThreadRef);
  const selectedThreadKey = selectedThreadRef ? scopedThreadKey(selectedThreadRef) : null;
  const activeDockedColumnId = resolveDockedTaskBoardColumn(dockedColumnId, showSettled);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves DOM focus into the opened thread pane or back onto the originating board card across split-view mount/unmount
  useEffect(() => {
    const pending = pendingFocusRef.current;
    const root = boardBodyRef.current;
    if (!pending || !root) return;
    if (pending.kind === "pane" && selectedThreadKey !== null) {
      focusTaskBoardThreadPane(root);
      pendingFocusRef.current = null;
      return;
    }
    if (pending.kind === "card" && selectedThreadKey === null) {
      const escapedKey =
        typeof CSS !== "undefined" && typeof CSS.escape === "function"
          ? CSS.escape(pending.key)
          : pending.key.replaceAll('"', '\\"');
      const card = root.querySelector<HTMLElement>(`[data-task-board-card="${escapedKey}"]`);
      const fallback =
        card ??
        root.querySelector<HTMLElement>(`[data-task-board-column="${pending.columnId}"]`) ??
        root.querySelector<HTMLElement>("[data-task-board-column]");
      fallback?.focus();
      pendingFocusRef.current = null;
    }
  }, [selectedThreadKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to Escape in the command dispatcher so exiting split view runs before the utility-page Escape observer
  useEffect(() => {
    if (selectedThreadKey === null) return;
    return registerCommands(
      {},
      {
        onKeyDown: (event) => {
          if (
            event.key !== "Escape" ||
            event.defaultPrevented ||
            event.repeat ||
            event.isComposing ||
            event.keyCode === 229 ||
            isEscapeCapturedTarget(event.target)
          ) {
            return false;
          }
          event.preventDefault();
          pendingFocusRef.current = {
            kind: "card",
            key: selectedThreadKey,
            columnId: activeDockedColumnId,
          };
          setSelectedThreadRef(null);
          return true;
        },
      },
    );
  }, [activeDockedColumnId, selectedThreadKey]);

  const environments = environmentPresentations.map((environment) => ({
    id: environment.environmentId,
    label: environment.label,
  }));
  const showEnvironmentFilter = environments.length > 1;

  const projectByScopedKey = new Map(
    projects.map((project) => [
      scopedProjectKey(scopeProjectRef(project.environmentId, project.id)),
      project,
    ]),
  );
  const projectNameByScopedKey = new Map(
    projects.map((project) => [
      scopedProjectKey(scopeProjectRef(project.environmentId, project.id)),
      project.title,
    ]),
  );
  const environmentLabelById = new Map(
    environments.map((environment) => [environment.id, environment.label]),
  );

  const activeProjects = projects.filter(
    (project) =>
      project.archivedAt === null &&
      (selectedEnvironmentId === null || project.environmentId === selectedEnvironmentId),
  );

  const columns = partitionTaskBoardThreads({
    threads,
    delegatedUnderParent,
    projectNameByScopedKey,
    environmentLabelById,
    environmentIds: selectedEnvironmentId ? new Set([selectedEnvironmentId]) : null,
    projectScopedKeys: selectedProjectScopedKey ? new Set([selectedProjectScopedKey]) : null,
    searchQuery,
  });

  const navigateToThreadRoute = (threadRef: ScopedThreadRef) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
  };

  const closeSplitView = () => {
    if (selectedThreadKey !== null) {
      pendingFocusRef.current = {
        kind: "card",
        key: selectedThreadKey,
        columnId: activeDockedColumnId,
      };
    }
    setSelectedThreadRef(null);
  };

  const handleSelectCard = (item: TaskBoardCardItem, event?: MouseEvent<HTMLElement>) => {
    const threadRef = scopeThreadRef(item.thread.environmentId, item.thread.id);
    if (event && (event.metaKey || event.ctrlKey)) {
      navigateToThreadRoute(threadRef);
      return;
    }
    if (selectedThreadKey === item.key) {
      pendingFocusRef.current = null;
      setSelectedThreadRef(null);
      return;
    }
    if (event) {
      pendingFocusRef.current = null;
    }
    setDockedColumnId(item.column);
    setSelectedThreadRef(threadRef);
  };

  const handleCreateNewThread = () => {
    if (selectedProjectScopedKey) {
      const targetProject = projectByScopedKey.get(selectedProjectScopedKey);
      if (targetProject) {
        void handleNewThread(scopeProjectRef(targetProject.environmentId, targetProject.id));
        return;
      }
    }
    if (defaultProjectRef) {
      void handleNewThread(defaultProjectRef);
      return;
    }
    void navigate({ to: "/new" });
  };

  const handleCardDragStart = (event: DragEvent<HTMLDivElement>, item: TaskBoardCardItem) => {
    setDraggingKey(item.key);
    event.dataTransfer.setData("text/plain", item.key);
    event.dataTransfer.effectAllowed = "move";
  };

  const handleCardDragEnd = () => {
    setDraggingKey(null);
    setDragOverColumn(null);
  };

  const handleColumnDragOver = (event: DragEvent<HTMLElement>, columnId: TaskBoardColumnId) => {
    if (columnId !== "active" && columnId !== "settled") return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    if (dragOverColumn !== columnId) setDragOverColumn(columnId);
  };

  const handleColumnDrop = (event: DragEvent<HTMLElement>, columnId: TaskBoardColumnId) => {
    event.preventDefault();
    setDragOverColumn(null);
    const droppedKey = event.dataTransfer.getData("text/plain") || draggingKey;
    setDraggingKey(null);
    if (!droppedKey) return;
    const allCards = [
      ...columns.working,
      ...columns.attention,
      ...columns.active,
      ...columns.settled,
    ];
    const card = allCards.find((candidate) => candidate.key === droppedKey);
    if (!card) return;
    const threadRef = scopeThreadRef(card.thread.environmentId, card.thread.id);
    if (columnId === "settled" && card.column !== "settled") {
      void settleThread(threadRef);
    } else if (columnId === "active" && card.column === "settled") {
      void unsettleThread(threadRef);
    }
  };

  const handleColumnReorderEnd = ({ active, over }: DragEndEvent) => {
    if (!over) return;
    if (!isTaskBoardColumnId(active.id) || !isTaskBoardColumnId(over.id)) return;
    const nextOrder = moveTaskBoardColumn(savedColumnOrder, active.id, over.id);
    if (nextOrder !== undefined) {
      setSavedColumnOrder(nextOrder);
    }
  };

  const baseColumnDefs: ReadonlyArray<TaskBoardColumnDef> = [
    {
      id: "working",
      title: gt`Working`,
      icon: <Loader2Icon className="size-3.5 text-info" />,
      accentClass: "border-info/25 bg-info/5",
      dockedTabActiveClass: "border-info/45 bg-info/12 text-foreground shadow-2xs",
      dockedCardClass: "border-info/25 bg-info/6 hover:border-info/45 hover:bg-info/10",
      dockedSelectedCardClass: "border-info/60 bg-info/12 ring-1 ring-inset ring-info/35",
      items: columns.working,
      totalCount: columns.working.length,
      droppable: false,
    },
    {
      id: "attention",
      title: gt`Needs attention`,
      icon: <AlertCircleIcon className="size-3.5 text-warning" />,
      accentClass: "border-warning/25 bg-warning/5",
      dockedTabActiveClass: "border-warning/45 bg-warning/12 text-foreground shadow-2xs",
      dockedCardClass: "border-warning/30 bg-warning/6 hover:border-warning/50 hover:bg-warning/10",
      dockedSelectedCardClass: "border-warning/65 bg-warning/12 ring-1 ring-inset ring-warning/35",
      items: columns.attention,
      totalCount: columns.attention.length,
      droppable: false,
    },
    {
      id: "active",
      title: gt`Active`,
      icon: <CircleDotIcon className="size-3.5 text-foreground/70" />,
      accentClass: "border-border/60 bg-muted/20",
      dockedTabActiveClass: "border-foreground/25 bg-accent/70 text-foreground shadow-2xs",
      dockedCardClass:
        "border-border/80 bg-accent/45 hover:border-foreground/25 hover:bg-accent/70",
      dockedSelectedCardClass:
        "border-foreground/35 bg-accent/85 ring-1 ring-inset ring-foreground/15",
      items: columns.active,
      totalCount: columns.active.length,
      droppable: true,
    },
    ...(showSettled
      ? [
          {
            id: "settled" as const,
            title: gt`Settled`,
            icon: <CheckCircle2Icon className="size-3.5 text-success" />,
            accentClass: "border-success/20 bg-success/5",
            dockedTabActiveClass: "border-success/40 bg-success/12 text-foreground shadow-2xs",
            dockedCardClass:
              "border-success/25 bg-success/6 hover:border-success/45 hover:bg-success/10",
            dockedSelectedCardClass:
              "border-success/55 bg-success/12 ring-1 ring-inset ring-success/35",
            items: columns.settled.slice(0, settledLimit),
            totalCount: columns.settled.length,
            droppable: true,
          },
        ]
      : []),
  ];
  const columnDefs = orderTaskBoardColumns(baseColumnDefs, savedColumnOrder);

  const dockedColumn =
    columnDefs.find((column) => column.id === activeDockedColumnId) ?? columnDefs[0]!;

  const selectedStatusBadge: TaskBoardStatusBadge | null = (() => {
    if (!selectedThreadShell) return null;
    const status = classifyTaskBoardColumn(selectedThreadShell);
    if (status.attentionReason !== null) {
      const label = attentionReasonLabel(status.attentionReason, gt);
      if (label) {
        return {
          icon: <AlertCircleIcon className="size-3" />,
          label,
          variant: status.attentionReason === "failed" ? "error" : "warning",
        };
      }
    }
    const matchingColumn = columnDefs.find((column) => column.id === status.column);
    if (!matchingColumn) return null;
    return {
      icon: matchingColumn.icon,
      label: matchingColumn.title,
      variant: "secondary",
    };
  })();

  const selectedProject =
    selectedThreadShell !== null
      ? (projectByScopedKey.get(
          `${selectedThreadShell.environmentId}:${selectedThreadShell.projectId}`,
        ) ?? null)
      : null;

  const hasFilters =
    searchQuery.trim().length > 0 ||
    selectedEnvironmentId !== null ||
    selectedProjectScopedKey !== null;

  const renderColumnSection = (column: TaskBoardColumnDef, docked: boolean) => {
    const isDropTarget = column.droppable && dragOverColumn === column.id;
    const columnBody = (
      <ScrollArea radius="none" hideScrollbars className="min-h-0 flex-1">
        <div className="flex flex-col gap-2 py-0.5">
          {column.items.length === 0 ? (
            <div
              className={cn(
                "rounded-lg border border-dashed px-3 py-6 text-center text-xs text-muted-foreground",
                docked ? column.accentClass : "border-border/60",
              )}
            >
              <T>No tasks here</T>
            </div>
          ) : (
            column.items.map((item) => {
              const project = projectByScopedKey.get(
                `${item.thread.environmentId}:${item.thread.projectId}`,
              );
              const attentionText = attentionReasonLabel(item.attentionReason, gt);
              const threadRef = scopeThreadRef(item.thread.environmentId, item.thread.id);
              const isPinned = item.thread.pinnedAt !== null;
              const isSettled = item.column === "settled";
              const isSelected = selectedThreadKey === item.key;
              return (
                <div
                  key={item.key}
                  draggable
                  onDragStart={(event) => handleCardDragStart(event, item)}
                  onDragEnd={handleCardDragEnd}
                  onClick={(event) => handleSelectCard(item, event)}
                  role="button"
                  tabIndex={0}
                  aria-pressed={selectedThreadRef !== null ? isSelected : undefined}
                  data-task-board-card={item.key}
                  data-selected={isSelected ? "true" : undefined}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      if (isSelected) {
                        closeSplitView();
                      } else {
                        pendingFocusRef.current = { kind: "pane" };
                        handleSelectCard(item);
                      }
                    }
                  }}
                  className={cn(
                    "group flex cursor-pointer flex-col gap-2 rounded-lg border p-3 text-left shadow-2xs transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    docked
                      ? isSelected
                        ? column.dockedSelectedCardClass
                        : column.dockedCardClass
                      : cn(
                          "bg-card",
                          isSelected
                            ? "border-primary/60 bg-accent/50 ring-1 ring-inset ring-primary/35"
                            : "border-border/70 hover:border-foreground/25 hover:bg-accent/30",
                        ),
                    draggingKey === item.key && "opacity-50",
                  )}
                >
                  <div className="flex items-center justify-between gap-1.5 text-2xs text-muted-foreground">
                    <div className="flex min-w-0 items-center gap-1.5">
                      {project ? (
                        <ProjectFavicon project={project} className="size-3.5 shrink-0" />
                      ) : null}
                      <span className="truncate font-medium">
                        {item.projectName || gt`No project`}
                      </span>
                      {showEnvironmentFilter && item.environmentLabel ? (
                        <Badge size="sm" variant="outline">
                          {item.environmentLabel}
                        </Badge>
                      ) : null}
                    </div>

                    <div
                      className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100"
                      onClick={(event) => event.stopPropagation()}
                    >
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <Button
                              type="button"
                              size="icon-xs"
                              variant="ghost"
                              aria-label={isPinned ? gt`Unpin thread` : gt`Pin thread`}
                              onClick={() =>
                                void (isPinned ? unpinThread(threadRef) : pinThread(threadRef))
                              }
                            />
                          }
                        >
                          {isPinned ? (
                            <PinOffIcon className="size-3" />
                          ) : (
                            <PinIcon className="size-3" />
                          )}
                        </TooltipTrigger>
                        <TooltipPopup>{isPinned ? gt`Unpin thread` : gt`Pin thread`}</TooltipPopup>
                      </Tooltip>

                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <Button
                              type="button"
                              size="icon-xs"
                              variant="ghost"
                              aria-label={isSettled ? gt`Reopen thread` : gt`Settle thread`}
                              onClick={() =>
                                void (isSettled
                                  ? unsettleThread(threadRef)
                                  : settleThread(threadRef))
                              }
                            />
                          }
                        >
                          {isSettled ? (
                            <RotateCcwIcon className="size-3" />
                          ) : (
                            <CheckCircle2Icon className="size-3" />
                          )}
                        </TooltipTrigger>
                        <TooltipPopup>
                          {isSettled ? gt`Reopen thread` : gt`Settle thread`}
                        </TooltipPopup>
                      </Tooltip>

                      <TaskBoardSafeKillActionButton
                        environmentId={threadRef.environmentId}
                        onClick={() =>
                          setSafeKillTarget({ ref: threadRef, title: item.thread.title })
                        }
                      />
                    </div>
                  </div>

                  <div className="flex items-start gap-1.5">
                    {isPinned ? (
                      <PinIcon className="mt-0.5 size-3 shrink-0 text-muted-foreground" />
                    ) : null}
                    <p className="line-clamp-2 text-sm font-medium leading-snug text-foreground">
                      {item.thread.title || gt`Untitled thread`}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5 text-2xs text-muted-foreground">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      {attentionText ? (
                        <Badge
                          size="sm"
                          variant={item.attentionReason === "failed" ? "error" : "warning"}
                        >
                          {attentionText}
                        </Badge>
                      ) : null}
                      <TaskBoardActiveWaitBadge scopedKey={scopedThreadKey(threadRef)} />
                      {item.thread.branch ? (
                        <span className="inline-flex max-w-32 items-center gap-1 truncate rounded bg-muted/60 px-1.5 py-0.5 font-mono text-3xs">
                          <GitBranchIcon className="size-2.5 shrink-0" />
                          <span className="truncate">{item.thread.branch}</span>
                        </span>
                      ) : null}
                      <TaskBoardCardModelBadge
                        thread={item.thread}
                        providerEntryByInstanceId={
                          providerEntriesByEnvironment.get(item.thread.environmentId) ??
                          EMPTY_PROVIDER_ENTRIES
                        }
                      />
                    </div>
                    <span
                      className={cn(
                        "shrink-0 tabular-nums",
                        item.column === "attention" && "font-medium text-warning",
                      )}
                    >
                      {item.column === "attention"
                        ? gt`Waiting ${{ age: formatRelativeTime(item.thread.updatedAt) }}`
                        : formatRelativeTime(item.thread.updatedAt)}
                    </span>
                  </div>
                </div>
              );
            })
          )}

          {column.id === "settled" && columns.settled.length > settledLimit ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="w-full"
              onClick={() => setSettledLimit((limit) => limit + SETTLED_PAGE_SIZE)}
            >
              {gt`Show more (${{ count: columns.settled.length - settledLimit }})`}
            </Button>
          ) : null}
        </div>
      </ScrollArea>
    );

    if (!docked) {
      return (
        <SortableTaskBoardColumn
          key={column.id}
          column={column}
          isDropTarget={isDropTarget}
          dragHandleLabel={gt`Reorder ${{ column: column.title }} column`}
          onDragOver={(event) => handleColumnDragOver(event, column.id)}
          onDragLeave={() => {
            if (dragOverColumn === column.id) setDragOverColumn(null);
          }}
          onDrop={(event) => handleColumnDrop(event, column.id)}
        >
          {columnBody}
        </SortableTaskBoardColumn>
      );
    }

    return (
      <section
        key={column.id}
        tabIndex={-1}
        aria-label={column.title}
        data-task-board-column={column.id}
        onDragOver={(event) => handleColumnDragOver(event, column.id)}
        onDragLeave={() => {
          if (dragOverColumn === column.id) setDragOverColumn(null);
        }}
        onDrop={(event) => handleColumnDrop(event, column.id)}
        className={cn(
          "flex min-h-0 flex-1 flex-col rounded-lg transition-colors focus:outline-hidden",
          isDropTarget && "ring-2 ring-primary/60",
        )}
      >
        {columnBody}
      </section>
    );
  };

  const currentFilterMenuLabel =
    selectedProjectScopedKey !== null
      ? (projectNameByScopedKey.get(selectedProjectScopedKey) ?? gt`All projects`)
      : selectedEnvironmentId !== null
        ? (environmentLabelById.get(selectedEnvironmentId) ?? gt`All environments`)
        : gt`All projects`;

  return (
    <SidebarInset className="flex h-dvh min-w-0 flex-1 flex-col overflow-hidden">
      <WorkspacePageHeader electron={isElectron} className="relative bg-background">
        <WorkspaceBreadcrumb ariaLabel={gt`Task board breadcrumb`}>
          <WorkspaceBreadcrumbItem current>
            <h1 className="truncate">
              <T>Task board</T>
            </h1>
          </WorkspaceBreadcrumbItem>
        </WorkspaceBreadcrumb>

        {selectedThreadRef !== null ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="[-webkit-app-region:no-drag]"
            onClick={closeSplitView}
          >
            <Columns4Icon className="size-3.5" />
            <span>
              <T>All columns</T>
            </span>
          </Button>
        ) : columns.working.length > 0 || columns.attention.length > 0 ? (
          <span className="hidden shrink-0 items-center gap-1.5 text-xs text-muted-foreground sm:inline-flex">
            {columns.working.length > 0 ? (
              <span>{gt`${{ count: columns.working.length }} working`}</span>
            ) : null}
            {columns.working.length > 0 && columns.attention.length > 0 ? (
              <span aria-hidden>·</span>
            ) : null}
            {columns.attention.length > 0 ? (
              <span className="text-warning">
                {gt`${{ count: columns.attention.length }} waiting`}
              </span>
            ) : null}
          </span>
        ) : null}

        <div className="min-w-0 flex-1" />

        <div className="flex shrink-0 items-center gap-1.5 [-webkit-app-region:no-drag]">
          <InputGroup className="w-36 sm:w-48">
            <InputGroupAddon align="inline-start">
              <SearchIcon className="size-3.5 text-muted-foreground" />
            </InputGroupAddon>
            <InputGroupInput
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (
                  event.key === "Escape" &&
                  !event.nativeEvent.isComposing &&
                  event.keyCode !== 229 &&
                  searchQuery.length > 0
                ) {
                  event.preventDefault();
                  setSearchQuery("");
                }
              }}
              placeholder={gt`Filter tasks...`}
              aria-label={gt`Filter tasks`}
              size="sm"
            />
            {searchQuery.length > 0 ? (
              <InputGroupAddon align="inline-end">
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`Clear filter`}
                  onClick={() => setSearchQuery("")}
                >
                  <XIcon className="size-3" />
                </Button>
              </InputGroupAddon>
            ) : null}
          </InputGroup>

          {showEnvironmentFilter || activeProjects.length > 1 ? (
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    type="button"
                    size="xs"
                    variant={
                      selectedEnvironmentId !== null || selectedProjectScopedKey !== null
                        ? "secondary"
                        : "outline"
                    }
                  >
                    <span className="max-w-28 truncate">{currentFilterMenuLabel}</span>
                    <ChevronDownIcon className="size-3 opacity-70" />
                  </Button>
                }
              />
              <MenuPopup align="end">
                {showEnvironmentFilter ? (
                  <MenuRadioGroup
                    value={selectedEnvironmentId ?? ALL_FILTER_VALUE}
                    onValueChange={(value) => {
                      setSelectedEnvironmentId(
                        value === ALL_FILTER_VALUE ? null : (value as EnvironmentId),
                      );
                      setSelectedProjectScopedKey(null);
                    }}
                  >
                    <MenuRadioItem value={ALL_FILTER_VALUE}>
                      <T>All environments</T>
                    </MenuRadioItem>
                    {environments.map((environment) => (
                      <MenuRadioItem key={environment.id} value={environment.id}>
                        {environment.label}
                      </MenuRadioItem>
                    ))}
                  </MenuRadioGroup>
                ) : null}
                {activeProjects.length > 1 ? (
                  <MenuRadioGroup
                    value={selectedProjectScopedKey ?? ALL_FILTER_VALUE}
                    onValueChange={(value) => {
                      setSelectedProjectScopedKey(value === ALL_FILTER_VALUE ? null : value);
                    }}
                  >
                    <MenuRadioItem value={ALL_FILTER_VALUE}>
                      <T>All projects</T>
                    </MenuRadioItem>
                    {activeProjects.map((project) => {
                      const key = scopedProjectKey(
                        scopeProjectRef(project.environmentId, project.id),
                      );
                      return (
                        <MenuRadioItem key={key} value={key}>
                          {project.title}
                        </MenuRadioItem>
                      );
                    })}
                  </MenuRadioGroup>
                ) : null}
              </MenuPopup>
            </Menu>
          ) : null}

          {hasFilters ? (
            <Button
              type="button"
              size="xs"
              variant="ghost-muted"
              onClick={() => {
                setSearchQuery("");
                setSelectedEnvironmentId(null);
                setSelectedProjectScopedKey(null);
              }}
            >
              <T>Reset filters</T>
            </Button>
          ) : null}

          <Button
            type="button"
            size="xs"
            variant={showSettled ? "secondary" : "ghost"}
            onClick={() => setShowSettled((prev) => !prev)}
          >
            {showSettled ? gt`Hide settled` : gt`Show settled`}
          </Button>

          <Button type="button" size="xs" onClick={handleCreateNewThread}>
            <PlusIcon className="size-3.5" />
            <span>
              <T>New thread</T>
            </span>
          </Button>
        </div>
      </WorkspacePageHeader>

      <div ref={boardBodyRef} className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {selectedThreadRef !== null ? (
          <div
            data-testid="task-board-split-view"
            className="flex min-h-0 flex-1 gap-3 overflow-hidden px-4 pt-1 pb-4"
          >
            <div
              data-testid="task-board-docked-column"
              className={cn(
                "hidden min-h-0 shrink-0 flex-col gap-2 md:flex",
                showSettled
                  ? "w-[clamp(16rem,calc((100%-2.25rem)/4),21rem)]"
                  : "w-[clamp(16rem,calc((100%-1.5rem)/3),21rem)]",
              )}
            >
              <div
                role="tablist"
                aria-label={gt`Task board columns`}
                className={cn(
                  "grid shrink-0 gap-1",
                  columnDefs.length === 4 ? "grid-cols-4" : "grid-cols-3",
                )}
              >
                {columnDefs.map((column) => {
                  const isActive = column.id === dockedColumn.id;
                  const isDropTarget = column.droppable && dragOverColumn === column.id;
                  return (
                    <Tooltip key={column.id}>
                      <TooltipTrigger
                        render={
                          <button
                            type="button"
                            role="tab"
                            aria-selected={isActive}
                            aria-label={`${column.title} (${column.totalCount})`}
                            data-task-board-column-tab={column.id}
                            onClick={() => setDockedColumnId(column.id)}
                            onDragOver={(event) => handleColumnDragOver(event, column.id)}
                            onDragLeave={() => {
                              if (dragOverColumn === column.id) setDragOverColumn(null);
                            }}
                            onDrop={(event) => handleColumnDrop(event, column.id)}
                            className={cn(
                              "flex min-w-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg border px-2 py-1.5 text-xs font-medium transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                              isActive
                                ? column.dockedTabActiveClass
                                : "border-border/50 bg-background text-muted-foreground hover:border-border hover:bg-accent/40 hover:text-foreground",
                              isDropTarget && "ring-2 ring-inset ring-primary/60",
                            )}
                          />
                        }
                      >
                        {column.icon}
                        <span className="tabular-nums">{column.totalCount}</span>
                      </TooltipTrigger>
                      <TooltipPopup side="bottom">{column.title}</TooltipPopup>
                    </Tooltip>
                  );
                })}
              </div>
              {renderColumnSection(dockedColumn, true)}
            </div>

            <TaskBoardThreadPane
              key={selectedThreadKey ?? undefined}
              threadRef={selectedThreadRef}
              project={selectedProject}
              environmentLabel={environmentLabelById.get(selectedThreadRef.environmentId) ?? null}
              showEnvironmentBadge={showEnvironmentFilter}
              statusBadge={selectedStatusBadge}
              onClose={closeSplitView}
              onOpenFullView={() => navigateToThreadRoute(selectedThreadRef)}
            />
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 overflow-x-auto px-4 pt-1 pb-4">
            <DndContext
              sensors={columnSensors}
              collisionDetection={closestCenter}
              modifiers={COLUMN_DRAG_MODIFIERS}
              onDragEnd={handleColumnReorderEnd}
            >
              <SortableContext
                items={columnDefs.map((column) => column.id)}
                strategy={horizontalListSortingStrategy}
              >
                <div
                  className={cn(
                    "grid min-h-0 min-w-full flex-1 gap-3",
                    showSettled
                      ? "grid-cols-[repeat(4,minmax(17rem,1fr))]"
                      : "grid-cols-[repeat(3,minmax(18rem,1fr))]",
                  )}
                >
                  {columnDefs.map((column) => renderColumnSection(column, false))}
                </div>
              </SortableContext>
            </DndContext>
          </div>
        )}
      </div>

      <SafeKillDialog
        target={safeKillTarget}
        onOpenChange={(open) => {
          if (!open) setSafeKillTarget(null);
        }}
        onKilled={(killedRef) => {
          if (
            selectedThreadRef &&
            scopedThreadKey(selectedThreadRef) === scopedThreadKey(killedRef)
          ) {
            setSelectedThreadRef(null);
          }
        }}
      />
    </SidebarInset>
  );
}
