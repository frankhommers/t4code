import {
  isOrchestrationV2WorkActive,
  type ProviderThreadId,
  type ProviderTurnId,
  type RunId,
  type RuntimeRequestId,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import {
  appendCommandOutputTail,
  detectInteractivePrompt,
  type DetectedInteractivePrompt,
} from "./interactivePromptDetection.ts";

export const DEFAULT_PROMPT_SILENCE_TIMEOUT = Duration.seconds(15);
export const DEFAULT_SILENT_COMMAND_TIMEOUT = Duration.minutes(3);

const MAX_BUFFERED_OUTPUT_TAILS = 64;
const MAX_NUDGED_TURNS = 256;
const MAX_SETTLED_ITEMS = 512;
const NANOS_PER_MILLI = 1_000_000n;

export type CommandStallReason = "interactive_prompt" | "silent_command";

export interface CommandStallEvent {
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly itemId: TurnItemId;
  readonly reason: CommandStallReason;
  readonly detectedPrompt?: DetectedInteractivePrompt;
  readonly silenceDuration: Duration.Duration;
}

export interface CommandStallWatchdogOptions {
  readonly promptSilenceTimeout?: Duration.Input;
  readonly silentCommandTimeout?: Duration.Input;
  /** Authoritative check for pending approvals, user questions, or secret cards on the thread. */
  readonly hasPendingUserInteraction?: (threadId: ThreadId) => Effect.Effect<boolean>;
  readonly onStall: (stall: CommandStallEvent) => Effect.Effect<void>;
}

interface SnapshotFingerprint {
  readonly length: number;
  readonly tail: string;
}

interface TrackedCommand {
  readonly itemId: TurnItemId;
  readonly threadId: ThreadId;
  runId: RunId | null;
  providerThreadId: ProviderThreadId;
  providerTurnId: ProviderTurnId;
  commandLength: number;
  lastStatus: string;
  lastSnapshot: SnapshotFingerprint | undefined;
  lastActivityAtNanos: bigint;
  detectedPrompt: DetectedInteractivePrompt | undefined;
  sleepingMode: "prompt" | "silent" | undefined;
  fiber: Fiber.Fiber<void> | undefined;
}

function turnDedupKey(providerThreadId: ProviderThreadId, providerTurnId: ProviderTurnId): string {
  return `${providerThreadId}:${providerTurnId}`;
}

function formatDurationBrief(duration: Duration.Duration): string {
  const seconds = Math.max(1, Math.round(Duration.toMillis(duration) / 1000));
  if (seconds >= 60 && seconds % 60 === 0) {
    return `${seconds / 60}m`;
  }
  return `${seconds}s`;
}

/**
 * Formats a non-destructive steering hint sent to the active agent turn when a
 * running command stalls. Deliberately omits raw argv and terminal text so secrets
 * or untrusted stdout cannot be echoed back as user input.
 */
export function formatCommandStallSteerMessage(stall: CommandStallEvent): string {
  const durationText = formatDurationBrief(stall.silenceDuration);

  if (stall.reason === "interactive_prompt" && stall.detectedPrompt !== undefined) {
    const kind = stall.detectedPrompt.kind;
    const actionAdvice =
      kind === "credential"
        ? "terminate it and either run it non-interactively or call request_secret if credentials are required."
        : "terminate it and either pass non-interactive flags or ask the user via normal question/approval tools if confirmation is needed.";
    return (
      `[Runtime watchdog] Active command item ${stall.itemId} appears blocked on a ${kind} interactive prompt ` +
      `with no output for ${durationText}. Inspect the running command or background task: if it is waiting on stdin or /dev/tty, ` +
      `${actionAdvice} If it is legitimately still making progress, ignore this notice and keep waiting.`
    );
  }

  return (
    `[Runtime watchdog] Active command item ${stall.itemId} has had no output or thread activity for ${durationText}. ` +
    `Check whether it is still making progress (such as a legitimate build, test, or server) or silently stuck waiting for interactive input ` +
    `(e.g. a password or confirmation prompt on /dev/tty). If it is legitimately working, keep waiting; if it is stuck on interactive input, ` +
    `terminate it and either rerun non-interactively or use request_secret (for credentials) / ask the user (for confirmation).`
  );
}

/**
 * Formats a user-visible warning notice when a stalled command cannot be steered
 * safely or automatically (e.g., provider lacks non-interrupting active steering).
 */
export function formatCommandStallSystemNotice(stall: CommandStallEvent): {
  readonly title: string;
  readonly message: string;
} {
  const durationText = formatDurationBrief(stall.silenceDuration);
  if (stall.reason === "interactive_prompt" && stall.detectedPrompt !== undefined) {
    return {
      title: "Command may be waiting for input",
      message: `A running command appears blocked on an interactive ${stall.detectedPrompt.kind} prompt with no output for ${durationText}. Check the command output or stop the turn if it is stuck.`,
    };
  }
  return {
    title: "Command has been silent",
    message: `A running command has produced no output or thread activity for ${durationText}. If it is a long build or server, let it continue; otherwise stop the turn or inspect the command.`,
  };
}

function durationToMinNanos(duration: Duration.Duration): bigint {
  const nanos = Duration.toNanosUnsafe(duration);
  return nanos > 0n ? nanos : NANOS_PER_MILLI;
}

function nanosToPositiveDuration(nanos: bigint): Duration.Duration {
  return Duration.nanos(nanos > 0n ? nanos : 1n);
}

/**
 * Two-tier monotonic stall watchdog for active non-monitor commands: 15s on interactive
 * prompt morphology (per-command silence) and 3m on total command + thread silence.
 * Deduplicates per active turn and pauses while approvals/questions/secret cards are open.
 */
export function makeCommandStallWatchdog(options: CommandStallWatchdogOptions) {
  const promptSilenceTimeout = Duration.fromInputUnsafe(
    options.promptSilenceTimeout ?? DEFAULT_PROMPT_SILENCE_TIMEOUT,
  );
  const silentCommandTimeout = Duration.fromInputUnsafe(
    options.silentCommandTimeout ?? DEFAULT_SILENT_COMMAND_TIMEOUT,
  );
  const promptSilenceNanos = durationToMinNanos(promptSilenceTimeout);
  const silentCommandNanos = durationToMinNanos(silentCommandTimeout);

  const activeCommands = new Map<TurnItemId, TrackedCommand>();
  const activeCountByThread = new Map<ThreadId, number>();
  const outputTails = new Map<TurnItemId, string>();
  const nudgedTurns = new Set<string>();
  const settledItems = new Set<TurnItemId>();
  const threadLastActivityAtNanos = new Map<ThreadId, bigint>();
  const openRequestsByThread = new Map<ThreadId, Set<RuntimeRequestId>>();
  const requestMetaById = new Map<
    RuntimeRequestId,
    { readonly threadId: ThreadId; readonly providerTurnId: ProviderTurnId | null }
  >();

  const recordThreadActivity = (threadId: ThreadId, nowNanos: bigint) => {
    // Only retain thread timestamps for threads that currently have tracked commands.
    if ((activeCountByThread.get(threadId) ?? 0) === 0) return;
    const prev = threadLastActivityAtNanos.get(threadId) ?? 0n;
    if (nowNanos >= prev) {
      threadLastActivityAtNanos.set(threadId, nowNanos);
    }
  };

  const rememberOutputTail = (itemId: TurnItemId, tail: string) => {
    if (outputTails.has(itemId)) {
      outputTails.delete(itemId);
    } else if (outputTails.size >= MAX_BUFFERED_OUTPUT_TAILS) {
      const oldest = outputTails.keys().next().value;
      if (oldest !== undefined) outputTails.delete(oldest);
    }
    outputTails.set(itemId, tail);
  };

  const rememberBounded = <T>(set: Set<T>, value: T, maxSize: number) => {
    if (set.has(value)) {
      set.delete(value);
    } else if (set.size >= maxSize) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
    set.add(value);
  };

  const hasLocalOpenRequests = (threadId: ThreadId): boolean =>
    (openRequestsByThread.get(threadId)?.size ?? 0) > 0;

  const clearOpenRequest = (requestId: RuntimeRequestId, nowNanos: bigint) => {
    const meta = requestMetaById.get(requestId);
    if (meta === undefined) return;
    requestMetaById.delete(requestId);
    const set = openRequestsByThread.get(meta.threadId);
    if (set !== undefined) {
      set.delete(requestId);
      if (set.size === 0) openRequestsByThread.delete(meta.threadId);
    }
    recordThreadActivity(meta.threadId, nowNanos);
  };

  const clearAllLocalOpenRequestsForThread = (threadId: ThreadId) => {
    const set = openRequestsByThread.get(threadId);
    if (set === undefined) return;
    for (const requestId of set) {
      requestMetaById.delete(requestId);
    }
    openRequestsByThread.delete(threadId);
  };

  const stopCommandFiber = (cmd: TrackedCommand) => {
    const fiber = cmd.fiber;
    cmd.fiber = undefined;
    cmd.sleepingMode = undefined;
    return fiber === undefined ? Effect.void : Fiber.interrupt(fiber);
  };

  const removeCommand = (itemId: TurnItemId) => {
    const existing = activeCommands.get(itemId);
    activeCommands.delete(itemId);
    outputTails.delete(itemId);
    if (existing === undefined) return Effect.void;
    const remaining = (activeCountByThread.get(existing.threadId) ?? 1) - 1;
    if (remaining <= 0) {
      activeCountByThread.delete(existing.threadId);
      threadLastActivityAtNanos.delete(existing.threadId);
    } else {
      activeCountByThread.set(existing.threadId, remaining);
    }
    return stopCommandFiber(existing);
  };

  const checkPendingUserInteraction = Effect.fnUntraced(function* (
    threadId: ThreadId,
    nowNanos: bigint,
  ) {
    if (options.hasPendingUserInteraction === undefined) {
      return hasLocalOpenRequests(threadId);
    }
    const authoritativePending = yield* options
      .hasPendingUserInteraction(threadId)
      .pipe(Effect.orElseSucceed(() => hasLocalOpenRequests(threadId)));
    if (!authoritativePending && hasLocalOpenRequests(threadId)) {
      // Providers like Codex resolve requests via RuntimeRequestService without echoing
      // a resolved event back on the adapter stream; clear stale local markers once resolved.
      clearAllLocalOpenRequestsForThread(threadId);
      recordThreadActivity(threadId, nowNanos);
    }
    return authoritativePending;
  });

  const armCommand = Effect.fnUntraced(function* (cmd: TrackedCommand) {
    const dedupKey = turnDedupKey(cmd.providerThreadId, cmd.providerTurnId);
    if (nudgedTurns.has(dedupKey)) return;
    if (activeCommands.get(cmd.itemId) !== cmd) return;
    yield* stopCommandFiber(cmd);

    const fiber = yield* Effect.gen(function* () {
      let pausedForInteraction = false;
      while (activeCommands.get(cmd.itemId) === cmd) {
        const currentDedupKey = turnDedupKey(cmd.providerThreadId, cmd.providerTurnId);
        if (nudgedTurns.has(currentDedupKey)) return;

        const promptBeforeSleep = cmd.detectedPrompt;
        const mode = promptBeforeSleep !== undefined ? "prompt" : "silent";
        const windowNanos = mode === "prompt" ? promptSilenceNanos : silentCommandNanos;
        cmd.sleepingMode = mode;

        const nowNanos = yield* Clock.monotonicTimeNanos;
        // Tier 1 (detected interactive prompt) tracks only this command's own silence so
        // sibling output on the same thread cannot starve a blocked password prompt.
        // Tier 2 (generic silent command) tracks whole-thread silence.
        const lastActivity =
          mode === "prompt"
            ? cmd.lastActivityAtNanos
            : (() => {
                const threadActivity = threadLastActivityAtNanos.get(cmd.threadId) ?? 0n;
                return threadActivity > cmd.lastActivityAtNanos
                  ? threadActivity
                  : cmd.lastActivityAtNanos;
              })();
        const remainingNanos = lastActivity + windowNanos - nowNanos;
        if (remainingNanos > 0n) {
          yield* Effect.sleep(nanosToPositiveDuration(remainingNanos));
          continue;
        }

        const pendingInteraction = yield* checkPendingUserInteraction(cmd.threadId, nowNanos);
        if (activeCommands.get(cmd.itemId) !== cmd) return;
        if (pendingInteraction) {
          pausedForInteraction = true;
          const pollNanos = windowNanos < promptSilenceNanos ? windowNanos : promptSilenceNanos;
          yield* Effect.sleep(nanosToPositiveDuration(pollNanos));
          continue;
        }
        if (pausedForInteraction) {
          // Give the command a full fresh window once the pending approval/question clears.
          pausedForInteraction = false;
          const resumedAt = yield* Clock.monotonicTimeNanos;
          cmd.lastActivityAtNanos = resumedAt;
          recordThreadActivity(cmd.threadId, resumedAt);
          continue;
        }

        const latestPrompt = cmd.detectedPrompt;
        if (mode === "prompt" && latestPrompt === undefined) {
          // Prompt cleared before the short window elapsed; switch to the normal silent window.
          continue;
        }

        const finalDedupKey = turnDedupKey(cmd.providerThreadId, cmd.providerTurnId);
        if (nudgedTurns.has(finalDedupKey)) return;

        // Release fiber handle before invoking callback so a terminal event during steer
        // does not interrupt the steer callback itself.
        cmd.fiber = undefined;
        cmd.sleepingMode = undefined;
        rememberBounded(nudgedTurns, finalDedupKey, MAX_NUDGED_TURNS);

        const stall: CommandStallEvent =
          latestPrompt !== undefined
            ? {
                threadId: cmd.threadId,
                runId: cmd.runId,
                providerThreadId: cmd.providerThreadId,
                providerTurnId: cmd.providerTurnId,
                itemId: cmd.itemId,
                reason: "interactive_prompt",
                detectedPrompt: latestPrompt,
                silenceDuration: promptSilenceTimeout,
              }
            : {
                threadId: cmd.threadId,
                runId: cmd.runId,
                providerThreadId: cmd.providerThreadId,
                providerTurnId: cmd.providerTurnId,
                itemId: cmd.itemId,
                reason: "silent_command",
                silenceDuration: silentCommandTimeout,
              };

        yield* options.onStall(stall);
        return;
      }
    }).pipe(Effect.forkChild({ startImmediately: true }));

    cmd.fiber = fiber;
  });

  const settleTurn = Effect.fnUntraced(function* (
    providerTurnId: ProviderTurnId,
    nowNanos: bigint,
    retainedRequestIds?: ReadonlyArray<RuntimeRequestId>,
  ) {
    const retained =
      retainedRequestIds === undefined || retainedRequestIds.length === 0
        ? undefined
        : new Set(retainedRequestIds);
    const requestIds: Array<RuntimeRequestId> = [];
    for (const [requestId, meta] of requestMetaById.entries()) {
      if (meta.providerTurnId === providerTurnId && !retained?.has(requestId)) {
        requestIds.push(requestId);
      }
    }
    for (const requestId of requestIds) {
      clearOpenRequest(requestId, nowNanos);
    }
    const matching: Array<TurnItemId> = [];
    for (const [itemId, cmd] of activeCommands.entries()) {
      if (cmd.providerTurnId === providerTurnId) matching.push(itemId);
    }
    for (const itemId of matching) {
      yield* removeCommand(itemId);
    }
  });

  const observeCommandOutput = Effect.fnUntraced(function* (
    event: Extract<
      ProviderAdapter.ProviderAdapterV2Event,
      { readonly type: "command_output.delta" }
    >,
    nowNanos: bigint,
  ) {
    recordThreadActivity(event.threadId, nowNanos);
    if (settledItems.has(event.itemId)) return;
    const nextTail = appendCommandOutputTail(outputTails.get(event.itemId) ?? "", event.chunk);
    rememberOutputTail(event.itemId, nextTail);

    const cmd = activeCommands.get(event.itemId);
    if (cmd === undefined) return;
    cmd.lastActivityAtNanos = nowNanos;
    const prevPrompt = cmd.detectedPrompt;
    cmd.detectedPrompt = detectInteractivePrompt(nextTail);
    // Only restart the fiber when transitioning from the long silent wait into the short prompt wait.
    if (
      prevPrompt === undefined &&
      cmd.detectedPrompt !== undefined &&
      cmd.sleepingMode === "silent"
    ) {
      yield* armCommand(cmd);
    }
  });

  const observeEvent = Effect.fnUntraced(function* (event: ProviderAdapter.ProviderAdapterV2Event) {
    const nowNanos = yield* Clock.monotonicTimeNanos;

    if (event.type === "command_output.delta") {
      yield* observeCommandOutput(event, nowNanos);
      return;
    }

    if (event.type === "runtime_request.updated") {
      const request = event.runtimeRequest;
      if (request.status === "pending") {
        if (event.threadId !== undefined) {
          let set = openRequestsByThread.get(event.threadId);
          if (set === undefined) {
            set = new Set();
            openRequestsByThread.set(event.threadId, set);
          }
          set.add(request.id);
          requestMetaById.set(request.id, {
            threadId: event.threadId,
            providerTurnId: request.providerTurnId,
          });
        }
      } else {
        clearOpenRequest(request.id, nowNanos);
      }
      return;
    }

    if (event.type === "provider_turn.updated") {
      if (event.providerTurn.status !== "running") {
        yield* settleTurn(event.providerTurn.id, nowNanos);
      }
      return;
    }

    if (event.type === "turn.terminal") {
      yield* settleTurn(event.providerTurnId, nowNanos, event.retainedRuntimeRequestIds);
      return;
    }

    if (event.type === "message.updated") {
      recordThreadActivity(event.message.threadId, nowNanos);
      return;
    }
    if (event.type === "node.updated") {
      recordThreadActivity(event.node.threadId, nowNanos);
      return;
    }
    if (event.type === "plan.updated") {
      recordThreadActivity(event.plan.threadId, nowNanos);
      return;
    }

    if (event.type !== "turn_item.updated") return;
    const item = event.turnItem;
    if (item.type !== "command_execution") {
      recordThreadActivity(item.threadId, nowNanos);
      return;
    }

    if (item.monitor === true) {
      // Explicit monitor commands run indefinitely and should neither trigger nor mask stalls.
      yield* removeCommand(item.id);
      return;
    }

    if (!isOrchestrationV2WorkActive(item.status)) {
      rememberBounded(settledItems, item.id, MAX_SETTLED_ITEMS);
      recordThreadActivity(item.threadId, nowNanos);
      yield* removeCommand(item.id);
      return;
    }

    if (settledItems.has(item.id)) {
      // Ignore stale replayed active snapshots for an already-settled command item.
      return;
    }

    if (item.providerThreadId === null || item.providerTurnId === null) {
      recordThreadActivity(item.threadId, nowNanos);
      return;
    }

    const existing = activeCommands.get(item.id);
    if (existing === undefined) {
      const bufferedTail = outputTails.get(item.id) ?? "";
      // Preserve buffered deltas if the initial snapshot arrives with empty output.
      const snapshotTail =
        item.output !== undefined && item.output.length > 0
          ? appendCommandOutputTail("", item.output)
          : "";
      const initialTail = snapshotTail.length > 0 ? snapshotTail : bufferedTail;
      if (initialTail.length > 0) {
        rememberOutputTail(item.id, initialTail);
      }
      const tracked: TrackedCommand = {
        itemId: item.id,
        threadId: item.threadId,
        runId: item.runId,
        providerThreadId: item.providerThreadId,
        providerTurnId: item.providerTurnId,
        commandLength: item.input.length,
        lastStatus: item.status,
        lastSnapshot:
          item.output === undefined
            ? undefined
            : { length: item.output.length, tail: snapshotTail },
        lastActivityAtNanos: nowNanos,
        detectedPrompt: detectInteractivePrompt(initialTail),
        sleepingMode: undefined,
        fiber: undefined,
      };
      activeCommands.set(item.id, tracked);
      activeCountByThread.set(item.threadId, (activeCountByThread.get(item.threadId) ?? 0) + 1);
      recordThreadActivity(item.threadId, nowNanos);
      yield* armCommand(tracked);
      return;
    }

    const nextSnapshot: SnapshotFingerprint | undefined =
      item.output === undefined
        ? undefined
        : {
            length: item.output.length,
            tail: item.output.length > 0 ? appendCommandOutputTail("", item.output) : "",
          };
    const outputChanged =
      nextSnapshot !== undefined &&
      nextSnapshot.length > 0 &&
      (existing.lastSnapshot === undefined ||
        nextSnapshot.length !== existing.lastSnapshot.length ||
        nextSnapshot.tail !== existing.lastSnapshot.tail);
    const stateChanged =
      item.status !== existing.lastStatus ||
      item.input.length !== existing.commandLength ||
      outputChanged;

    existing.runId = item.runId ?? existing.runId;
    existing.providerThreadId = item.providerThreadId;
    existing.providerTurnId = item.providerTurnId;
    existing.commandLength = item.input.length;
    existing.lastStatus = item.status;

    if (outputChanged && nextSnapshot !== undefined) {
      existing.lastSnapshot = nextSnapshot;
      rememberOutputTail(item.id, nextSnapshot.tail);
      const prevPrompt = existing.detectedPrompt;
      existing.detectedPrompt = detectInteractivePrompt(nextSnapshot.tail);
      if (
        prevPrompt === undefined &&
        existing.detectedPrompt !== undefined &&
        existing.sleepingMode === "silent"
      ) {
        existing.lastActivityAtNanos = nowNanos;
        recordThreadActivity(item.threadId, nowNanos);
        yield* armCommand(existing);
        return;
      }
    }

    if (stateChanged) {
      existing.lastActivityAtNanos = nowNanos;
      recordThreadActivity(item.threadId, nowNanos);
    }
  });

  const isCommandActive = (itemId: TurnItemId): boolean => activeCommands.has(itemId);

  const stopAll = Effect.gen(function* () {
    for (const itemId of Array.from(activeCommands.keys())) {
      yield* removeCommand(itemId);
    }
    activeCountByThread.clear();
    threadLastActivityAtNanos.clear();
    openRequestsByThread.clear();
    requestMetaById.clear();
  });

  return {
    observeEvent,
    isCommandActive,
    stopAll,
  };
}
