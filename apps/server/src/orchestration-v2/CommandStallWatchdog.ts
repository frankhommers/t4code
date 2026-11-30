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
const MAX_NUDGED_ITEMS = 256;
const MAX_PROMPT_SNIPPET_CHARS = 160;
const MAX_COMMAND_SNIPPET_CHARS = 120;

export type CommandStallReason = "interactive_prompt" | "silent_command";

export interface CommandStallEvent {
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly itemId: TurnItemId;
  readonly command: string;
  readonly reason: CommandStallReason;
  readonly detectedPrompt?: DetectedInteractivePrompt;
  readonly silenceDuration: Duration.Duration;
}

export interface CommandStallWatchdogOptions {
  readonly promptSilenceTimeout?: Duration.Input;
  readonly silentCommandTimeout?: Duration.Input;
  readonly onStall: (stall: CommandStallEvent) => Effect.Effect<void>;
}

interface TrackedCommand {
  readonly itemId: TurnItemId;
  readonly threadId: ThreadId;
  runId: RunId | null;
  providerThreadId: ProviderThreadId;
  providerTurnId: ProviderTurnId;
  command: string;
  lastStatus: string;
  lastSnapshotOutput: string | undefined;
  lastActivityAtMillis: number;
  detectedPrompt: DetectedInteractivePrompt | undefined;
  sleepingMode: "prompt" | "silent" | undefined;
  fiber: Fiber.Fiber<void> | undefined;
}

function sanitizeInlineSnippet(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars - 1)}…`;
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
 * running command stalls on an interactive prompt or extended total silence.
 */
export function formatCommandStallSteerMessage(stall: CommandStallEvent): string {
  const durationText = formatDurationBrief(stall.silenceDuration);
  const commandSnippet = sanitizeInlineSnippet(stall.command, MAX_COMMAND_SNIPPET_CHARS);
  const commandClause = commandSnippet.length > 0 ? ` (\`${commandSnippet}\`)` : "";

  if (stall.reason === "interactive_prompt" && stall.detectedPrompt !== undefined) {
    const promptSnippet = sanitizeInlineSnippet(
      stall.detectedPrompt.promptLine,
      MAX_PROMPT_SNIPPET_CHARS,
    );
    return (
      `[Runtime watchdog] A running command${commandClause} appears blocked waiting for interactive input ` +
      `(detected ${stall.detectedPrompt.kind} prompt: ${JSON.stringify(promptSnippet)}) with no activity for ${durationText}. ` +
      `Inspect the command or background task: if it is waiting on stdin or /dev/tty, terminate it and either run it non-interactively ` +
      `or call request_secret if credentials/confirmation are required. If it is legitimately still making progress, ignore this notice and keep waiting.`
    );
  }

  return (
    `[Runtime watchdog] A running command${commandClause} has had no output or thread activity for ${durationText}. ` +
    `Check whether it is still making progress (such as a legitimate build, test, or server) or silently stuck waiting for interactive input ` +
    `(e.g. a password or confirmation prompt on /dev/tty). If it is legitimately working, keep waiting; if it is stuck on interactive input, ` +
    `terminate it and either rerun non-interactively or call request_secret if credentials are needed.`
  );
}

/**
 * Two-tier stall watchdog for active non-monitor commands: 15s on interactive prompt
 * morphology, 3m on total command + thread silence; pauses during pending runtime requests.
 */
export function makeCommandStallWatchdog(options: CommandStallWatchdogOptions) {
  const promptSilenceTimeout = Duration.fromInputUnsafe(
    options.promptSilenceTimeout ?? DEFAULT_PROMPT_SILENCE_TIMEOUT,
  );
  const silentCommandTimeout = Duration.fromInputUnsafe(
    options.silentCommandTimeout ?? DEFAULT_SILENT_COMMAND_TIMEOUT,
  );
  const promptSilenceMillis = Math.max(1, Duration.toMillis(promptSilenceTimeout));
  const silentCommandMillis = Math.max(1, Duration.toMillis(silentCommandTimeout));

  const activeCommands = new Map<TurnItemId, TrackedCommand>();
  const outputTails = new Map<TurnItemId, string>();
  const nudgedItems = new Set<TurnItemId>();
  const threadLastActivityAtMillis = new Map<ThreadId, number>();
  const openRequestsByThread = new Map<ThreadId, Set<RuntimeRequestId>>();
  const requestMetaById = new Map<
    RuntimeRequestId,
    { readonly threadId: ThreadId; readonly providerTurnId: ProviderTurnId | null }
  >();

  const recordThreadActivity = (threadId: ThreadId, nowMillis: number) => {
    const prev = threadLastActivityAtMillis.get(threadId) ?? 0;
    if (nowMillis >= prev) {
      threadLastActivityAtMillis.set(threadId, nowMillis);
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

  const rememberNudgedItem = (itemId: TurnItemId) => {
    if (nudgedItems.size >= MAX_NUDGED_ITEMS) {
      const oldest = nudgedItems.values().next().value;
      if (oldest !== undefined) nudgedItems.delete(oldest);
    }
    nudgedItems.add(itemId);
  };

  const hasOpenRuntimeRequests = (threadId: ThreadId): boolean =>
    (openRequestsByThread.get(threadId)?.size ?? 0) > 0;

  const clearOpenRequest = (requestId: RuntimeRequestId, nowMillis: number) => {
    const meta = requestMetaById.get(requestId);
    if (meta === undefined) return;
    requestMetaById.delete(requestId);
    const set = openRequestsByThread.get(meta.threadId);
    if (set !== undefined) {
      set.delete(requestId);
      if (set.size === 0) openRequestsByThread.delete(meta.threadId);
    }
    recordThreadActivity(meta.threadId, nowMillis);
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
    return stopCommandFiber(existing);
  };

  const armCommand = Effect.fnUntraced(function* (cmd: TrackedCommand) {
    if (nudgedItems.has(cmd.itemId)) return;
    if (activeCommands.get(cmd.itemId) !== cmd) return;
    yield* stopCommandFiber(cmd);

    const fiber = yield* Effect.gen(function* () {
      while (activeCommands.get(cmd.itemId) === cmd && !nudgedItems.has(cmd.itemId)) {
        const promptBeforeSleep = cmd.detectedPrompt;
        const mode = promptBeforeSleep !== undefined ? "prompt" : "silent";
        const windowMillis = mode === "prompt" ? promptSilenceMillis : silentCommandMillis;
        cmd.sleepingMode = mode;

        const now = yield* Clock.currentTimeMillis;
        if (hasOpenRuntimeRequests(cmd.threadId)) {
          yield* Effect.sleep(Duration.millis(windowMillis));
          continue;
        }

        const lastActivity = Math.max(
          cmd.lastActivityAtMillis,
          threadLastActivityAtMillis.get(cmd.threadId) ?? 0,
        );
        const remaining = lastActivity + windowMillis - now;
        if (remaining > 0) {
          yield* Effect.sleep(Duration.millis(remaining));
          continue;
        }

        const latestPrompt = cmd.detectedPrompt;
        if (mode === "prompt" && latestPrompt === undefined) {
          // Prompt cleared before the short window elapsed; switch to the normal silent window.
          continue;
        }

        // Release fiber handle before invoking callback so a terminal event during steer
        // does not interrupt the steer callback itself.
        cmd.fiber = undefined;
        cmd.sleepingMode = undefined;
        rememberNudgedItem(cmd.itemId);

        const stall: CommandStallEvent =
          latestPrompt !== undefined
            ? {
                threadId: cmd.threadId,
                runId: cmd.runId,
                providerThreadId: cmd.providerThreadId,
                providerTurnId: cmd.providerTurnId,
                itemId: cmd.itemId,
                command: cmd.command,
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
                command: cmd.command,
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
    nowMillis: number,
  ) {
    const requestIds: Array<RuntimeRequestId> = [];
    for (const [requestId, meta] of requestMetaById.entries()) {
      if (meta.providerTurnId === providerTurnId) requestIds.push(requestId);
    }
    for (const requestId of requestIds) {
      clearOpenRequest(requestId, nowMillis);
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
    nowMillis: number,
  ) {
    recordThreadActivity(event.threadId, nowMillis);
    const nextTail = appendCommandOutputTail(outputTails.get(event.itemId) ?? "", event.chunk);
    rememberOutputTail(event.itemId, nextTail);

    const cmd = activeCommands.get(event.itemId);
    if (cmd === undefined) return;
    cmd.lastActivityAtMillis = nowMillis;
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
    const nowMillis = yield* Clock.currentTimeMillis;

    if (event.type === "command_output.delta") {
      yield* observeCommandOutput(event, nowMillis);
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
        clearOpenRequest(request.id, nowMillis);
      }
      return;
    }

    if (event.type === "provider_turn.updated") {
      if (event.providerTurn.status !== "running") {
        yield* settleTurn(event.providerTurn.id, nowMillis);
      }
      return;
    }

    if (event.type === "turn.terminal") {
      yield* settleTurn(event.providerTurnId, nowMillis);
      return;
    }

    if (event.type === "message.updated") {
      recordThreadActivity(event.message.threadId, nowMillis);
      return;
    }
    if (event.type === "node.updated") {
      recordThreadActivity(event.node.threadId, nowMillis);
      return;
    }
    if (event.type === "plan.updated") {
      recordThreadActivity(event.plan.threadId, nowMillis);
      return;
    }

    if (event.type !== "turn_item.updated") return;
    const item = event.turnItem;
    if (item.type !== "command_execution") {
      recordThreadActivity(item.threadId, nowMillis);
      return;
    }

    if (item.monitor === true || !isOrchestrationV2WorkActive(item.status)) {
      recordThreadActivity(item.threadId, nowMillis);
      yield* removeCommand(item.id);
      return;
    }

    if (item.providerThreadId === null || item.providerTurnId === null) {
      recordThreadActivity(item.threadId, nowMillis);
      return;
    }

    const existing = activeCommands.get(item.id);
    if (existing === undefined) {
      recordThreadActivity(item.threadId, nowMillis);
      const initialTail =
        item.output !== undefined
          ? appendCommandOutputTail("", item.output)
          : (outputTails.get(item.id) ?? "");
      if (initialTail.length > 0) {
        rememberOutputTail(item.id, initialTail);
      }
      const tracked: TrackedCommand = {
        itemId: item.id,
        threadId: item.threadId,
        runId: item.runId,
        providerThreadId: item.providerThreadId,
        providerTurnId: item.providerTurnId,
        command: item.input,
        lastStatus: item.status,
        lastSnapshotOutput: item.output,
        lastActivityAtMillis: nowMillis,
        detectedPrompt: detectInteractivePrompt(initialTail),
        sleepingMode: undefined,
        fiber: undefined,
      };
      activeCommands.set(item.id, tracked);
      yield* armCommand(tracked);
      return;
    }

    const outputChanged = item.output !== undefined && item.output !== existing.lastSnapshotOutput;
    const stateChanged =
      item.status !== existing.lastStatus || item.input !== existing.command || outputChanged;
    existing.runId = item.runId ?? existing.runId;
    existing.providerThreadId = item.providerThreadId;
    existing.providerTurnId = item.providerTurnId;
    existing.command = item.input;
    existing.lastStatus = item.status;

    if (outputChanged && item.output !== undefined) {
      existing.lastSnapshotOutput = item.output;
      const nextTail = appendCommandOutputTail("", item.output);
      rememberOutputTail(item.id, nextTail);
      const prevPrompt = existing.detectedPrompt;
      existing.detectedPrompt = detectInteractivePrompt(nextTail);
      if (
        prevPrompt === undefined &&
        existing.detectedPrompt !== undefined &&
        existing.sleepingMode === "silent"
      ) {
        existing.lastActivityAtMillis = nowMillis;
        recordThreadActivity(item.threadId, nowMillis);
        yield* armCommand(existing);
        return;
      }
    }

    if (stateChanged) {
      existing.lastActivityAtMillis = nowMillis;
      recordThreadActivity(item.threadId, nowMillis);
    }
  });

  const stopAll = Effect.gen(function* () {
    for (const itemId of Array.from(activeCommands.keys())) {
      yield* removeCommand(itemId);
    }
    openRequestsByThread.clear();
    requestMetaById.clear();
  });

  return {
    observeEvent,
    stopAll,
  };
}
