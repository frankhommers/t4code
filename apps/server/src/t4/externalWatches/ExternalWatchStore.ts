import {
  type CommandId,
  type MessageId,
  OrchestrationV2Notification,
  type ProjectId,
  T4CiFailedJob,
  T4ExternalWatchError,
  type T4ExternalWatchId,
  type T4ExternalWatchState,
  type ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const DAY_MS = 86_400_000;
export const MINUTE_MS = 60_000;
export const DEFAULT_TIMEOUT_MINUTES = 120;
export const DISCOVERY_GRACE_MS = 3 * MINUTE_MS;
export const DEFAULT_DISCOVERY_LOOKBACK_MS = 10 * MINUTE_MS;
export const MAX_ACTIVE_WATCHES = 16;
export const MAX_WATCHES_PER_LOOP = 10;
export const MAX_WAKE_REMINT = 2;
export const AUTH_FAILURE_LIMIT = 3;
export const MAX_WAKE_PAYLOAD_BYTES = 8_000;
export const SHA_PATTERN = /^[a-f0-9]{40,64}$/;

export const GitHubWorkflowWatchSpec = Schema.Struct({
  host: Schema.String,
  repository: Schema.String,
  runId: Schema.NullOr(Schema.Number),
  workflow: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  headSha: Schema.NullOr(Schema.String),
  triggeredAfter: Schema.NullOr(Schema.String),
  excludedRunIds: Schema.optional(Schema.Array(Schema.Number)),
});
export type GitHubWorkflowWatchSpec = typeof GitHubWorkflowWatchSpec.Type;

export const GitHubWorkflowWatchCursor = Schema.Struct({
  etag: Schema.optional(Schema.String),
  runId: Schema.optional(Schema.NullOr(Schema.Number)),
  runAttempt: Schema.optional(Schema.NullOr(Schema.Number)),
  runUrl: Schema.optional(Schema.NullOr(Schema.String)),
  workflowName: Schema.optional(Schema.NullOr(Schema.String)),
  headSha: Schema.optional(Schema.NullOr(Schema.String)),
  lastStatus: Schema.optional(Schema.NullOr(Schema.String)),
  lastConclusion: Schema.optional(Schema.NullOr(Schema.String)),
  lastUpdatedAt: Schema.optional(Schema.NullOr(Schema.String)),
  notifiedWaitingKey: Schema.optional(Schema.NullOr(Schema.String)),
  consecutiveAuthErrors: Schema.optional(Schema.Number),
  consecutiveTransientErrors: Schema.optional(Schema.Number),
  pollCount: Schema.optional(Schema.Number),
});
export type GitHubWorkflowWatchCursor = typeof GitHubWorkflowWatchCursor.Type;

export interface ExternalWatchRow {
  readonly id: T4ExternalWatchId;
  readonly subscriber_thread_id: ThreadId;
  readonly subscriber_project_id: ProjectId;
  readonly watch_kind: string;
  readonly request_key: string | null;
  readonly request_fingerprint: string;
  readonly target_key: string;
  readonly spec_json: string;
  readonly cursor_json: string;
  readonly state: T4ExternalWatchState;
  readonly terminal_reason: string | null;
  readonly resume_hint: string | null;
  readonly next_poll_at: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly expires_at: string;
}

export interface ExternalWatchWakeRow {
  readonly id: string;
  readonly watch_id: T4ExternalWatchId;
  readonly subscriber_thread_id: ThreadId;
  readonly wake_seq: number;
  readonly kind: "waiting" | "terminal";
  readonly command_id: CommandId;
  readonly message_id: MessageId;
  readonly payload_text: string;
  readonly notification_json: string;
  readonly attempt_count: number;
  readonly delivery_status: "pending" | "committed" | "voided" | "rejected";
  readonly error_reason: string | null;
  readonly updated_at: string;
}

const jsonSchema = Schema.fromJsonString(Schema.Json);
const specJsonSchema = Schema.fromJsonString(GitHubWorkflowWatchSpec);
const cursorJsonSchema = Schema.fromJsonString(GitHubWorkflowWatchCursor);
const notificationJsonSchema = Schema.fromJsonString(OrchestrationV2Notification);

export const encodeJson = Schema.encodeEffect(jsonSchema);
export const encodeSpec = Schema.encodeEffect(specJsonSchema);
export const decodeSpec = Schema.decodeUnknownEffect(specJsonSchema);
export const encodeCursor = Schema.encodeEffect(cursorJsonSchema);
export const decodeCursor = Schema.decodeUnknownEffect(cursorJsonSchema);
export const encodeNotification = Schema.encodeEffect(notificationJsonSchema);
export const decodeNotification = Schema.decodeUnknownEffect(notificationJsonSchema);
export const encodeFailedJobs = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(T4CiFailedJob)),
);

export const storageError = (cause: unknown) =>
  new T4ExternalWatchError({
    code: "orchestration_error",
    message: "External watch storage is unavailable.",
    cause,
  });

export const invalidWatch = (message: string) =>
  new T4ExternalWatchError({
    code: "invalid_request",
    message,
  });

export interface ParsedWorkflowRunUrl {
  readonly host: string;
  readonly repository: string;
  readonly runId: number;
}

export function parseWorkflowRunUrl(raw: string): ParsedWorkflowRunUrl | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  const host = url.host.trim().toLowerCase();
  const match = url.pathname.match(
    /^\/([^/]+)\/([^/]+)\/actions\/runs\/(\d+)(?:\/attempts\/\d+)?(?:\/jobs?\/\d+)?\/?$/,
  );
  if (!match) return null;
  let owner: string;
  let name: string;
  try {
    owner = decodeURIComponent(match[1]!);
    name = decodeURIComponent(match[2]!);
  } catch {
    return null;
  }
  const runId = Number(match[3]!);
  if (!validateRepository(`${owner}/${name}`) || !Number.isSafeInteger(runId) || runId <= 0) {
    return null;
  }
  return { host, repository: `${owner}/${name}`, runId };
}

export function validateRepository(repository: string): boolean {
  const segments = repository.split("/");
  if (segments.length !== 2) return false;
  return segments.every(
    (segment) => segment.length > 0 && segment !== "." && segment !== ".." && !/[?#\\\s]/.test(segment),
  );
}

export function validateWorkflow(workflow: string): boolean {
  const trimmed = workflow.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || /[/\\?#]/.test(trimmed)) return false;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

export function runTargetKey(host: string, repository: string, runId: number): string {
  return `${host.toLowerCase()}:${repository.toLowerCase()}:run:${runId}`;
}

export function discoveryTargetKey(
  host: string,
  repository: string,
  workflow: string,
  headSha: string | null,
  branch: string | null,
): string {
  return `${host.toLowerCase()}:${repository.toLowerCase()}:discover:${workflow}:${headSha ?? branch ?? ""}`;
}
