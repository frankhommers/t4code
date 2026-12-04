// @effect-diagnostics nodeBuiltinImport:off -- node:sqlite and lstat read the native session log.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as EffectAcpSchema from "effect-acp/compat";

import { antigravityManagedPath, antigravityProfileRoot } from "./AntigravityProfilePaths.ts";

// CORTEX_STEP_TYPE_ERROR_MESSAGE in the native trajectory.
const ERROR_STEP_TYPE = 17;
// CORTEX_STEP_TYPE_PLANNER_RESPONSE: the model answered within this turn.
const PLANNER_RESPONSE_STEP_TYPE = 15;
// The harness error text leads the payload; a Go stack trace follows it.
const MAX_ERROR_PAYLOAD_BYTES = 16_384;
// The Go harness's rendering of a Google API error, as the agent's api_errors.py reads it.
// Status is a gRPC code, or an HTTP status line such as "502 Bad Gateway". A message
// stops at the next error, so each start scans its own span and the match stays linear.
const API_ERROR =
  /Error (\d{3}), Message: ((?:(?!, Status: |Error \d{3}, Message: ).)+), Status: ([A-Z_]+|\d{3}[^,\n]*)/s;
// Antigravity 1.5 with a Google account writes "STATUS (code NNN): message".
const STATUS_ERROR = /(?<![A-Z_])([A-Z_]+) \(code (\d{3})\): (\P{Cc}+)/u;
// Newer Antigravity builds attach the HTTP JSON body (pretty-printed or compact) to the error step.
const ERROR_JSON_START = /\{\s*"error"\s*:/g;
const decodeVerificationError = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Struct({
        code: Schema.Literal(403),
        status: Schema.Literal("PERMISSION_DENIED"),
        details: Schema.Array(Schema.Unknown),
      }),
    }),
  ),
);
const decodeForbiddenError = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Struct({
        code: Schema.Literal(403),
        status: Schema.optional(Schema.String),
        message: Schema.optional(Schema.String),
      }),
    }),
  ),
);
const decodeVerificationErrorInfo = Schema.decodeUnknownOption(
  Schema.Struct({
    "@type": Schema.Literal("type.googleapis.com/google.rpc.ErrorInfo"),
    domain: Schema.Literal("cloudcode-pa.googleapis.com"),
    reason: Schema.Literal("VALIDATION_REQUIRED"),
    metadata: Schema.optionalKey(
      Schema.NullOr(Schema.Struct({ validation_url: Schema.optionalKey(Schema.Unknown) })),
    ),
  }),
);
// Details arrive as a Go map (`reason:QUOTA_EXHAUSTED`) or as the HTTP JSON body (`"reason": "QUOTA_EXHAUSTED"`).
const QUOTA_EXHAUSTED = /\breason"?\s*:\s*"?QUOTA_EXHAUSTED\b/;
const UNSUPPORTED_LOCATION = /\bUser location is not supported for the API use\b/i;
const KNOWN_GRPC_STATUS_CODES = [
  "FAILED_PRECONDITION",
  "RESOURCE_EXHAUSTED",
  "PERMISSION_DENIED",
  "DEADLINE_EXCEEDED",
  "INVALID_ARGUMENT",
  "UNAUTHENTICATED",
  "UNAVAILABLE",
  "NOT_FOUND",
  "INTERNAL",
  "ABORTED",
] as const;
// A profile that recently reached Google's API is in a supported region; a fresh
// "User location is not supported" 400 is then likely a transient edge GeoIP miss.
const RECENT_PROFILE_SUCCESS_WINDOW_MS = 24 * 60 * 60 * 1_000;
const TRANSIENT_LOCATION_RETRY_DELAY_MS = 8_000;
const TRANSIENT_LOCATION_ATTEMPT_KEY = "antigravity_location_400";
const profileLastReachedModelAtMs = new Map<string, number>();
const profileLocationBlockedAtMs = new Map<string, number>();
const TOS_SUSPENSION =
  /(?:violation of (?:google'?s )?terms of service|terms of service[\s\S]{0,160}(?:disabled|suspended|violation)|antigravity(?: access)? (?:is|has been) disabled in this account|account has been (?:suspended|disabled))/i;
// Claude rejects a saved thinking block without a valid signature. It sits in the native
// history, so every later prompt to that session fails the same way.
const INVALID_THINKING_SIGNATURE =
  /\bmessages\.\d+\.content\.\d+(?:\.thinking\.signature: Field required|: Invalid `signature` in `thinking` block)/;
const RESET_TIMESTAMP = /\bquotaResetTimeStamp"?\s*:\s*"?([^\s\]",}]+)/;
const RESET_DELAY =
  /\bquotaResetDelay"?\s*:\s*"?((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]",}])/;
// google.rpc.RetryInfo, which plain rate limits carry instead of a quota reset.
const RETRY_DELAY =
  /\bretryDelay"?\s*:\s*"?((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]",}])/;
// Antigravity 1.5 may state the reset only in the message: "... Resets in 4m42s.".
const RESETS_IN = /\bResets in ((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?!\w|\.\d)/;
const GO_DURATION_PART = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|h|m|s)/g;
const GO_DURATION_UNIT_MS: Record<string, number> = {
  ns: 1e-6,
  us: 1e-3,
  µs: 1e-3,
  μs: 1e-3,
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
};
const NATIVE_SESSION_ID = /^[\w-]+$/;

interface LastStep {
  readonly type: number;
  readonly payload: Uint8Array | null;
  readonly reachedModel: boolean;
  readonly sessionReachedModel: boolean;
}

export interface WatchAntigravityPromptOutcomeOptions {
  readonly turnStart?: PromptOutcomeCheck;
  readonly isOutcomeResume?: boolean;
  readonly previousOutcomeFailure?: {
    readonly code: string | null;
    readonly message: string;
  };
  readonly onAccountRestricted?: () => Effect.Effect<void>;
  /**
   * True when the prompt kept a model already confirmed on this session (same model as prior
   * turns, or a mid-turn steer / retry after the model responded). False on a fresh model switch
   * so a 404 before that model answers still fails fast as unknown or unentitled.
   */
  readonly allowSessionHistoryForNotFound?: boolean;
}

class AntigravitySessionLogError extends Schema.TaggedError<AntigravitySessionLogError>()(
  "AntigravitySessionLogError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read the Antigravity session log.";
  }
}

const sessionLogError = (cause: unknown) => new AntigravitySessionLogError({ cause });

const readSteps = <A>(file: string, read: (database: NodeSqlite.DatabaseSync) => A) =>
  Effect.try({
    try: () => {
      const database = new NodeSqlite.DatabaseSync(file, { readOnly: true });
      try {
        database.exec("PRAGMA busy_timeout = 100");
        const hasSteps =
          database
            .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'")
            .get() !== undefined;
        return hasSteps ? read(database) : undefined;
      } finally {
        database.close();
      }
    },
    catch: sessionLogError,
  });

const lastStepIndex = (database: NodeSqlite.DatabaseSync) => {
  const index = database.prepare("SELECT max(idx) AS idx FROM steps").get()?.idx;
  return typeof index === "number" ? index : -1;
};

// The final step is the current prompt's own; whether the model answered spans the whole turn.
const lastStepAfter =
  (index: number, turnStartIndex: number) =>
  (database: NodeSqlite.DatabaseSync): LastStep | undefined => {
    const row = database
      .prepare(
        `SELECT step_type AS type, substr(step_payload, 1, ?) AS payload
         FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1`,
      )
      .get(MAX_ERROR_PAYLOAD_BYTES, index);
    if (typeof row?.type !== "number") return undefined;
    const reachedModel =
      database
        .prepare("SELECT 1 FROM steps WHERE idx > ? AND step_type = ? LIMIT 1")
        .get(turnStartIndex, PLANNER_RESPONSE_STEP_TYPE) !== undefined;
    const sessionReachedModel =
      reachedModel ||
      database
        .prepare("SELECT 1 FROM steps WHERE step_type = ? LIMIT 1")
        .get(PLANNER_RESPONSE_STEP_TYPE) !== undefined;
    return {
      type: row.type,
      payload: row.payload instanceof Uint8Array ? row.payload : null,
      reachedModel,
      sessionReachedModel,
    };
  };

function resetAtFrom(text: string, now: DateTime.Utc | undefined): string | undefined {
  // makeProviderFailure drops a timestamp that does not parse, so fall back to the delay.
  const timestamp = RESET_TIMESTAMP.exec(text)?.[1];
  if (timestamp !== undefined && Option.isSome(DateTime.make(timestamp))) return timestamp;
  const delay =
    RESET_DELAY.exec(text)?.[1] ?? RETRY_DELAY.exec(text)?.[1] ?? RESETS_IN.exec(text)?.[1];
  if (delay === undefined || now === undefined) return undefined;
  let delayMs = 0;
  for (const [, amount, unit] of delay.matchAll(GO_DURATION_PART)) {
    delayMs += Number(amount) * (GO_DURATION_UNIT_MS[unit!] ?? 0);
  }
  return delayMs > 0 ? DateTime.formatIso(DateTime.add(now, { milliseconds: delayMs })) : undefined;
}

// Reorders STATUS_ERROR's groups to API_ERROR's: HTTP status, message, status name.
function statusError(text: string) {
  const match = STATUS_ERROR.exec(text);
  return match === null ? null : ([match[0], match[2], match[3], match[1]] as const);
}

function balancedJsonObject(text: string, start: number): string | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return undefined;
}

function verificationErrorInfo(text: string) {
  for (const match of text.matchAll(ERROR_JSON_START)) {
    const json = balancedJsonObject(text, match.index);
    if (json === undefined) continue;
    const response = Option.getOrUndefined(decodeVerificationError(json));
    if (response === undefined) continue;
    for (const detail of response.error.details) {
      const info = Option.getOrUndefined(decodeVerificationErrorInfo(detail));
      if (info !== undefined) return info;
    }
  }
  return undefined;
}

function forbiddenJsonError(text: string) {
  for (const match of text.matchAll(ERROR_JSON_START)) {
    const json = balancedJsonObject(text, match.index);
    if (json === undefined) continue;
    const response = Option.getOrUndefined(decodeForbiddenError(json));
    if (response !== undefined) return response.error;
  }
  return undefined;
}

// Protobuf length varints for 65-90 byte strings (e.g. 72 = 0x48 = 'H', 79 = 0x4f = 'O')
// are uppercase ASCII and can immediately precede gRPC status names in raw step payloads.
function normalizeGrpcStatus(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  for (const code of KNOWN_GRPC_STATUS_CODES) {
    if (raw === code || (raw.length === code.length + 1 && raw.endsWith(code))) {
      return code;
    }
  }
  return raw;
}

function hasRecentProfileSuccess(profileRoot: string, now: DateTime.Utc | undefined): boolean {
  if (now === undefined || profileLocationBlockedAtMs.has(profileRoot)) return false;
  const lastSuccessMs = profileLastReachedModelAtMs.get(profileRoot);
  if (lastSuccessMs === undefined) return false;
  const elapsedMs = DateTime.toEpochMillis(now) - lastSuccessMs;
  if (elapsedMs < 0 || elapsedMs > RECENT_PROFILE_SUCCESS_WINDOW_MS) {
    profileLastReachedModelAtMs.delete(profileRoot);
    return false;
  }
  return true;
}

function isLocationUnsupportedFailure(
  failure: { readonly code: string | null; readonly message: string } | undefined,
): boolean {
  return (
    failure !== undefined &&
    (failure.code === "FAILED_PRECONDITION" || failure.code === null) &&
    UNSUPPORTED_LOCATION.test(failure.message)
  );
}

function turnFailure(
  stopReason: EffectAcpSchema.StopReason,
  step: LastStep | undefined,
  now: DateTime.Utc | undefined,
  allowSessionHistoryForNotFound = false,
  allowTransientLocationRetry = false,
):
  | {
      readonly failure: OrchestrationV2ProviderFailure;
      readonly threadDisposition: "reusable" | "broken";
      readonly resumeWith?: string;
      readonly maxResumeAttempts?: number;
      readonly resumeDelayMs?: number;
      readonly resumeAttemptKey?: string;
    }
  | undefined {
  const errorText =
    step?.type === ERROR_STEP_TYPE
      ? new TextDecoder().decode(step.payload ?? new Uint8Array())
      : undefined;
  // The agent maps only the SDK's QUOTA_EXHAUSTED stop reason to `refusal`.
  if (errorText === undefined && stopReason !== "refusal") return undefined;
  const text = errorText ?? "";
  const apiError = API_ERROR.exec(text) ?? statusError(text);
  const reusable = (failure: OrchestrationV2ProviderFailure) =>
    ({ failure, threadDisposition: "reusable" }) as const;
  const normalizedApiStatus = normalizeGrpcStatus(apiError?.[3]);
  if (stopReason === "refusal" || QUOTA_EXHAUSTED.test(text)) {
    return reusable(
      makeProviderFailure({
        class: "usage_limit",
        message: "You have reached your Antigravity quota for this period.",
        code: normalizedApiStatus ?? "QUOTA_EXHAUSTED",
        retryable: true,
        resetAt: resetAtFrom(text, now) ?? null,
      }),
    );
  }
  if (INVALID_THINKING_SIGNATURE.test(text)) {
    return {
      failure: makeProviderFailure({
        class: "provider_error",
        message:
          "Antigravity's saved conversation can no longer be sent to the model. The next message starts a fresh Antigravity session with this thread's context.",
        code: "INVALID_THINKING_SIGNATURE",
        retryable: true,
      }),
      threadDisposition: "broken",
    };
  }
  const verification = verificationErrorInfo(text);
  if (verification !== undefined) {
    return reusable(
      makeProviderFailure({
        class: "permission_error",
        message: "Verify your Google account, then retry this turn.",
        code: "VALIDATION_REQUIRED",
        retryable: false,
        verificationUrl: verification.metadata?.validation_url,
      }),
    );
  }
  const forbiddenJson = forbiddenJsonError(text);
  const isForbidden =
    apiError?.[1] === "403" ||
    normalizedApiStatus === "PERMISSION_DENIED" ||
    forbiddenJson !== undefined;
  const suspensionText = forbiddenJson?.message ? `${text}\n${forbiddenJson.message}` : text;
  if (
    (isForbidden && TOS_SUSPENSION.test(suspensionText)) ||
    /violation of (?:google'?s )?terms of service|antigravity(?: access)? (?:is|has been) disabled in this account/i.test(
      suspensionText,
    )
  ) {
    return reusable(
      makeProviderFailure({
        class: "permission_error",
        message:
          "Google has restricted Antigravity access on this account (Terms of Service). Automatic retries are disabled; review Google's Antigravity account status or submit an appeal before retrying.",
        code: "TOS_VIOLATION",
        retryable: false,
      }),
    );
  }
  if (apiError === null) {
    return reusable(
      makeProviderFailure({
        class: "provider_error",
        message: "Antigravity stopped this turn because of an error.",
      }),
    );
  }
  const [, httpStatus, message, rawStatus] = apiError;
  const status = normalizeGrpcStatus(rawStatus);
  const rateLimited = httpStatus === "429" || status === "RESOURCE_EXHAUSTED";
  // A 404 before the selected model has ever answered is an unknown or unentitled model;
  // after the turn (or this session on the same model) already reached the model, it is a
  // transient edge error that can resume cleanly.
  const transientNotFound =
    httpStatus === "404" &&
    (step?.reachedModel === true ||
      (allowSessionHistoryForNotFound && step?.sessionReachedModel === true));
  const transientServerError = Number(httpStatus) >= 500;
  const locationUnsupported =
    httpStatus === "400" &&
    (status === undefined || status === "FAILED_PRECONDITION") &&
    UNSUPPORTED_LOCATION.test(message ?? "");
  const transientLocationError = allowTransientLocationRetry && locationUnsupported;
  const failure = makeProviderFailure({
    class: rateLimited ? "usage_limit" : "provider_error",
    message: message!.trim(),
    code: locationUnsupported ? "FAILED_PRECONDITION" : (status ?? null),
    retryable: rateLimited || transientNotFound || transientServerError || transientLocationError,
    resetAt: resetAtFrom(text, now) ?? null,
  });
  if (transientLocationError) {
    return {
      failure,
      threadDisposition: "reusable",
      resumeWith: "continue",
      maxResumeAttempts: 1,
      resumeDelayMs: TRANSIENT_LOCATION_RETRY_DELAY_MS,
      resumeAttemptKey: TRANSIENT_LOCATION_ATTEMPT_KEY,
    };
  }
  return transientNotFound || transientServerError
    ? { failure, threadDisposition: "reusable", resumeWith: "continue" }
    : reusable(failure);
}

const conversationSegments = ["antigravity-acp", "conversations"];

type PromptOutcomeCheck = (
  result: EffectAcpSchema.PromptResponse,
  options?: { readonly retired?: boolean },
) => Effect.Effect<ReturnType<typeof turnFailure>>;

interface PromptBaseline {
  readonly root: string;
  readonly sessionId: string;
  readonly identity: { readonly dev: number; readonly ino: number } | undefined;
  readonly startIndex: number;
}

// Where each check's prompt started, so a prompt-steer can read the whole turn.
const promptBaselines = new WeakMap<PromptOutcomeCheck, PromptBaseline>();

/**
 * Antigravity reports an upstream API failure as a chat message and `end_turn`. Its
 * session log ends that turn with an error step, so the check reads only steps the
 * current prompt added, read-only, from this session's own unlinked database. Without
 * that evidence a typed `refusal` still fails the turn.
 */
export const watchAntigravityPromptOutcome = Effect.fn("AntigravityTurnOutcome.watch")(function* (
  profileDirectory: string,
  sessionId: string,
  watchOptions?: WatchAntigravityPromptOutcomeOptions,
) {
  const allowSessionHistoryForNotFound = watchOptions?.allowSessionHistoryForNotFound === true;
  const typedOnly = (result: EffectAcpSchema.PromptResponse) =>
    DateTime.now.pipe(
      Effect.map((now) =>
        turnFailure(result.stopReason, undefined, now, allowSessionHistoryForNotFound),
      ),
    );
  if (!NATIVE_SESSION_ID.test(sessionId)) return typedOnly;
  const segments = [...conversationSegments, `${sessionId}.db`];
  const before = yield* Effect.tryPromise({
    try: async () => {
      const root = await antigravityProfileRoot(profileDirectory);
      if (root === undefined) return undefined;
      if ((await antigravityManagedPath(root, conversationSegments, "directory")) === undefined) {
        return undefined;
      }
      const database = await antigravityManagedPath(root, segments, "file");
      // A path that exists but fails the proof is a link or other foreign entry.
      if (database === undefined) {
        const present = await NodeFSP.lstat(NodePath.join(root, ...segments)).then(
          () => true,
          () => false,
        );
        return present
          ? undefined
          : { root, identity: undefined, mtimeMs: undefined, startIndex: -1 };
      }
      return {
        root,
        identity: database.info,
        mtimeMs: database.info.mtimeMs,
        startIndex: undefined,
      };
    },
    catch: sessionLogError,
  }).pipe(Effect.orElseSucceed(() => undefined));
  if (before === undefined) {
    yield* Effect.logWarning("The Antigravity session log is not this session's own file.");
    return typedOnly;
  }
  const watchStartedAtMs = DateTime.toEpochMillis(yield* DateTime.now);
  const startIndex =
    before.startIndex ??
    (yield* readSteps(NodePath.join(before.root, ...segments), lastStepIndex).pipe(
      Effect.map((index) => index ?? -1),
      Effect.orElseSucceed(() => undefined),
    ));
  if (startIndex === undefined) {
    yield* Effect.logWarning("Could not read the Antigravity session log before the prompt.");
    return typedOnly;
  }
  // A turn baseline from an earlier copy of this session's log has no bearing on this one.
  const turnStart = watchOptions?.turnStart;
  const turnBaseline = turnStart === undefined ? undefined : promptBaselines.get(turnStart);
  const turnStartIndex =
    turnBaseline !== undefined &&
    turnBaseline.root === before.root &&
    turnBaseline.sessionId === sessionId &&
    turnBaseline.startIndex <= startIndex &&
    (turnBaseline.identity === undefined ||
      (before.identity !== undefined &&
        turnBaseline.identity.dev === before.identity.dev &&
        turnBaseline.identity.ino === before.identity.ino))
      ? turnBaseline.startIndex
      : startIndex;
  const check: PromptOutcomeCheck = Effect.fn("AntigravityTurnOutcome.check")(function* (
    result: EffectAcpSchema.PromptResponse,
    options?: { readonly retired?: boolean },
  ) {
    // The same file as before the prompt, or one this prompt created, still unlinked.
    const after = yield* Effect.tryPromise({
      try: () => antigravityManagedPath(before.root, segments, "file"),
      catch: sessionLogError,
    }).pipe(Effect.orElseSucceed(() => undefined));
    const sameFile =
      after !== undefined &&
      (before.identity === undefined ||
        (after.info.dev === before.identity.dev && after.info.ino === before.identity.ino));
    const step = sameFile
      ? yield* readSteps(after.path, lastStepAfter(startIndex, turnStartIndex)).pipe(
          Effect.tapError(() =>
            Effect.logWarning("Could not read the Antigravity session log after the prompt."),
          ),
          Effect.orElseSucceed(() => undefined),
        )
      : undefined;
    // A retired prompt's check runs long after the error, so a relative delay has no anchor.
    const now = options?.retired === true ? undefined : yield* DateTime.now;
    const nowMs = now === undefined ? undefined : DateTime.toEpochMillis(now);
    const isLocationRetryCheck =
      watchOptions?.isOutcomeResume === true &&
      isLocationUnsupportedFailure(watchOptions.previousOutcomeFailure);
    const sessionRecentlyActive =
      after !== undefined &&
      before.mtimeMs !== undefined &&
      after.info.mtimeMs - before.mtimeMs >= 0 &&
      after.info.mtimeMs - before.mtimeMs <= RECENT_PROFILE_SUCCESS_WINDOW_MS;
    const allowTransientLocationRetry =
      nowMs !== undefined &&
      !isLocationRetryCheck &&
      !profileLocationBlockedAtMs.has(before.root) &&
      (step?.reachedModel === true ||
        (step?.sessionReachedModel === true && sessionRecentlyActive) ||
        hasRecentProfileSuccess(before.root, now));
    const outcome = turnFailure(
      result.stopReason,
      step,
      now,
      allowSessionHistoryForNotFound,
      allowTransientLocationRetry,
    );
    if (
      nowMs !== undefined &&
      step?.reachedModel === true &&
      !isLocationUnsupportedFailure(outcome?.failure)
    ) {
      const prevSuccess = profileLastReachedModelAtMs.get(before.root);
      if (prevSuccess === undefined || nowMs > prevSuccess) {
        profileLastReachedModelAtMs.set(before.root, nowMs);
      }
      const blockedAt = profileLocationBlockedAtMs.get(before.root);
      if (blockedAt !== undefined && watchStartedAtMs >= blockedAt) {
        profileLocationBlockedAtMs.delete(before.root);
      }
    } else if (
      nowMs !== undefined &&
      isLocationRetryCheck &&
      isLocationUnsupportedFailure(outcome?.failure)
    ) {
      const prevSuccess = profileLastReachedModelAtMs.get(before.root);
      if (prevSuccess !== undefined && prevSuccess <= nowMs) {
        profileLastReachedModelAtMs.delete(before.root);
      }
      const prevBlock = profileLocationBlockedAtMs.get(before.root);
      if (prevBlock === undefined || nowMs > prevBlock) {
        profileLocationBlockedAtMs.set(before.root, nowMs);
      }
    }
    if (
      outcome?.failure.code === "TOS_VIOLATION" &&
      watchOptions?.onAccountRestricted !== undefined
    ) {
      yield* watchOptions.onAccountRestricted();
    }
    return outcome;
  });
  promptBaselines.set(check, {
    root: before.root,
    sessionId,
    identity: before.identity,
    startIndex,
  });
  return check;
});
