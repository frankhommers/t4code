import { useAtomValue } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { ArrowUpIcon, CheckIcon, ChevronRightIcon } from "lucide-react";
import { msg, T, useGT, useMessages, plural, part, Var } from "gt-react";
import { Fragment, type ReactElement, type RefObject, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import { environmentThreadShells } from "~/state/threads";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { MiddleTruncate } from "../ui/middle-truncate";
import { ScrollArea } from "../ui/scroll-area";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type {
  RestartingMachine,
  UpdateEverythingProviderItem,
  UpdateEverythingRow,
} from "./updateEverything.logic";

const isRunning = (status: string) =>
  status === "preparing" || status === "starting" || status === "running";

const runningThreadCountAtom = Atom.family((environmentIds: string) =>
  Atom.make((get) =>
    environmentIds
      .split("\n")
      .filter((id) => id !== "")
      .reduce(
        (count, id) =>
          count +
          get(environmentThreadShells.environmentThreadsAtom(EnvironmentId.make(id))).filter(
            (thread) => isRunning(thread.status),
          ).length,
        0,
      ),
  ).pipe(Atom.withLabel(`update-everything-running-threads:${environmentIds}`)),
);

interface UpdateEverythingDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly version: string | null;
  /** `version` is where servers move to; this app has no update in this run. */
  readonly serversOnly?: boolean;
  readonly providerCount: number;
  readonly rows: ReadonlyArray<UpdateEverythingRow>;
  readonly restarts: ReadonlyArray<RestartingMachine>;
  readonly onConfirm: () => void;
  /** Overrides the "Update N machines?" title, for an update-track switch. */
  readonly title?: string;
  readonly confirmLabel?: string;
  readonly notes?: ReadonlyArray<string>;
  /** Shown in place of running-thread counts; disables the confirm button. */
  readonly disabledReason?: string | null;
  /** The confirmed work is starting; it cannot be cancelled from here. */
  readonly busy?: boolean;
  /** Machines are still looking for provider updates, so more rows can appear. */
  readonly checking?: boolean;
}

type UpdateEverythingDialogContentProps = Omit<
  UpdateEverythingDialogProps,
  "open" | "onOpenChange"
> & {
  readonly cancelRef: RefObject<HTMLButtonElement | null>;
};

export function UpdateEverythingDialog({
  open,
  onOpenChange,
  ...content
}: UpdateEverythingDialogProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      {/* Refocusing the trigger after a pointer close shows its focus ring and opens its tooltip. */}
      <AlertDialogPopup
        className="sm:max-w-2xl"
        initialFocus={cancelRef}
        finalFocus={(closeType) => closeType === "keyboard"}
      >
        <UpdateEverythingDialogContent {...content} cancelRef={cancelRef} />
      </AlertDialogPopup>
    </AlertDialog>
  );
}

const APP_LABELS = {
  "this-app": msg("This app"),
  server: msg("Server"),
  "desktop-app": msg("Desktop app"),
} as const;

const PROVIDER_STACK_THRESHOLD = 3;

function formatVersionBadge(version: string): string {
  return version.startsWith("v") ? version : `v${version}`;
}

function formatProviderVersionTitle(item: UpdateEverythingProviderItem): string | undefined {
  if (!item.latestVersion) return undefined;
  return item.currentVersion && item.currentVersion !== item.latestVersion
    ? `${item.label}: ${formatVersionBadge(item.currentVersion)} → ${formatVersionBadge(item.latestVersion)}`
    : `${item.label}: ${formatVersionBadge(item.latestVersion)}`;
}

function formatAppVersionTitle(
  label: string,
  currentVersion: string | null | undefined,
  targetVersion: string | null | undefined,
): string {
  if (currentVersion && targetVersion && currentVersion !== targetVersion) {
    return `${label} · ${formatVersionBadge(currentVersion)} → ${formatVersionBadge(targetVersion)}`;
  }
  if (targetVersion) {
    return `${label} · ${formatVersionBadge(targetVersion)}`;
  }
  return label;
}

function EmptyCellDash() {
  return (
    <span className="inline-block h-px w-2.5 rounded-full bg-muted-foreground/35" aria-hidden />
  );
}

function OptionalPillTooltip({
  label,
  children,
}: {
  readonly label: string | undefined;
  readonly children: ReactElement;
}) {
  if (!label) return children;
  return (
    <Tooltip>
      <TooltipTrigger render={children} />
      <TooltipPopup side="top">{label}</TooltipPopup>
    </Tooltip>
  );
}

function UpdateEverythingDialogContent({
  version,
  serversOnly = false,
  providerCount,
  rows,
  restarts,
  onConfirm,
  cancelRef,
  title,
  confirmLabel,
  notes = [],
  disabledReason = null,
  busy = false,
  checking = false,
}: UpdateEverythingDialogContentProps) {
  const gt = useGT();
  const m = useMessages();
  const stopped = useAtomValue(
    runningThreadCountAtom(
      restarts
        .filter((machine) => !machine.continuesThreads)
        .map((machine) => machine.environmentId)
        .join("\n"),
    ),
  );
  const continuing = useAtomValue(
    runningThreadCountAtom(
      restarts
        .filter((machine) => machine.continuesThreads)
        .map((machine) => machine.environmentId)
        .join("\n"),
    ),
  );
  const running = stopped + continuing;
  const restarting = new Set(restarts.map((machine) => machine.environmentId));
  const updating = rows.filter((row) => row.app !== null || row.providers.length > 0);
  const skipped = rows.filter((row) => row.skipped !== null);
  const hasNothingToUpdate = title === undefined && updating.length === 0;
  const hasBody = notes.length > 0 || updating.length > 0 || skipped.length > 0;
  const hasStatusColumn = updating.some(
    (row) =>
      row.app === "this-app" || (row.environmentId !== null && restarting.has(row.environmentId)),
  );

  return (
    <>
      <AlertDialogHeader className="shrink-0">
        <AlertDialogTitle>
          {title ??
            (updating.length === 0
              ? checking
                ? gt`Checking for updates…`
                : skipped.length > 0
                  ? gt`Nothing to update`
                  : gt`Up to date`
              : gt`${plural(
                  { count: updating.length },
                  {
                    one: part`Update ${{ count: updating.length }} machine?`,
                    other: part`Update ${{ count: updating.length }} machines?`,
                  },
                )}`)}
        </AlertDialogTitle>
        {!hasNothingToUpdate ? (
          <AlertDialogDescription>
            {version === null ? null : serversOnly ? (
              // Servers move to this app's version, which is not always the newest release.
              <T>
                Servers to{" "}
                <span className="font-mono text-xs">
                  <Var>{version}</Var>
                </span>
              </T>
            ) : (
              <>
                T4 Code <span className="font-mono text-xs">{version}</span>
              </>
            )}
            {version !== null && providerCount > 0 ? " · " : null}
            {providerCount > 0
              ? gt`${plural(
                  { count: providerCount },
                  {
                    one: part`${{ count: providerCount }} provider update`,
                    other: part`${{ count: providerCount }} provider updates`,
                  },
                )}`
              : null}
            {checking
              ? `${version !== null || providerCount > 0 ? " · " : ""}${gt`Checking for more…`}`
              : null}
          </AlertDialogDescription>
        ) : null}
      </AlertDialogHeader>
      {hasBody ? (
        <ScrollArea scrollFade>
          <div className="flex flex-col gap-3 px-6 pb-4">
            {notes.map((note) => (
              <p key={note} className="text-muted-foreground text-sm">
                {note}
              </p>
            ))}
            {updating.length > 0 ? (
              <div
                role="table"
                className={cn(
                  "grid gap-x-4 text-sm",
                  hasStatusColumn
                    ? "grid-cols-[minmax(5.5rem,max-content)_max-content_minmax(min-content,1fr)_max-content]"
                    : "grid-cols-[minmax(5.5rem,max-content)_max-content_minmax(min-content,1fr)]",
                )}
              >
                <div
                  role="row"
                  className="col-span-full grid grid-cols-subgrid items-center border-b pb-2 text-muted-foreground text-xs"
                >
                  <span role="columnheader">
                    <T>Machine</T>
                  </span>
                  <span role="columnheader">T4 Code</span>
                  <span role="columnheader">
                    <T>Providers</T>
                  </span>
                  {hasStatusColumn ? (
                    <span role="columnheader" className="text-right">
                      <T>Status</T>
                    </span>
                  ) : null}
                </div>
                {updating.map((row) => {
                  const isRestarting =
                    row.environmentId !== null && restarting.has(row.environmentId);
                  const providerItems: ReadonlyArray<UpdateEverythingProviderItem> =
                    row.providerItems ?? row.providers.map((label) => ({ label }));
                  return (
                    <div
                      key={row.environmentId ?? "this-app"}
                      role="row"
                      className="col-span-full grid min-h-11 grid-cols-subgrid items-center border-b border-border/50 py-2 last:border-b-0"
                    >
                      <span
                        role="cell"
                        className="inline-flex max-w-36 min-w-0 items-center gap-2 font-medium"
                      >
                        <EnvironmentMachineIcon
                          kind={row.machineKind ?? "desktop"}
                          className="size-3.5 shrink-0 text-muted-foreground"
                          aria-hidden
                        />
                        <span className="sr-only">{row.label}</span>
                        <MiddleTruncate value={row.label} aria-hidden />
                      </span>
                      <span role="cell" className="inline-flex items-center whitespace-nowrap">
                        {row.app !== null ? (
                          <OptionalPillTooltip
                            label={formatAppVersionTitle(
                              m(APP_LABELS[row.app]),
                              row.currentVersion,
                              row.targetVersion,
                            )}
                          >
                            <span className="inline-flex h-6.5 items-center gap-1 rounded-full border border-primary/25 bg-primary/10 px-2.5 pl-2 font-mono text-xs font-semibold text-primary tabular-nums">
                              <ArrowUpIcon className="size-3 shrink-0" aria-hidden />
                              {row.targetVersion
                                ? formatVersionBadge(row.targetVersion)
                                : m(APP_LABELS[row.app])}
                            </span>
                          </OptionalPillTooltip>
                        ) : row.skipped !== null ? (
                          <OptionalPillTooltip
                            label={
                              row.currentVersion
                                ? `${formatVersionBadge(row.currentVersion)} · ${row.skipped}`
                                : row.skipped
                            }
                          >
                            <span className="inline-flex h-6.5 items-center rounded-full border border-border/70 bg-muted/50 px-2.5 text-xs text-muted-foreground">
                              <T>Skipped</T>
                            </span>
                          </OptionalPillTooltip>
                        ) : row.currentVersion ? (
                          <span className="inline-flex h-6.5 items-center gap-1 rounded-full border border-border/70 bg-muted/50 px-2.5 pl-2 font-mono text-xs font-medium text-muted-foreground tabular-nums">
                            <CheckIcon className="size-3 shrink-0 text-success" aria-hidden />
                            {formatVersionBadge(row.currentVersion)}
                          </span>
                        ) : (
                          <EmptyCellDash />
                        )}
                      </span>
                      <span role="cell" className="flex min-w-0 items-center">
                        <UpdateEverythingProvidersCell items={providerItems} />
                      </span>
                      {hasStatusColumn ? (
                        <span
                          role="cell"
                          className="inline-flex items-center justify-end gap-2 text-right whitespace-nowrap text-xs"
                        >
                          {row.app === "this-app" ? (
                            <span className="text-muted-foreground">
                              <T>restarts last</T>
                            </span>
                          ) : null}
                          {isRestarting && row.environmentId !== null ? (
                            <RunningThreads
                              environmentId={row.environmentId}
                              showEmptyDash={row.app !== "this-app"}
                            />
                          ) : row.app !== "this-app" ? (
                            <EmptyCellDash />
                          ) : null}
                        </span>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            ) : null}
            {skipped.length > 0 ? (
              <Collapsible>
                <CollapsibleTrigger className="flex items-center gap-1 text-muted-foreground text-xs hover:text-foreground data-panel-open:[&_svg]:rotate-90">
                  <ChevronRightIcon className="size-3.5 transition-transform" aria-hidden />
                  {gt`${plural(
                    { count: skipped.length },
                    {
                      one: part`${{ count: skipped.length }} skipped`,
                      other: part`${{ count: skipped.length }} skipped`,
                    },
                  )}`}
                </CollapsibleTrigger>
                <CollapsiblePanel>
                  <div className="grid grid-cols-[minmax(0,max-content)_1fr] gap-x-3 gap-y-0.5 pt-1.5 ps-4.5 text-muted-foreground text-xs">
                    {skipped.map((row) => (
                      <Fragment key={row.environmentId ?? "this-app"}>
                        <span className="max-w-32 min-w-0">
                          <MiddleTruncate value={row.label} />
                        </span>
                        <span className="wrap-anywhere">{row.skipped}</span>
                      </Fragment>
                    ))}
                  </div>
                </CollapsiblePanel>
              </Collapsible>
            ) : null}
          </div>
        </ScrollArea>
      ) : null}
      <AlertDialogFooter>
        {disabledReason !== null ? (
          <p className="self-center text-sm max-sm:order-1 max-sm:text-center sm:mr-auto">
            {disabledReason}
          </p>
        ) : running > 0 ? (
          <p className="self-center text-muted-foreground text-sm max-sm:order-1 max-sm:text-center sm:mr-auto">
            {stopped === 0
              ? gt`${plural(
                  { count: running },
                  {
                    one: part`${{ count: running }} running thread will be interrupted and can resume after the restart.`,
                    other: part`${{ count: running }} running threads will be interrupted and can resume after the restart.`,
                  },
                )}`
              : continuing === 0
                ? gt`${plural(
                    { count: running },
                    {
                      one: part`${{ count: running }} running thread will be interrupted.`,
                      other: part`${{ count: running }} running threads will be interrupted.`,
                    },
                  )}`
                : `${gt`${plural(
                    { count: running },
                    {
                      one: part`${{ count: running }} running thread will be interrupted.`,
                      other: part`${{ count: running }} running threads will be interrupted.`,
                    },
                  )}`} ${gt`${plural(
                    { count: continuing },
                    {
                      one: part`${{ count: continuing }} can resume after the restart.`,
                      other: part`${{ count: continuing }} can resume after the restart.`,
                    },
                  )}`}`}
          </p>
        ) : null}
        <AlertDialogClose ref={cancelRef} render={<Button variant="outline" disabled={busy} />}>
          <T>Cancel</T>
        </AlertDialogClose>
        <Button
          disabled={disabledReason !== null || busy || hasNothingToUpdate}
          onClick={onConfirm}
        >
          {confirmLabel ?? gt({ context: "verb, confirms the update" })`Update`}
        </Button>
      </AlertDialogFooter>
    </>
  );
}

function UpdateEverythingProvidersCell({
  items,
}: {
  readonly items: ReadonlyArray<UpdateEverythingProviderItem>;
}) {
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);

  if (items.length === 0) {
    return <EmptyCellDash />;
  }

  if (items.length < PROVIDER_STACK_THRESHOLD) {
    return (
      <span className="inline-flex items-center gap-1.5">
        {items.map((item) => (
          <OptionalPillTooltip
            key={item.driver ?? item.label}
            label={formatProviderVersionTitle(item)}
          >
            <span className="inline-flex h-6.5 items-center gap-1.5 rounded-full border border-border/70 bg-muted/55 px-2.5 pl-2 text-xs font-medium text-foreground whitespace-nowrap">
              {item.driver ? (
                <span aria-hidden className="inline-flex shrink-0 items-center justify-center">
                  <ProviderInstanceIcon
                    driverKind={item.driver}
                    displayName={item.label}
                    size="compact"
                    iconClassName="size-3.5"
                  />
                </span>
              ) : null}
              <span>{item.label}</span>
            </span>
          </OptionalPillTooltip>
        ))}
      </span>
    );
  }

  const activeIndex =
    hoveredIndex !== null && hoveredIndex < items.length ? hoveredIndex : items.length - 1;

  return (
    <span
      className="inline-flex items-center"
      onMouseLeave={() => setHoveredIndex(null)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setHoveredIndex(null);
        }
      }}
    >
      {items.map((item, index) => {
        const isExpanded = index === activeIndex;
        const isAfterExpanded = index === activeIndex + 1;
        return (
          <OptionalPillTooltip
            key={item.driver ?? item.label}
            label={formatProviderVersionTitle(item)}
          >
            <span
              tabIndex={0}
              data-provider-expanded={isExpanded ? "true" : "false"}
              style={{ zIndex: index + 1 }}
              onMouseEnter={() => setHoveredIndex(index)}
              onFocus={() => setHoveredIndex(index)}
              className={cn(
                "relative inline-flex h-6.5 shrink-0 items-center rounded-full border bg-muted/85 text-xs font-medium text-foreground ring-2 ring-popover whitespace-nowrap outline-hidden transition-[margin,padding,background-color,border-color,box-shadow] duration-150 ease-out focus-visible:ring-ring",
                isExpanded
                  ? cn(
                      "gap-1.5 px-2.5 pl-2",
                      hoveredIndex === index
                        ? "border-border bg-card shadow-xs"
                        : "border-border/75",
                    )
                  : "w-6.5 justify-center border-border/75 px-0",
                index > 0 && !isAfterExpanded && "-ml-1.5",
                isAfterExpanded && "ml-1.5",
              )}
            >
              {item.driver ? (
                <span aria-hidden className="inline-flex shrink-0 items-center justify-center">
                  <ProviderInstanceIcon
                    driverKind={item.driver}
                    displayName={item.label}
                    size="compact"
                    iconClassName="size-3.5"
                  />
                </span>
              ) : (
                <span aria-hidden className="text-3xs font-semibold">
                  {Array.from(item.label)[0]}
                </span>
              )}
              <span className={isExpanded ? undefined : "sr-only"}>{item.label}</span>
            </span>
          </OptionalPillTooltip>
        );
      })}
    </span>
  );
}

function RunningThreads({
  environmentId,
  showEmptyDash = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly showEmptyDash?: boolean;
}) {
  const count = useAtomValue(runningThreadCountAtom(environmentId));
  const gt = useGT();
  if (count === 0) {
    return showEmptyDash ? <EmptyCellDash /> : null;
  }
  return (
    <span className="inline-flex h-6 items-center gap-1.5 rounded-full border border-warning/25 bg-warning/10 px-2 whitespace-nowrap font-medium text-warning">
      <span className="size-1.5 rounded-full bg-current" aria-hidden />
      {gt`${plural(
        { count: count },
        {
          one: part`${{ count }} running`,
          other: part`${{ count }} running`,
        },
      )}`}
    </span>
  );
}
