import {
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import {
  formatCommandStallSteerMessage,
  makeCommandStallWatchdog,
  type CommandStallEvent,
} from "./CommandStallWatchdog.ts";

const THREAD_ID = ThreadId.make("thread-watchdog");
const OTHER_THREAD_ID = ThreadId.make("thread-watchdog-other");
const RUN_ID = RunId.make("run-watchdog");
const PROVIDER_THREAD_ID = ProviderThreadId.make("pt-watchdog");
const PROVIDER_TURN_ID = ProviderTurnId.make("turn-watchdog");
const ITEM_ID = TurnItemId.make("item-cmd-1");

function makeCommandEvent(
  overrides: {
    readonly id?: TurnItemId;
    readonly threadId?: ThreadId;
    readonly status?: "pending" | "running" | "waiting" | "completed" | "failed";
    readonly input?: string;
    readonly output?: string;
    readonly monitor?: boolean;
  } = {},
): ProviderAdapter.ProviderAdapterV2Event {
  const now = DateTime.makeUnsafe("2026-11-30T08:00:00.000Z");
  return {
    type: "turn_item.updated",
    driver: "antigravity",
    turnItem: {
      id: overrides.id ?? ITEM_ID,
      threadId: overrides.threadId ?? THREAD_ID,
      runId: RUN_ID,
      nodeId: NodeId.make("node-watchdog"),
      providerThreadId: PROVIDER_THREAD_ID,
      providerTurnId: PROVIDER_TURN_ID,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      type: "command_execution",
      driver: "antigravity",
      status: overrides.status ?? "running",
      input: overrides.input ?? "curl -H 'Authorization: Bearer secret-123' https://api.internal",
      ...(overrides.output === undefined ? {} : { output: overrides.output }),
      ...(overrides.monitor === undefined ? {} : { monitor: overrides.monitor }),
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    },
  };
}

describe("CommandStallWatchdog", () => {
  it.effect(
    "fires Tier 1 after 15s of silence on interactive prompt without echoing raw argv or terminal text",
    () =>
      Effect.gen(function* () {
        const stalls: Array<CommandStallEvent> = [];
        const watchdog = makeCommandStallWatchdog({
          promptSilenceTimeout: Duration.seconds(15),
          silentCommandTimeout: Duration.minutes(3),
          onStall: (stall) => Effect.sync(() => void stalls.push(stall)),
        });

        yield* watchdog.observeEvent(makeCommandEvent());
        yield* TestClock.adjust("2 seconds");
        assert.equal(stalls.length, 0);

        // Interactive prompt appears mid-command -> transitions to 15s Tier 1 window.
        yield* watchdog.observeEvent({
          type: "command_output.delta",
          driver: "antigravity",
          threadId: THREAD_ID,
          itemId: ITEM_ID,
          chunk: "Password for 'https://private.corp': ",
        });

        yield* TestClock.adjust("14 seconds");
        assert.equal(stalls.length, 0);

        yield* TestClock.adjust("1 second");
        assert.equal(stalls.length, 1);
        assert.equal(stalls[0]!.reason, "interactive_prompt");
        assert.equal(stalls[0]!.detectedPrompt?.kind, "credential");

        const steerMessage = formatCommandStallSteerMessage(stalls[0]!);
        assert.include(steerMessage, "credential");
        assert.include(steerMessage, "request_secret");
        // Must never echo raw argv secrets or untrusted terminal URLs back as user input.
        assert.notInclude(steerMessage, "secret-123");
        assert.notInclude(steerMessage, "private.corp");

        // Confirmation prompts must NOT direct the agent to call request_secret.
        const confirmSteer = formatCommandStallSteerMessage({
          ...stalls[0]!,
          detectedPrompt: { kind: "confirmation", promptLine: "Proceed? [y/N]" },
        });
        assert.notInclude(confirmSteer, "request_secret");

        // Fires at most once per turn, even if the command remains running.
        yield* TestClock.adjust("10 minutes");
        assert.equal(stalls.length, 1);

        yield* watchdog.stopAll;
      }),
  );

  it.effect("disarms Tier 1 if output resumes after a partial line resembling a prompt", () =>
    Effect.gen(function* () {
      const stalls: Array<CommandStallEvent> = [];
      const watchdog = makeCommandStallWatchdog({
        promptSilenceTimeout: Duration.seconds(15),
        silentCommandTimeout: Duration.minutes(3),
        onStall: (stall) => Effect.sync(() => void stalls.push(stall)),
      });

      yield* watchdog.observeEvent(makeCommandEvent());
      yield* watchdog.observeEvent({
        type: "command_output.delta",
        driver: "antigravity",
        threadId: THREAD_ID,
        itemId: ITEM_ID,
        chunk: "Password:",
      });
      yield* TestClock.adjust("5 seconds");
      yield* watchdog.observeEvent({
        type: "command_output.delta",
        driver: "antigravity",
        threadId: THREAD_ID,
        itemId: ITEM_ID,
        chunk: " cached\nCompiling crates...\n",
      });

      yield* TestClock.adjust("30 seconds");
      assert.equal(stalls.length, 0);

      yield* watchdog.stopAll;
    }),
  );

  it.effect("sibling output on the same thread does not postpone Tier 1 prompt detection", () =>
    Effect.gen(function* () {
      const stalls: Array<CommandStallEvent> = [];
      const watchdog = makeCommandStallWatchdog({
        promptSilenceTimeout: Duration.seconds(15),
        silentCommandTimeout: Duration.minutes(3),
        onStall: (stall) => Effect.sync(() => void stalls.push(stall)),
      });

      const siblingId = TurnItemId.make("item-sibling-chatty");
      yield* watchdog.observeEvent(makeCommandEvent({ id: ITEM_ID, output: "Password:" }));
      yield* watchdog.observeEvent(makeCommandEvent({ id: siblingId, input: "tail -f log" }));

      yield* TestClock.adjust("10 seconds");
      yield* watchdog.observeEvent({
        type: "command_output.delta",
        driver: "antigravity",
        threadId: THREAD_ID,
        itemId: siblingId,
        chunk: "tick 1\n",
      });
      yield* TestClock.adjust("5 seconds");

      assert.equal(stalls.length, 1);
      assert.equal(stalls[0]!.itemId, ITEM_ID);
      assert.equal(stalls[0]!.reason, "interactive_prompt");

      yield* watchdog.stopAll;
    }),
  );

  it.effect(
    "handles out-of-order delta before empty snapshot and ignores stale running snapshot after completion",
    () =>
      Effect.gen(function* () {
        const stalls: Array<CommandStallEvent> = [];
        const watchdog = makeCommandStallWatchdog({
          promptSilenceTimeout: Duration.seconds(15),
          silentCommandTimeout: Duration.minutes(3),
          onStall: (stall) => Effect.sync(() => void stalls.push(stall)),
        });

        // 1. Delta arrives before initial snapshot with output: "".
        const earlyId = TurnItemId.make("item-early-delta");
        yield* watchdog.observeEvent({
          type: "command_output.delta",
          driver: "antigravity",
          threadId: THREAD_ID,
          itemId: earlyId,
          chunk: "Password:",
        });
        yield* watchdog.observeEvent(makeCommandEvent({ id: earlyId, output: "" }));
        yield* TestClock.adjust("15 seconds");
        assert.equal(stalls.length, 1);
        assert.equal(stalls[0]!.reason, "interactive_prompt");

        // 2. Settled item cannot be resurrected by a late/replayed running snapshot.
        const doneId = TurnItemId.make("item-already-done");
        yield* watchdog.observeEvent(makeCommandEvent({ id: doneId, status: "completed" }));
        yield* watchdog.observeEvent(
          makeCommandEvent({ id: doneId, status: "running", output: "Password:" }),
        );
        yield* TestClock.adjust("5 minutes");
        assert.equal(stalls.length, 1);

        yield* watchdog.stopAll;
      }),
  );

  it.effect(
    "deduplicates multiple silent commands within the same turn to at most one stall event",
    () =>
      Effect.gen(function* () {
        const stalls: Array<CommandStallEvent> = [];
        const watchdog = makeCommandStallWatchdog({
          promptSilenceTimeout: Duration.seconds(15),
          silentCommandTimeout: Duration.minutes(3),
          onStall: (stall) => Effect.sync(() => void stalls.push(stall)),
        });

        yield* watchdog.observeEvent(makeCommandEvent({ id: TurnItemId.make("item-a") }));
        yield* watchdog.observeEvent(makeCommandEvent({ id: TurnItemId.make("item-b") }));
        yield* TestClock.adjust("3 minutes");
        assert.equal(stalls.length, 1);

        yield* watchdog.stopAll;
      }),
  );

  it.effect(
    "recovers after Codex-style approval resolution when authoritative pending state clears without a resolved adapter event",
    () =>
      Effect.gen(function* () {
        const stalls: Array<CommandStallEvent> = [];
        const pendingRef = yield* Ref.make(true);
        const watchdog = makeCommandStallWatchdog({
          promptSilenceTimeout: Duration.seconds(15),
          silentCommandTimeout: Duration.minutes(3),
          hasPendingUserInteraction: () => Ref.get(pendingRef),
          onStall: (stall) => Effect.sync(() => void stalls.push(stall)),
        });

        // Adapter emits pending request, but (like Codex) never emits a resolved adapter event.
        yield* watchdog.observeEvent({
          type: "runtime_request.updated",
          driver: "codex",
          threadId: THREAD_ID,
          runtimeRequest: {
            id: RuntimeRequestId.make("codex-req-1"),
            nodeId: NodeId.make("node-watchdog"),
            providerTurnId: PROVIDER_TURN_ID,
            nativeRequestRef: null,
            kind: "command",
            status: "pending",
            responseCapability: { type: "message" },
          },
        });
        yield* watchdog.observeEvent(makeCommandEvent({ output: "Password:" }));

        yield* TestClock.adjust("30 seconds");
        assert.equal(stalls.length, 0);

        // User approves via RuntimeRequestService -> authoritative projection clears pending state.
        yield* Ref.set(pendingRef, false);
        // Next poll observes resolution, gives a full fresh 15s window, then fires!
        yield* TestClock.adjust("30 seconds");
        assert.equal(stalls.length, 1);
        assert.equal(stalls[0]!.reason, "interactive_prompt");

        yield* watchdog.stopAll;
      }),
  );

  it.effect(
    "does not fire while streaming builds emit output, command is a monitor, or unrelated thread emits noise",
    () =>
      Effect.gen(function* () {
        const stalls: Array<CommandStallEvent> = [];
        const watchdog = makeCommandStallWatchdog({
          promptSilenceTimeout: Duration.seconds(15),
          silentCommandTimeout: Duration.minutes(3),
          onStall: (stall) => Effect.sync(() => void stalls.push(stall)),
        });

        yield* watchdog.observeEvent(
          makeCommandEvent({
            id: TurnItemId.make("item-monitor"),
            monitor: true,
            output: "Password:",
          }),
        );
        yield* TestClock.adjust("5 minutes");
        assert.equal(stalls.length, 0);

        yield* watchdog.observeEvent(makeCommandEvent({ output: "Running uninstall..." }));
        for (let i = 0; i < 3; i += 1) {
          yield* TestClock.adjust("2 minutes");
          yield* watchdog.observeEvent({
            type: "command_output.delta",
            driver: "antigravity",
            threadId: THREAD_ID,
            itemId: ITEM_ID,
            chunk: `Compiling module ${i}...\n`,
          });
        }
        assert.equal(stalls.length, 0);

        // Identical duplicate snapshot and unrelated thread output must not reset the timer.
        yield* TestClock.adjust("2 minutes");
        yield* watchdog.observeEvent(makeCommandEvent({ output: "Running uninstall..." }));
        yield* watchdog.observeEvent({
          type: "command_output.delta",
          driver: "antigravity",
          threadId: OTHER_THREAD_ID,
          itemId: TurnItemId.make("other-item"),
          chunk: "noise\n",
        });
        yield* TestClock.adjust("1 minute");
        assert.equal(stalls.length, 1);
        assert.equal(stalls[0]!.reason, "silent_command");

        yield* watchdog.stopAll;
      }),
  );

  it.effect("cancels pending timers cleanly when command completes or turn terminates", () =>
    Effect.gen(function* () {
      const stalls: Array<CommandStallEvent> = [];
      const watchdog = makeCommandStallWatchdog({
        promptSilenceTimeout: Duration.seconds(15),
        silentCommandTimeout: Duration.minutes(3),
        onStall: (stall) => Effect.sync(() => void stalls.push(stall)),
      });

      yield* watchdog.observeEvent(makeCommandEvent({ output: "Password:" }));
      yield* TestClock.adjust("10 seconds");
      yield* watchdog.observeEvent(makeCommandEvent({ status: "completed", output: "Done\n" }));
      yield* TestClock.adjust("5 minutes");
      assert.equal(stalls.length, 0);

      const secondId = TurnItemId.make("item-cmd-2");
      yield* watchdog.observeEvent(makeCommandEvent({ id: secondId, output: "Password:" }));
      yield* TestClock.adjust("10 seconds");
      yield* watchdog.observeEvent({
        type: "turn.terminal",
        driver: "antigravity",
        providerThreadId: PROVIDER_THREAD_ID,
        providerTurnId: PROVIDER_TURN_ID,
        runOrdinal: 1 as never,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* TestClock.adjust("5 minutes");
      assert.equal(stalls.length, 0);

      yield* watchdog.stopAll;
    }),
  );
});
