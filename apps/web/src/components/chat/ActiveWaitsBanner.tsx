import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  formatActiveWaitTitle,
  summarizeThreadActiveWaits,
} from "@t3tools/client-runtime/t4/active-waits";
import type {
  EnvironmentId,
  T4ActiveWait,
  T4ActiveWaitUnwatchInput,
  ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg, useGT, useMessages, part, plural } from "gt-react";
import { ClockIcon, GitBranchIcon, ShieldAlertIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import type { MessageResolver } from "~/i18n/messages";
import { ensureLocalApi } from "~/localApi";
import { useThreadShell } from "~/state/entities";
import { activeWaitsEnvironment, threadActiveWaitsAtom } from "~/state/activeWaits";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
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
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

type ActiveWaitsShell = { readonly environmentId: EnvironmentId; readonly id: ThreadId };

export interface ActiveWaitsBannerInput {
  readonly subscriberThreadId: ThreadId;
  readonly waits: ReadonlyArray<T4ActiveWait>;
  readonly canUnwatch: boolean;
  readonly busy: boolean;
  readonly renderTitle: (wait: T4ActiveWait) => ReactNode;
  readonly onOpen: (wait: T4ActiveWait) => void;
  readonly onUnwatch: (wait: T4ActiveWait) => void;
  readonly onUnwatchAll: () => Promise<void>;
}

const canOpen = (wait: T4ActiveWait) => wait.kind === "peer_thread" || wait.runUrl !== null;

function waitIcon(wait: T4ActiveWait | null, needsAttention: boolean): ReactNode {
  if (needsAttention) return <ShieldAlertIcon />;
  return wait?.kind === "ci_run" ? <GitBranchIcon /> : <ClockIcon />;
}

function WaitActions(props: {
  readonly wait: T4ActiveWait;
  readonly input: ActiveWaitsBannerInput;
  readonly resolve: MessageResolver;
}) {
  const { wait, input, resolve } = props;
  return (
    <>
      {canOpen(wait) ? (
        <Button size="xs" variant="ghost" onClick={() => input.onOpen(wait)}>
          {resolve(msg({ context: "verb, opens the thread or CI run being waited on" })`Open`)}
        </Button>
      ) : null}
      {input.canUnwatch ? (
        <Button
          size="xs"
          variant="ghost"
          disabled={input.busy}
          onClick={() => input.onUnwatch(wait)}
        >
          {resolve(msg("Unwatch"))}
        </Button>
      ) : null}
    </>
  );
}

function UnwatchAllButton(props: {
  readonly input: ActiveWaitsBannerInput;
  readonly resolve: MessageResolver;
}) {
  const { input, resolve } = props;
  const [open, setOpen] = useState(false);
  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <Button size="xs" variant="ghost" disabled={input.busy} onClick={() => setOpen(true)}>
        {resolve(msg("Unwatch all"))}
      </Button>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{resolve(msg("Stop watching all active waits?"))}</AlertDialogTitle>
          <AlertDialogDescription>
            {resolve(msg("This thread will no longer wake automatically when they finish."))}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>
            {resolve(msg("Cancel"))}
          </AlertDialogClose>
          <Button
            variant="destructive"
            disabled={input.busy}
            onClick={() => void input.onUnwatchAll().then(() => setOpen(false))}
          >
            {resolve(msg("Unwatch all"))}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

export function activeWaitsBannerItem(
  input: ActiveWaitsBannerInput,
  resolve: MessageResolver,
): ComposerBannerStackItem | null {
  const { waits } = input;
  if (waits.length === 0) return null;
  const summary = summarizeThreadActiveWaits(waits);
  const base = {
    id: `active-waits:${input.subscriberThreadId}`,
    group: "attention" as const,
    variant: summary.needsAttention ? ("warning" as const) : ("info" as const),
    icon: waitIcon(summary.primary, summary.needsAttention),
  };
  const only = waits.length === 1 ? waits[0] : undefined;
  if (only !== undefined) {
    return {
      ...base,
      title: input.renderTitle(only),
      ...(only.resumeHint ? { description: only.resumeHint } : {}),
      actions: <WaitActions wait={only} input={input} resolve={resolve} />,
    };
  }
  return {
    ...base,
    title: resolve(
      msg`${plural({ count: waits.length }, { one: part`Waiting on ${{ count: waits.length }} task`, other: part`Waiting on ${{ count: waits.length }} tasks` })}`,
    ),
    actions: (
      <>
        <Popover>
          <PopoverTrigger render={<Button size="xs" variant="ghost" />}>
            {resolve(msg("Details"))}
          </PopoverTrigger>
          <PopoverPopup side="top" align="end" width="md" padding="compact">
            <ul className="space-y-2 text-xs">
              {waits.map((wait) => (
                <li key={wait.id} className="flex items-start gap-2">
                  <span className="mt-0.5 shrink-0 text-muted-foreground [&_svg]:size-3.5">
                    {waitIcon(wait, summarizeThreadActiveWaits([wait]).needsAttention)}
                  </span>
                  <span className="min-w-0 flex-1 space-y-0.5">
                    <span className="block font-medium">{input.renderTitle(wait)}</span>
                    {wait.resumeHint ? (
                      <span className="block text-muted-foreground">{wait.resumeHint}</span>
                    ) : null}
                  </span>
                  <span className="flex shrink-0 items-center gap-0.5">
                    <WaitActions wait={wait} input={input} resolve={resolve} />
                  </span>
                </li>
              ))}
            </ul>
          </PopoverPopup>
        </Popover>
        {input.canUnwatch ? <UnwatchAllButton input={input} resolve={resolve} /> : null}
      </>
    ),
  };
}

function ActiveWaitTitle(props: {
  readonly environmentId: EnvironmentId;
  readonly wait: T4ActiveWait;
}) {
  const resolve = useMessages();
  const { wait } = props;
  const target = useThreadShell(
    wait.kind === "peer_thread"
      ? { environmentId: props.environmentId, threadId: wait.targetThreadId }
      : null,
  );
  return formatActiveWaitTitle(wait, resolve, target?.title || null);
}

export function useActiveWaitsBannerItem(
  shell: ActiveWaitsShell | null | undefined,
): ComposerBannerStackItem | null {
  const gt = useGT();
  const resolve = useMessages();
  const navigate = useNavigate();
  const environmentId = shell?.environmentId ?? null;
  const waits = useAtomValue(
    threadActiveWaitsAtom(
      shell ? scopedThreadKey({ environmentId: shell.environmentId, threadId: shell.id }) : "",
    ),
  );
  const canUnwatch = useAtomValue(activeWaitsEnvironment.unwatch.permissionAtom(environmentId));
  const unwatch = useAtomCommand(activeWaitsEnvironment.unwatch, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  if (!shell || environmentId === null) return null;

  const run = async (input: T4ActiveWaitUnwatchInput) => {
    setBusy(true);
    const result = await unwatch({ environmentId, input });
    setBusy(false);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not stop watching`,
        ...(error instanceof Error ? { description: error.message } : {}),
      }),
    );
  };

  return activeWaitsBannerItem(
    {
      subscriberThreadId: shell.id,
      waits,
      canUnwatch,
      busy,
      renderTitle: (wait) => <ActiveWaitTitle environmentId={environmentId} wait={wait} />,
      onOpen: (wait) => {
        if (wait.kind === "peer_thread") {
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams({ environmentId, threadId: wait.targetThreadId }),
          });
        } else if (wait.runUrl !== null) {
          void ensureLocalApi().shell.openExternal(wait.runUrl);
        }
      },
      onUnwatch: (wait) =>
        void run({ subscriberThreadId: shell.id, kind: wait.kind, watchId: wait.id }),
      onUnwatchAll: () => run({ subscriberThreadId: shell.id, all: true }),
    },
    resolve,
  );
}
