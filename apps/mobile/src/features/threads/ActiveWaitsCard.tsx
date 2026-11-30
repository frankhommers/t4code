import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  formatActiveWaitTitle,
  summarizeThreadActiveWaits,
} from "@t3tools/client-runtime/t4/active-waits";
import type { EnvironmentId, T4ActiveWait, T4ActiveWaitUnwatchInput } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { tryOpenWebLink } from "../../lib/openExternalUrl";
import { activeWaitsEnvironment, useThreadActiveWaits } from "../../state/activeWaits";
import { useThreadShell } from "../../state/entities";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOpenLinkedThread } from "./useOpenLinkedThread";

const INLINE_LIMIT = 2;

function waitSymbol(wait: T4ActiveWait): AppSymbolName {
  if (summarizeThreadActiveWaits([wait]).needsAttention) return "exclamationmark.triangle";
  return wait.kind === "ci_run" ? "arrow.triangle.branch" : "clock";
}

const canOpen = (wait: T4ActiveWait) => wait.kind === "peer_thread" || wait.runUrl !== null;

function ActiveWaitRow(props: {
  readonly environmentId: EnvironmentId;
  readonly wait: T4ActiveWait;
  readonly canUnwatch: boolean;
  readonly busy: boolean;
  readonly onOpen: (wait: T4ActiveWait) => void;
  readonly onUnwatch: (wait: T4ActiveWait) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { wait } = props;
  const target = useThreadShell(
    wait.kind === "peer_thread"
      ? { environmentId: props.environmentId, threadId: wait.targetThreadId }
      : null,
  );
  const needsAttention = summarizeThreadActiveWaits([wait]).needsAttention;
  const title = formatActiveWaitTitle(wait, m, target?.title || null);
  return (
    <View className="flex-row items-start gap-2">
      <View className="pt-0.5">
        <SymbolView
          name={waitSymbol(wait)}
          size={14}
          tintColorClassName={
            needsAttention ? "accent-adaptive-amber-700-300" : "accent-icon-muted"
          }
          type="monochrome"
        />
      </View>
      <Pressable
        className="min-w-0 flex-1 gap-0.5 active:opacity-60"
        accessibilityRole={canOpen(wait) ? "link" : undefined}
        disabled={!canOpen(wait)}
        onPress={() => props.onOpen(wait)}
      >
        <Text className="text-sm font-t3-bold text-foreground" numberOfLines={2}>
          {title}
        </Text>
        {wait.resumeHint ? (
          <Text className="text-sm text-foreground-secondary">{wait.resumeHint}</Text>
        ) : null}
      </Pressable>
      {props.canUnwatch ? (
        <Button
          label={gt("Unwatch")}
          size="compact"
          tone="text"
          disabled={props.busy}
          onPress={() => props.onUnwatch(wait)}
        />
      ) : null}
    </View>
  );
}

/** What this thread waits on (peer threads, CI runs), with a way to stop waiting. */
export function ActiveWaitsCard({ thread }: { readonly thread: EnvironmentThreadShell }) {
  const gt = useGT();
  const openThread = useOpenLinkedThread();
  const waits = useThreadActiveWaits(thread.environmentId, thread.id);
  const canUnwatch = useAtomValue(
    activeWaitsEnvironment.unwatch.permissionAtom(thread.environmentId),
  );
  const unwatch = useAtomCommand(activeWaitsEnvironment.unwatch, { reportFailure: false });
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  if (waits.length === 0) return null;

  const run = async (input: T4ActiveWaitUnwatchInput) => {
    setBusy(true);
    const result = await unwatch({ environmentId: thread.environmentId, input });
    setBusy(false);
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    Dialog.alert(
      gt("Could not stop watching"),
      failure instanceof Error ? failure.message : gt("Try again."),
    );
  };

  const open = (wait: T4ActiveWait) => {
    if (wait.kind === "peer_thread") {
      openThread({ environmentId: thread.environmentId, threadId: wait.targetThreadId });
    } else if (wait.runUrl !== null) {
      void tryOpenWebLink(wait.runUrl);
    }
  };

  const confirmUnwatch = (wait: T4ActiveWait) =>
    Dialog.confirm({
      title: gt("Stop watching?"),
      message: gt("This thread will no longer wake automatically when it finishes."),
      confirmText: gt("Unwatch"),
      destructive: true,
      onConfirm: () =>
        void run({ subscriberThreadId: thread.id, kind: wait.kind, watchId: wait.id }),
    });

  const confirmUnwatchAll = () =>
    Dialog.confirm({
      title: gt("Stop watching all active waits?"),
      message: gt("This thread will no longer wake automatically when they finish."),
      confirmText: gt("Unwatch all"),
      destructive: true,
      onConfirm: () => void run({ subscriberThreadId: thread.id, all: true }),
    });

  const hidden = waits.length - INLINE_LIMIT;
  const visible = expanded ? waits : waits.slice(0, INLINE_LIMIT);
  return (
    <View className="mx-3 mb-2 gap-2 rounded-xl border border-border-subtle bg-screen p-3">
      {visible.map((wait) => (
        <ActiveWaitRow
          key={wait.id}
          environmentId={thread.environmentId}
          wait={wait}
          canUnwatch={canUnwatch}
          busy={busy}
          onOpen={open}
          onUnwatch={confirmUnwatch}
        />
      ))}
      {hidden > 0 || (waits.length > 1 && canUnwatch) ? (
        <View className="flex-row gap-2">
          {hidden > 0 ? (
            <Button
              label={
                expanded
                  ? gt("Show less")
                  : gt("{count, plural, one {Show {count} more} other {Show {count} more}}", {
                      count: hidden,
                    })
              }
              size="compact"
              tone="text"
              onPress={() => setExpanded(!expanded)}
            />
          ) : null}
          {waits.length > 1 && canUnwatch ? (
            <Button
              label={gt("Unwatch all")}
              size="compact"
              tone="text"
              disabled={busy}
              onPress={confirmUnwatchAll}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
