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
      input: overrides.input ?? "brew uninstall --cask charles",
      ...(overrides.output === undefined ? {} : { output: overrides.output }),
      ...(overrides.monitor === undefined ? {} : { monitor: overrides.monitor }),
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    },
  };
}

describe("CommandStallWatchdog", () => {
  it.effect("fires Tier 1 after 15s of silence when an interactive prompt appears via delta", () =>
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
        chunk: "Password:",
      });

      yield* TestClock.adjust("14 seconds");
      assert.equal(stalls.length, 0);

      yield* TestClock.adjust("1 second");
      assert.equal(stalls.length, 1);
      assert.equal(stalls[0]!.reason, "interactive_prompt");
      assert.equal(stalls[0]!.detectedPrompt?.kind, "credential");
      assert.equal(stalls[0]!.detectedPrompt?.promptLine, "Password:");

      const steerMessage = formatCommandStallSteerMessage(stalls[0]!);
      assert.include(steerMessage, "Password:");
      assert.include(steerMessage, "request_secret");

      // Fires at most once per command item, even if the command remains running.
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
      // Output continues past the apparent prompt -> no longer blocked!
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

  it.effect(
    "fires Tier 2 after 3 minutes of total command + thread silence, ignoring identical refresh snapshots",
    () =>
      Effect.gen(function* () {
        const stalls: Array<CommandStallEvent> = [];
        const watchdog = makeCommandStallWatchdog({
          promptSilenceTimeout: Duration.seconds(15),
          silentCommandTimeout: Duration.minutes(3),
          onStall: (stall) => Effect.sync(() => void stalls.push(stall)),
        });

        yield* watchdog.observeEvent(makeCommandEvent({ output: "Running uninstall..." }));
        yield* TestClock.adjust("2 minutes");
        // Identical duplicate snapshot must not reset the stall timer.
        yield* watchdog.observeEvent(makeCommandEvent({ output: "Running uninstall..." }));
        yield* TestClock.adjust("59 seconds");
        assert.equal(stalls.length, 0);

        yield* TestClock.adjust("1 second");
        assert.equal(stalls.length, 1);
        assert.equal(stalls[0]!.reason, "silent_command");

        yield* watchdog.stopAll;
      }),
  );

  it.effect(
    "does not fire while streaming builds emit output, thread stays active, command is a monitor, or runtime request is pending",
    () =>
      Effect.gen(function* () {
        const stalls: Array<CommandStallEvent> = [];
        const watchdog = makeCommandStallWatchdog({
          promptSilenceTimeout: Duration.seconds(15),
          silentCommandTimeout: Duration.minutes(3),
          onStall: (stall) => Effect.sync(() => void stalls.push(stall)),
        });

        // 1. Monitor commands are intentionally long-lived and never nudged.
        yield* watchdog.observeEvent(
          makeCommandEvent({
            id: TurnItemId.make("item-monitor"),
            monitor: true,
            output: "Password:",
          }),
        );
        yield* TestClock.adjust("5 minutes");
        assert.equal(stalls.length, 0);

        // 2. Normal command kept alive by periodic build output (never false-kills long builds).
        yield* watchdog.observeEvent(makeCommandEvent());
        for (let i = 0; i < 4; i += 1) {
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

        // 3. Activity on a DIFFERENT thread does not reset this thread's silence,
        //    but an open pending runtime request on THIS thread pauses the watchdog.
        const requestId = RuntimeRequestId.make("req-approval-1");
        yield* watchdog.observeEvent({
          type: "runtime_request.updated",
          driver: "antigravity",
          threadId: THREAD_ID,
          runtimeRequest: {
            id: requestId,
            nodeId: NodeId.make("node-watchdog"),
            providerTurnId: PROVIDER_TURN_ID,
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "message" },
          },
        });
        yield* TestClock.adjust("10 minutes");
        assert.equal(stalls.length, 0);

        // Resolving the request (even when resolved event omits threadId) resumes a fresh window.
        yield* watchdog.observeEvent({
          type: "runtime_request.updated",
          driver: "antigravity",
          runtimeRequest: {
            id: requestId,
            nodeId: NodeId.make("node-watchdog"),
            providerTurnId: PROVIDER_TURN_ID,
            nativeRequestRef: null,
            kind: "user_input",
            status: "resolved",
            responseCapability: { type: "message" },
          },
        });

        // Unrelated thread activity must not delay firing on THREAD_ID.
        yield* watchdog.observeEvent({
          type: "command_output.delta",
          driver: "antigravity",
          threadId: OTHER_THREAD_ID,
          itemId: TurnItemId.make("other-item"),
          chunk: "noise\n",
        });

        yield* TestClock.adjust("3 minutes");
        assert.equal(stalls.length, 1);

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

      // Second command cancelled by turn.terminal before window elapses.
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
