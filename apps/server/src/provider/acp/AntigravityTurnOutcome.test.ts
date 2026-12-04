import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import type * as EffectAcpSchema from "effect-acp/compat";
import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts";

import { watchAntigravityPromptOutcome } from "./AntigravityTurnOutcome.ts";

const USER_INPUT = 14;
const PLANNER_RESPONSE = 15;
const TOOL = 8;
const ERROR_MESSAGE = 17;

// Error-step payloads trimmed from Antigravity 1.4.5 against a local Gemini endpoint.
const errorPayload = (error: string) =>
  Buffer.concat([
    Buffer.from([0x0a, 0x24]),
    Buffer.from(
      `Agent execution terminated due to error.\u0012agent executor error: ${error}: ${error}\n(1) attached stack trace\n  -- stack trace:`,
    ),
  ]);
// An unparsable reset timestamp must not hide the reset delay, nor a retry delay outrank it.
const QUOTA_ERROR = errorPayload(
  "Error 429, Message: Quota exhausted for test model., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:42s] map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:googleapis.com metadata:map[quotaResetDelay:3600s quotaResetTimeStamp:soon] reason:QUOTA_EXHAUSTED]]",
);
const RATE_LIMIT_ERROR = errorPayload(
  "Error 429, Message: Resource has been exhausted (e.g. check quota)., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:cloudcode-pa.googleapis.com reason:RATE_LIMIT_EXCEEDED] map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:42s]]",
);
const RETIRED_QUOTA_ERROR = errorPayload(
  "Error 429, Message: Quota exhausted for test model., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:googleapis.com metadata:map[quotaResetDelay:3600s quotaResetTimeStamp:2026-11-09T01:05:00Z] reason:QUOTA_EXHAUSTED]]",
);
const INVALID_ARGUMENT_ERROR = errorPayload(
  "Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
);
// 79-byte protobuf string length prefix (0x4f = 'O') matches the real Antigravity 1.5 step bytes.
const LOCATION_UNSUPPORTED_ERROR = Buffer.concat([
  Buffer.from([0x12, 0x4f]),
  Buffer.from(
    'FAILED_PRECONDITION (code 400): User location is not supported for the API use.\u001a\u0080\u0001HTTP 400 Bad Request\n\n{"error":{"code":400,"message":"User location is not supported for the API use.","status":"FAILED_PRECONDITION"}}',
  ),
]);
const OTHER_PRECONDITION_ERROR = Buffer.concat([
  Buffer.from([0x12, 0x3b]),
  Buffer.from(
    'FAILED_PRECONDITION (code 400): Billing account is not active.\u001a\u0080\u0001HTTP 400 Bad Request\n\n{"error":{"code":400,"message":"Billing account is not active.","status":"FAILED_PRECONDITION"}}',
  ),
]);
const TOS_SUSPENSION_ERROR = errorPayload(
  "PERMISSION_DENIED (code 403): Antigravity access is disabled in this account due to a violation of Google's Terms of Service.",
);
const RAW_JSON_TOS_SUSPENSION_ERROR = errorPayload(
  `HTTP 403 Forbidden\n\n${JSON.stringify({
    error: {
      code: 403,
      status: "PERMISSION_DENIED",
      message: "This account has been suspended for a violation of Terms of Service.",
    },
  })}`,
);
// The harness renders a gateway failure with its HTTP status line in place of a gRPC status.
const BAD_GATEWAY_ERROR = Buffer.concat([
  errorPayload(
    "Error 502, Message: Bad Gateway: Failed to connect to backend API, Status: 502 Bad Gateway, Details: []",
  ),
  Buffer.from("\nThe model is currently unreachable."),
]);
const UNAVAILABLE_ERROR = Buffer.concat([
  Buffer.from([0x12, 0x3b]),
  Buffer.from(
    'UNAVAILABLE (code 503): The service is currently unavailable.\u001a\u0080\u0001HTTP 503 Service Unavailable\n\n{"error":{"code":503,"message":"The service is currently unavailable.","status":"UNAVAILABLE"}}',
  ),
]);
const VERIFICATION_URL =
  "https://accounts.google.com/v3/signin/continue?plt=fixture&flowName=GlifWebSignIn";
const CLASSIC_VERIFICATION_URL =
  "https://accounts.google.com/signin/continue?sarp=1&scc=1&plt=fixture&flowName=GlifWebSignIn";
const verificationError = (url: string | undefined, compact = false) => {
  const response = {
    error: {
      code: 403,
      details: [
        { "@type": "type.googleapis.com/google.rpc.Help", links: [] },
        {
          "@type": "type.googleapis.com/google.rpc.ErrorInfo",
          domain: "cloudcode-pa.googleapis.com",
          metadata: { validation_url: url },
          reason: "VALIDATION_REQUIRED",
        },
      ],
      message: "Verify your account to continue.",
      status: "PERMISSION_DENIED",
    },
  };
  const body = compact ? JSON.stringify(response) : JSON.stringify(response, null, 2);
  return errorPayload(
    `Verification Required\u0012PERMISSION_DENIED (code 403): Verify your account to continue.\u001aHTTP 403 Forbidden\n\n${body}\n`,
  );
};
// Vertex Claude rejects a resumed history whose saved thinking block lost its signature.
const MISSING_SIGNATURE_ERROR = errorPayload(
  'Error 400, Message: {"type":"error","error":{"type":"invalid_request_error","message":"messages.1.content.0.thinking.signature: Field required"},"request_id":"req_vrtx_test"}, Status: INVALID_ARGUMENT, Details: []',
);
const INVALID_SIGNATURE_ERROR = errorPayload(
  'Error 400, Message: {"type":"error","error":{"type":"invalid_request_error","message":"messages.3.content.0: Invalid `signature` in `thinking` block"}}, Status: INVALID_ARGUMENT, Details: []',
);
const NOT_FOUND_ERROR = errorPayload(
  "Error 404, Message: Requested entity was not found., Status: NOT_FOUND, Details: []",
);
// Antigravity 1.5 with a Google account writes "STATUS (code NNN): message", then the HTTP body.
const STATUS_NOT_FOUND_ERROR = Buffer.concat([
  Buffer.from([0x12, 0x37]),
  Buffer.from(
    'NOT_FOUND (code 404): Requested entity was not found.\u001a\u0080\u0001HTTP 404 Not Found\n\n{"error":{"code":404,"message":"Requested entity was not found.","status":"NOT_FOUND"}}',
  ),
]);
// Antigravity 1.5 states the quota reset only as a Go duration in its message.
const STATUS_QUOTA_ERROR = Buffer.concat([
  Buffer.from([0x12, 0x6e]),
  Buffer.from(
    "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4m42s.",
  ),
]);
// Antigravity 1.5 can attach the quota details only as the HTTP JSON body, pretty-printed or compact.
const jsonQuotaError = (metadata: Record<string, string>, compact = false) => {
  const response = {
    error: {
      code: 429,
      details: [
        {
          "@type": "type.googleapis.com/google.rpc.ErrorInfo",
          domain: "cloudcode-pa.googleapis.com",
          metadata,
          reason: "QUOTA_EXHAUSTED",
        },
        { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "42s" },
      ],
      message: "Quota exhausted for test model.",
      status: "RESOURCE_EXHAUSTED",
    },
  };
  const body = compact ? JSON.stringify(response) : JSON.stringify(response, null, 2);
  return errorPayload(
    `RESOURCE_EXHAUSTED (code 429): Quota exhausted for test model.\u001aHTTP 429 Too Many Requests\n\n${body}\n`,
  );
};
// The model's reply quoting the agent's quota notice is an ordinary planner response.
const QUOTED_NOTICE = Buffer.from(
  "Usage Limit Reached\n\nYou have reached your current quota for this period. Your limit will reset in 1 hour.",
);
const reusable = (failure: OrchestrationV2ProviderFailure) =>
  ({ failure, threadDisposition: "reusable" }) as const;

describe("watchAntigravityPromptOutcome", () => {
  it.effect("fails only turns whose own steps end in an upstream error", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fs.makeTempDirectoryScoped();
      const sessionId = "e6aba774-5472-4277-b6ee-27b2e05570a7";
      const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
      yield* fs.makeDirectory(conversations, { recursive: true });
      let nextIndex = 0;
      const appendSteps = (steps: ReadonlyArray<readonly [number, Uint8Array]>) => {
        const database = new NodeSqlite.DatabaseSync(path.join(conversations, `${sessionId}.db`));
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)",
          );
          const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?)");
          for (const [type, payload] of steps) insert.run(nextIndex++, type, payload);
        } finally {
          database.close();
        }
      };
      const turn = (
        steps: ReadonlyArray<readonly [number, Uint8Array]>,
        result: EffectAcpSchema.PromptResponse = { stopReason: "end_turn" },
        options?: { readonly retired?: boolean },
        watchOptions?: { readonly allowSessionHistoryForNotFound?: boolean },
      ) =>
        Effect.gen(function* () {
          const check = yield* watchAntigravityPromptOutcome(
            profileDirectory,
            sessionId,
            watchOptions,
          );
          appendSteps(steps);
          return yield* check(result, options);
        });
      const input = Buffer.from("Run the fixture.");
      const reply = Buffer.from("FIXTURE_OK");

      // The first prompt creates the session log.
      assert.isUndefined(
        yield* turn([
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
        ]),
      );
      for (const payload of [TOS_SUSPENSION_ERROR, RAW_JSON_TOS_SUSPENSION_ERROR]) {
        assert.deepEqual(
          yield* turn([
            [USER_INPUT, input],
            [ERROR_MESSAGE, payload],
          ]),
          reusable({
            class: "permission_error",
            message:
              "Google has restricted Antigravity access on this account (Terms of Service). Automatic retries are disabled; review Google's Antigravity account status or submit an appeal before retrying.",
            code: "TOS_VIOLATION",
            retryable: false,
          }),
        );
      }
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, QUOTA_ERROR],
        ]),
        reusable({
          class: "usage_limit",
          message: "You have reached your Antigravity quota for this period.",
          code: "RESOURCE_EXHAUSTED",
          retryable: true,
          resetAt: "1970-01-01T01:00:00.000Z",
        }),
      );
      assert.deepInclude(
        (yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, STATUS_QUOTA_ERROR],
        ]))?.failure,
        { class: "usage_limit", resetAt: "1970-01-01T00:04:42.000Z" },
      );
      for (const compact of [false, true]) {
        assert.deepEqual(
          yield* turn([
            [USER_INPUT, input],
            [
              ERROR_MESSAGE,
              jsonQuotaError(
                { quotaResetDelay: "3600s", quotaResetTimeStamp: "2026-11-09T01:05:00Z" },
                compact,
              ),
            ],
          ]),
          reusable({
            class: "usage_limit",
            message: "You have reached your Antigravity quota for this period.",
            code: "RESOURCE_EXHAUSTED",
            retryable: true,
            resetAt: "2026-11-09T01:05:00.000Z",
          }),
        );
        // The quota reset delay outranks the retry delay here too.
        assert.equal(
          (yield* turn([
            [USER_INPUT, input],
            [ERROR_MESSAGE, jsonQuotaError({ quotaResetDelay: "3600s" }, compact)],
          ]))?.failure.resetAt,
          "1970-01-01T01:00:00.000Z",
        );
        assert.equal(
          (yield* turn([
            [USER_INPUT, input],
            [ERROR_MESSAGE, jsonQuotaError({}, compact)],
          ]))?.failure.resetAt,
          "1970-01-01T00:00:42.000Z",
        );
      }
      // The earlier error step is outside this turn.
      assert.isUndefined(
        yield* turn(
          [
            [USER_INPUT, input],
            [PLANNER_RESPONSE, QUOTED_NOTICE],
          ],
          {
            stopReason: "end_turn",
            usage: { inputTokens: 42, outputTokens: 3, totalTokens: 54 },
          },
        ),
      );
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, RATE_LIMIT_ERROR],
        ]),
        reusable({
          class: "usage_limit",
          message: "Resource has been exhausted (e.g. check quota).",
          code: "RESOURCE_EXHAUSTED",
          retryable: true,
          resetAt: "1970-01-01T00:00:42.000Z",
        }),
      );
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, INVALID_ARGUMENT_ERROR],
        ]),
        reusable({
          class: "provider_error",
          message: "Request contains an invalid argument.",
          code: "INVALID_ARGUMENT",
          retryable: false,
        }),
      );
      const badGatewayOutcome = yield* turn([
        [USER_INPUT, input],
        [ERROR_MESSAGE, BAD_GATEWAY_ERROR],
      ]);
      assert.deepInclude(badGatewayOutcome?.failure, {
        class: "provider_error",
        message: "Bad Gateway: Failed to connect to backend API",
        retryable: true,
      });
      assert.equal(badGatewayOutcome?.resumeWith, "continue");
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, UNAVAILABLE_ERROR],
        ]),
        {
          ...reusable({
            class: "provider_error",
            message: "The service is currently unavailable.",
            code: "UNAVAILABLE",
            retryable: true,
          }),
          resumeWith: "continue",
        },
      );
      // A prompt the watchdog retired keeps an absolute reset time but drops a relative one.
      assert.deepEqual(
        (yield* turn(
          [
            [USER_INPUT, input],
            [ERROR_MESSAGE, RATE_LIMIT_ERROR],
          ],
          undefined,
          { retired: true },
        ))?.failure.resetAt,
        undefined,
      );
      assert.equal(
        (yield* turn(
          [
            [USER_INPUT, input],
            [ERROR_MESSAGE, RETIRED_QUOTA_ERROR],
          ],
          undefined,
          { retired: true },
        ))?.failure.resetAt,
        "2026-11-09T01:05:00.000Z",
      );
      // A 404 after the turn already reached the model is a transient edge error, not a bad model.
      for (const error of [NOT_FOUND_ERROR, STATUS_NOT_FOUND_ERROR]) {
        assert.deepEqual(
          yield* turn([
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
            [TOOL, reply],
            [ERROR_MESSAGE, error],
          ]),
          {
            ...reusable({
              class: "provider_error",
              message: "Requested entity was not found.",
              code: "NOT_FOUND",
              retryable: true,
            }),
            resumeWith: "continue",
          },
        );
      }
      // A 404 right after a mid-turn steer or follow-up prompt on the same model is still
      // transient when the session already reached the model earlier.
      for (const error of [NOT_FOUND_ERROR, STATUS_NOT_FOUND_ERROR]) {
        assert.deepEqual(
          yield* turn(
            [
              [USER_INPUT, input],
              [ERROR_MESSAGE, error],
            ],
            undefined,
            undefined,
            { allowSessionHistoryForNotFound: true },
          ),
          {
            ...reusable({
              class: "provider_error",
              message: "Requested entity was not found.",
              code: "NOT_FOUND",
              retryable: true,
            }),
            resumeWith: "continue",
          },
        );
      }
      // A 404 before the model answered (e.g. after switching models) is unknown or unentitled.
      const unconfirmedNotFound = yield* turn([
        [USER_INPUT, input],
        [ERROR_MESSAGE, STATUS_NOT_FOUND_ERROR],
      ]);
      assert.equal(unconfirmedNotFound?.failure.retryable, false);
      assert.isUndefined(unconfirmedNotFound?.resumeWith);
      // Even with allowSessionHistoryForNotFound, a brand-new session with no prior planner
      // response still fails fast on 404.
      const freshSessionId = "b8b4be41-3d21-4e65-952e-6d8d4c55b001";
      const freshCheck = yield* watchAntigravityPromptOutcome(profileDirectory, freshSessionId, {
        allowSessionHistoryForNotFound: true,
      });
      const freshDatabase = new NodeSqlite.DatabaseSync(
        path.join(conversations, `${freshSessionId}.db`),
      );
      try {
        freshDatabase.exec(
          "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)",
        );
        const insert = freshDatabase.prepare("INSERT INTO steps VALUES (?, ?, ?)");
        insert.run(0, USER_INPUT, input);
        insert.run(1, ERROR_MESSAGE, STATUS_NOT_FOUND_ERROR);
      } finally {
        freshDatabase.close();
      }
      const freshNotFound = yield* freshCheck({ stopReason: "end_turn" });
      assert.equal(freshNotFound?.failure.retryable, false);
      assert.isUndefined(freshNotFound?.resumeWith);
      // A prompt-steer reads its own final step, but the model answering earlier in the turn counts.
      const steered = (
        beforeSteer: ReadonlyArray<readonly [number, Uint8Array]>,
        afterSteer: ReadonlyArray<readonly [number, Uint8Array]>,
      ) =>
        Effect.gen(function* () {
          const turnStart = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
          appendSteps(beforeSteer);
          const check = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId, {
            turnStart,
          });
          appendSteps(afterSteer);
          return yield* check({ stopReason: "end_turn" });
        });
      assert.deepEqual(
        yield* steered(
          [
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
          ],
          [
            [USER_INPUT, input],
            [ERROR_MESSAGE, NOT_FOUND_ERROR],
          ],
        ),
        {
          ...reusable({
            class: "provider_error",
            message: "Requested entity was not found.",
            code: "NOT_FOUND",
            retryable: true,
          }),
          resumeWith: "continue",
        },
      );
      assert.equal(
        (yield* steered(
          [[USER_INPUT, input]],
          [
            [USER_INPUT, input],
            [ERROR_MESSAGE, NOT_FOUND_ERROR],
          ],
        ))?.failure.retryable,
        false,
      );
      const errorBeforeSteer = [
        [USER_INPUT, input],
        [PLANNER_RESPONSE, reply],
        [ERROR_MESSAGE, NOT_FOUND_ERROR],
      ] as const;
      assert.isUndefined(
        yield* steered(errorBeforeSteer, [
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
        ]),
      );
      assert.isUndefined(yield* steered(errorBeforeSteer, []));
      // Google account verification errors surface the verified continuation link on both
      // pretty-printed and compact HTTP bodies, while rejecting untrusted or malformed URLs.
      for (const [url, compact, accepted] of [
        [VERIFICATION_URL, false, true],
        [CLASSIC_VERIFICATION_URL, true, true],
        [undefined, false, false],
        [
          "https://accounts.google.com.example.invalid/v3/signin/continue?plt=fixture",
          false,
          false,
        ],
        ["https://accounts.google.com/v3/signin/continue?plt=fixture\u0007", false, false],
      ] as const) {
        assert.deepEqual(
          yield* turn([
            [USER_INPUT, input],
            [ERROR_MESSAGE, verificationError(url, compact)],
          ]),
          reusable({
            class: "permission_error",
            message: "Verify your Google account, then retry this turn.",
            code: "VALIDATION_REQUIRED",
            retryable: false,
            ...(accepted && url !== undefined ? { verificationUrl: url } : {}),
          }),
        );
      }
      assert.isUndefined(yield* turn([[PLANNER_RESPONSE, verificationError(VERIFICATION_URL)]]));
      // A saved thinking block without a valid signature fails every later prompt.
      for (const error of [MISSING_SIGNATURE_ERROR, INVALID_SIGNATURE_ERROR]) {
        const outcome = yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, error],
        ]);
        assert.equal(outcome?.failure.code, "INVALID_THINKING_SIGNATURE");
        assert.equal(outcome?.threadDisposition, "broken");
      }
      // A completed tool keeps its usage, and the turn still fails.
      assert.equal(
        (yield* turn(
          [
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
            [TOOL, reply],
            [ERROR_MESSAGE, QUOTA_ERROR],
          ],
          {
            stopReason: "end_turn",
            usage: { inputTokens: 40, outputTokens: 5, totalTokens: 45 },
          },
        ))?.failure.class,
        "usage_limit",
      );
      assert.isUndefined(
        yield* turn([
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
        ]),
      );
      // The agent maps the SDK's QUOTA_EXHAUSTED stop reason to `refusal`.
      assert.deepEqual(
        yield* turn([], { stopReason: "refusal" }),
        reusable({
          class: "usage_limit",
          message: "You have reached your Antigravity quota for this period.",
          code: "QUOTA_EXHAUSTED",
          retryable: true,
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reads only this session's own unlinked log, and keeps a typed refusal", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fs.makeTempDirectoryScoped();
      const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
      yield* fs.makeDirectory(conversations, { recursive: true });
      const own = "e6aba774-5472-4277-b6ee-27b2e05570a7";
      const peer = "0d9c2b4e-1111-4222-8333-944455556666";
      const append = (sessionId: string, type: number, payload: Uint8Array) => {
        const database = new NodeSqlite.DatabaseSync(path.join(conversations, `${sessionId}.db`));
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)",
          );
          database
            .prepare("INSERT INTO steps (step_type, step_payload) VALUES (?, ?)")
            .run(type, payload);
        } finally {
          database.close();
        }
      };

      // own.db links to a peer session; the peer's new error step is not this turn's.
      append(peer, USER_INPUT, Buffer.from("peer"));
      yield* fs.symlink(
        path.join(conversations, `${peer}.db`),
        path.join(conversations, `${own}.db`),
      );
      const linked = yield* watchAntigravityPromptOutcome(profileDirectory, own);
      append(peer, ERROR_MESSAGE, QUOTA_ERROR);
      assert.isUndefined(yield* linked({ stopReason: "end_turn" }));
      assert.equal((yield* linked({ stopReason: "refusal" }))?.failure.class, "usage_limit");

      // An unreadable log gives no evidence, but the agent's typed refusal still fails the turn.
      yield* fs.remove(path.join(conversations, `${own}.db`));
      yield* fs.writeFileString(path.join(conversations, `${own}.db`), "not a database");
      const corrupt = yield* watchAntigravityPromptOutcome(profileDirectory, own);
      assert.isUndefined(yield* corrupt({ stopReason: "end_turn" }));
      assert.deepEqual(
        yield* corrupt({ stopReason: "refusal" }),
        reusable({
          class: "usage_limit",
          message: "You have reached your Antigravity quota for this period.",
          code: "QUOTA_EXHAUSTED",
          retryable: true,
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "retries transient location 400 once after recent profile success and backs off when blocked",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped();
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(conversations, { recursive: true });
        const append = (sessionId: string, steps: ReadonlyArray<readonly [number, Uint8Array]>) => {
          const database = new NodeSqlite.DatabaseSync(path.join(conversations, `${sessionId}.db`));
          try {
            database.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)",
            );
            const insert = database.prepare(
              "INSERT INTO steps (step_type, step_payload) VALUES (?, ?)",
            );
            for (const [type, payload] of steps) insert.run(type, payload);
          } finally {
            database.close();
          }
        };
        const input = Buffer.from("Run webhook patrol.");
        const reply = Buffer.from("PR reviewed.");

        // Never-connected profile: location 400 fails fast without retrying.
        const coldCheck = yield* watchAntigravityPromptOutcome(profileDirectory, "session-cold");
        append("session-cold", [
          [USER_INPUT, input],
          [ERROR_MESSAGE, LOCATION_UNSUPPORTED_ERROR],
        ]);
        assert.deepEqual(
          yield* coldCheck({ stopReason: "end_turn" }),
          reusable({
            class: "provider_error",
            message: "User location is not supported for the API use.",
            code: "FAILED_PRECONDITION",
            retryable: false,
          }),
        );

        // Once any turn on this profile reaches the model, a fresh session hitting location 400
        // gets one delayed retry (8s) instead of immediately failing.
        const warmCheck = yield* watchAntigravityPromptOutcome(profileDirectory, "session-warm");
        append("session-warm", [
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
        ]);
        assert.isUndefined(yield* warmCheck({ stopReason: "end_turn" }));

        // Non-location 400 FAILED_PRECONDITION still never retries.
        const otherCheck = yield* watchAntigravityPromptOutcome(profileDirectory, "session-other");
        append("session-other", [
          [USER_INPUT, input],
          [ERROR_MESSAGE, OTHER_PRECONDITION_ERROR],
        ]);
        assert.deepEqual(
          yield* otherCheck({ stopReason: "end_turn" }),
          reusable({
            class: "provider_error",
            message: "Billing account is not active.",
            code: "FAILED_PRECONDITION",
            retryable: false,
          }),
        );

        const freshCheck = yield* watchAntigravityPromptOutcome(profileDirectory, "session-fresh");
        append("session-fresh", [
          [USER_INPUT, input],
          [ERROR_MESSAGE, LOCATION_UNSUPPORTED_ERROR],
        ]);
        assert.deepEqual(yield* freshCheck({ stopReason: "end_turn" }), {
          ...reusable({
            class: "provider_error",
            message: "User location is not supported for the API use.",
            code: "FAILED_PRECONDITION",
            retryable: true,
          }),
          resumeWith: "continue",
          maxResumeAttempts: 1,
          resumeDelayMs: 8_000,
          resumeAttemptKey: "antigravity_location_400",
        });

        // A normal mid-turn steer (turnStart set, not an outcome-resume retry) still gets one
        // retry and does not mark the profile blocked.
        const steerCheck = yield* watchAntigravityPromptOutcome(profileDirectory, "session-warm", {
          turnStart: warmCheck,
        });
        append("session-warm", [
          [USER_INPUT, Buffer.from("steer follow-up")],
          [ERROR_MESSAGE, LOCATION_UNSUPPORTED_ERROR],
        ]);
        assert.deepEqual(yield* steerCheck({ stopReason: "end_turn" }), {
          ...reusable({
            class: "provider_error",
            message: "User location is not supported for the API use.",
            code: "FAILED_PRECONDITION",
            retryable: true,
          }),
          resumeWith: "continue",
          maxResumeAttempts: 1,
          resumeDelayMs: 8_000,
          resumeAttemptKey: "antigravity_location_400",
        });

        // A retry triggered by an unrelated 500 that hits its FIRST location 400 still gets its
        // one location retry and does not block the profile.
        const mixed500ThenLocationCheck = yield* watchAntigravityPromptOutcome(
          profileDirectory,
          "session-warm",
          {
            turnStart: warmCheck,
            isOutcomeResume: true,
            previousOutcomeFailure: { code: "INTERNAL", message: "Internal error." },
          },
        );
        append("session-warm", [
          [USER_INPUT, Buffer.from("continue")],
          [ERROR_MESSAGE, LOCATION_UNSUPPORTED_ERROR],
        ]);
        assert.deepEqual(yield* mixed500ThenLocationCheck({ stopReason: "end_turn" }), {
          ...reusable({
            class: "provider_error",
            message: "User location is not supported for the API use.",
            code: "FAILED_PRECONDITION",
            retryable: true,
          }),
          resumeWith: "continue",
          maxResumeAttempts: 1,
          resumeDelayMs: 8_000,
          resumeAttemptKey: "antigravity_location_400",
        });

        // A retired check never sets retryable=true and never mutates profile block state.
        const retiredCheck = yield* watchAntigravityPromptOutcome(
          profileDirectory,
          "session-warm",
          {
            turnStart: freshCheck,
            isOutcomeResume: true,
            previousOutcomeFailure: {
              code: "FAILED_PRECONDITION",
              message: "User location is not supported for the API use.",
            },
          },
        );
        append("session-warm", [
          [USER_INPUT, Buffer.from("continue")],
          [ERROR_MESSAGE, LOCATION_UNSUPPORTED_ERROR],
        ]);
        assert.equal(
          (yield* retiredCheck({ stopReason: "end_turn" }, { retired: true }))?.failure.retryable,
          false,
        );

        // Start a concurrent slow turn BEFORE the profile becomes blocked.
        const earlierSlowTurn = yield* watchAntigravityPromptOutcome(
          profileDirectory,
          "session-concurrent",
        );
        yield* TestClock.adjust("5 seconds");

        // If the location retry also fails with location 400, stop retrying on this turn and
        // subsequent turns until a newer turn actually reaches the model.
        const retryCheck = yield* watchAntigravityPromptOutcome(profileDirectory, "session-fresh", {
          turnStart: freshCheck,
          isOutcomeResume: true,
          previousOutcomeFailure: {
            code: "FAILED_PRECONDITION",
            message: "User location is not supported for the API use.",
          },
        });
        append("session-fresh", [
          [USER_INPUT, Buffer.from("continue")],
          [ERROR_MESSAGE, LOCATION_UNSUPPORTED_ERROR],
        ]);
        assert.deepEqual(
          yield* retryCheck({ stopReason: "end_turn" }),
          reusable({
            class: "provider_error",
            message: "User location is not supported for the API use.",
            code: "FAILED_PRECONDITION",
            retryable: false,
          }),
        );

        // Out-of-order completion: an older turn that started before the block must NOT clear it.
        yield* TestClock.adjust("1 second");
        append("session-concurrent", [
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
        ]);
        assert.isUndefined(yield* earlierSlowTurn({ stopReason: "end_turn" }));

        const blockedExisting = yield* watchAntigravityPromptOutcome(
          profileDirectory,
          "session-warm",
        );
        append("session-warm", [
          [USER_INPUT, input],
          [ERROR_MESSAGE, LOCATION_UNSUPPORTED_ERROR],
        ]);
        assert.equal(
          (yield* blockedExisting({ stopReason: "end_turn" }))?.failure.retryable,
          false,
        );

        // A newer turn reaching the model clears the blocked state, and after 24h without success
        // the recent-profile window expires.
        const recovered = yield* watchAntigravityPromptOutcome(profileDirectory, "session-warm");
        append("session-warm", [
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
        ]);
        assert.isUndefined(yield* recovered({ stopReason: "end_turn" }));

        yield* TestClock.adjust("25 hours");
        const staleCheck = yield* watchAntigravityPromptOutcome(profileDirectory, "session-stale");
        append("session-stale", [
          [USER_INPUT, input],
          [ERROR_MESSAGE, LOCATION_UNSUPPORTED_ERROR],
        ]);
        assert.equal((yield* staleCheck({ stopReason: "end_turn" }))?.failure.retryable, false);

        // Protobuf 72-byte length varint (0x48 = 'H') immediately before NOT_FOUND normalizes cleanly.
        const varintNotFoundPayload = Buffer.concat([
          Buffer.from([0x12, 0x48]),
          Buffer.from("NOT_FOUND (code 404): Requested entity was not found."),
        ]);
        const varintNotFoundCheck = yield* watchAntigravityPromptOutcome(
          profileDirectory,
          "session-varint-404",
        );
        append("session-varint-404", [
          [USER_INPUT, input],
          [ERROR_MESSAGE, varintNotFoundPayload],
        ]);
        assert.equal(
          (yield* varintNotFoundCheck({ stopReason: "end_turn" }))?.failure.code,
          "NOT_FOUND",
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
