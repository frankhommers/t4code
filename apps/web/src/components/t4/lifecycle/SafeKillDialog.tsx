import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import {
  AuthSourceControlWriteScope,
  type ScopedThreadRef,
  type T4InspectKillResult,
  type T4LifecycleKillMode,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { AlertTriangleIcon, GitBranchIcon, Loader2Icon } from "lucide-react";
import { useEffect, useState } from "react";

import { useComposerDraftStore } from "~/composerDraftStore";
import { useDiffPanelStore } from "~/diffPanelStore";
import { m } from "~/i18n/messages";
import { refreshArchivedThreadsForEnvironment } from "~/lib/archivedThreadsState";
import { releaseComposerDraftUploads } from "~/lib/composerDraftUploads";
import { usePreviewMiniPlayerStore } from "~/previewMiniPlayerStore";
import { clearThreadPreviewState } from "~/previewStateStore";
import { useRightPanelStore } from "~/rightPanelStore";
import { readEnvironmentScope } from "~/state/session";
import { threadLifecycleEnvironment } from "~/state/threadLifecycle";
import { useAtomCommand } from "~/state/use-atom-command";
import { useTerminalUiStateStore } from "~/terminalUiStateStore";
import { formatWorktreePathForDisplay } from "~/worktreeCleanup";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../../ui/alert-dialog";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Checkbox } from "../../ui/checkbox";
import { stackedThreadToast, toastManager } from "../../ui/toast";

const LIST_PLACEMENT_UNDO_KINDS = ["settle", "snooze", "pin", "archive"] as const;

export interface SafeKillDialogTarget {
  readonly ref: ScopedThreadRef;
  readonly title: string;
}

function SafeKillDialogBody({
  target,
  onOpenChange,
  onKilled,
}: {
  readonly target: SafeKillDialogTarget;
  readonly onOpenChange: (open: boolean) => void;
  readonly onKilled?: (ref: ScopedThreadRef, mode: T4LifecycleKillMode) => void;
}) {
  const gt = useGT();
  const inspectKillMutation = useAtomCommand(threadLifecycleEnvironment.inspectKill, {
    reportFailure: false,
  });
  const safeKillMutation = useAtomCommand(threadLifecycleEnvironment.safeKill, {
    reportFailure: false,
  });
  const clearComposerDraftForThread = useComposerDraftStore((store) => store.clearDraftThread);
  const clearTerminalUiState = useTerminalUiStateStore((state) => state.clearTerminalUiState);

  const [inspection, setInspection] = useState<T4InspectKillResult | null>(null);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [submittingMode, setSubmittingMode] = useState<T4LifecycleKillMode | null>(null);
  const [removeWorktree, setRemoveWorktree] = useState(true);
  const [interruptTargets, setInterruptTargets] = useState(false);

  const { environmentId, threadId } = target.ref;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads server-side worktree, git, and active-wait inspection over RPC when the dialog mounts for a thread
  useEffect(() => {
    let cancelled = false;
    void inspectKillMutation({
      environmentId,
      input: { threadId },
    }).then((result) => {
      if (cancelled) return;
      setLoading(false);
      if (result._tag === "Success") {
        const canWriteSc = readEnvironmentScope(environmentId, AuthSourceControlWriteScope);
        setInspection(result.value);
        setRemoveWorktree(result.value.canRemoveWorktree && canWriteSc);
      } else {
        const error = squashAtomCommandFailure(result);
        setInspectError(thrownErrorMessage(error, m) ?? gt`Could not inspect thread state.`);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [environmentId, gt, inspectKillMutation, threadId]);

  const canWriteSourceControl = readEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const worktreeRemovable = Boolean(inspection?.canRemoveWorktree && canWriteSourceControl);
  const displayWorktreePath = inspection?.worktreePath
    ? formatWorktreePathForDisplay(inspection.worktreePath)
    : null;

  const executeKill = async (mode: T4LifecycleKillMode) => {
    if (submittingMode !== null) return;
    setSubmittingMode(mode);
    const result = await safeKillMutation({
      environmentId,
      input: {
        threadId,
        mode,
        removeWorktree: worktreeRemovable && removeWorktree,
        forceConfirmed: true,
        interruptDispatchedTargets: interruptTargets,
      },
    });
    setSubmittingMode(null);
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title:
            mode === "archive_and_clean"
              ? gt`Could not archive and clean thread`
              : gt`Could not delete thread`,
          description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
        }),
      );
      return;
    }

    const key = scopedThreadKey(target.ref);
    for (const kind of LIST_PLACEMENT_UNDO_KINDS) {
      ThreadUndo.invalidate(kind, key);
    }
    refreshArchivedThreadsForEnvironment(environmentId);
    if (mode === "delete_and_clean") {
      releaseComposerDraftUploads(target.ref);
      clearComposerDraftForThread(target.ref);
      clearTerminalUiState(target.ref);
      clearThreadPreviewState(target.ref);
      useRightPanelStore.getState().removeThread(target.ref);
      useDiffPanelStore.getState().removeThread(target.ref);
      usePreviewMiniPlayerStore.getState().removeThread(target.ref);
    }

    const outcome = result.value;
    const summaryParts: string[] = [];
    if (outcome.worktreeRemoved) {
      summaryParts.push(gt`Worktree removed`);
    } else if (outcome.worktreeKeptReason) {
      summaryParts.push(outcome.worktreeKeptReason);
    }
    if (outcome.cancelledWaits > 0) {
      summaryParts.push(gt`${{ count: outcome.cancelledWaits }} wait(s) cancelled`);
    }
    if (outcome.interruptedTargets > 0) {
      summaryParts.push(gt`${{ count: outcome.interruptedTargets }} peer thread(s) stopped`);
    }

    toastManager.add(
      stackedThreadToast({
        type: "success",
        title:
          mode === "archive_and_clean"
            ? gt`Thread archived and cleaned`
            : gt`Thread deleted and cleaned`,
        description: summaryParts.length > 0 ? summaryParts.join(" · ") : undefined,
      }),
    );

    onOpenChange(false);
    onKilled?.(target.ref, mode);
  };

  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open && submittingMode === null) onOpenChange(false);
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            <T>Stop & Clean Thread</T>
          </AlertDialogTitle>
          <AlertDialogDescription>
            <span className="font-medium text-foreground">
              {target.title || gt`Untitled thread`}
            </span>
          </AlertDialogDescription>
        </AlertDialogHeader>

        <div className="flex flex-col gap-3 px-6 pb-5 text-sm">
          {loading ? (
            <div className="flex items-center gap-2 py-3 text-muted-foreground">
              <Loader2Icon className="size-4 animate-spin" />
              <span>
                <T>Inspecting worktree and active waits...</T>
              </span>
            </div>
          ) : inspectError ? (
            <div className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              {inspectError}
            </div>
          ) : inspection ? (
            <>
              {inspection.worktreePath ? (
                <div className="flex flex-col gap-1.5 rounded-lg border bg-muted/40 p-3 text-xs">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {inspection.branch ? (
                      <Badge size="sm" variant="secondary">
                        <GitBranchIcon className="size-3" />
                        <span>{inspection.branch}</span>
                      </Badge>
                    ) : null}
                    {inspection.dirtyFileCount > 0 ? (
                      <Badge size="sm" variant="warning">
                        {gt`${{ count: inspection.dirtyFileCount }} dirty file(s)`}
                      </Badge>
                    ) : null}
                    {inspection.hasUnmergedCommits ? (
                      <Badge size="sm" variant="warning">
                        <T>Unmerged commits</T>
                      </Badge>
                    ) : null}
                    {inspection.isSharedWorktree ? (
                      <Badge size="sm" variant="info">
                        {gt`Shared with ${{ count: inspection.sharedThreadCount }} thread(s)`}
                      </Badge>
                    ) : null}
                  </div>
                  <p className="truncate font-mono text-2xs text-muted-foreground">
                    {displayWorktreePath ?? inspection.worktreePath}
                  </p>
                </div>
              ) : null}

              {inspection.warnings.length > 0 ? (
                <div className="flex flex-col gap-1.5 rounded-lg border border-warning/35 bg-warning/10 p-3 text-xs">
                  <div className="flex items-center gap-1.5 font-medium text-warning">
                    <AlertTriangleIcon className="size-3.5 shrink-0" />
                    <span>
                      <T>Review before cleaning</T>
                    </span>
                  </div>
                  <ul className="flex list-disc flex-col gap-1 pl-4 text-foreground/85">
                    {inspection.warnings.map((warning) => (
                      <li key={`${warning.kind}:${warning.summary}`}>{warning.summary}</li>
                    ))}
                  </ul>
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">
                  <T>No uncommitted changes, unmerged commits, or active waits detected.</T>
                </p>
              )}

              {worktreeRemovable ? (
                <label className="flex cursor-pointer items-start gap-2.5 text-xs">
                  <Checkbox
                    checked={removeWorktree}
                    onCheckedChange={(checked) => setRemoveWorktree(checked === true)}
                    disabled={submittingMode !== null}
                  />
                  <span className="leading-snug">
                    <T>Remove linked worktree after stopping thread</T>
                  </span>
                </label>
              ) : null}

              {inspection.activeDispatchedTargets.length > 0 ? (
                <label className="flex cursor-pointer items-start gap-2.5 text-xs">
                  <Checkbox
                    checked={interruptTargets}
                    onCheckedChange={(checked) => setInterruptTargets(checked === true)}
                    disabled={submittingMode !== null}
                  />
                  <span className="leading-snug">
                    {gt`Also interrupt ${{ count: inspection.activeDispatchedTargets.length }} dispatched peer thread(s)`}
                  </span>
                </label>
              ) : null}
            </>
          ) : null}
        </div>

        <AlertDialogFooter>
          <AlertDialogClose
            render={
              <Button type="button" variant="outline" disabled={submittingMode !== null}>
                <T>Cancel</T>
              </Button>
            }
          />
          <Button
            type="button"
            variant="secondary"
            disabled={loading || submittingMode !== null}
            onClick={() => void executeKill("archive_and_clean")}
          >
            {submittingMode === "archive_and_clean" ? (
              <Loader2Icon className="size-3.5 animate-spin" />
            ) : null}
            <span>
              <T>Archive & Clean</T>
            </span>
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={loading || submittingMode !== null}
            onClick={() => void executeKill("delete_and_clean")}
          >
            {submittingMode === "delete_and_clean" ? (
              <Loader2Icon className="size-3.5 animate-spin" />
            ) : null}
            <span>
              <T>Delete & Clean</T>
            </span>
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

export function SafeKillDialog({
  target,
  onOpenChange,
  onKilled,
}: {
  readonly target: SafeKillDialogTarget | null;
  readonly onOpenChange: (open: boolean) => void;
  readonly onKilled?: (ref: ScopedThreadRef, mode: T4LifecycleKillMode) => void;
}) {
  if (!target) return null;
  return (
    <SafeKillDialogBody
      key={scopedThreadKey(target.ref)}
      target={target}
      onOpenChange={onOpenChange}
      onKilled={onKilled}
    />
  );
}
