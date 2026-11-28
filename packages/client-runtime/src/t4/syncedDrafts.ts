import {
  type EnvironmentId,
  type SyncedComposerDraft,
  type SyncedComposerDraftAttachment,
  type SyncedDraftEvent,
  type ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Stream from "effect/Stream";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "../state/runtime.ts";

export const SYNCED_DRAFT_DEBOUNCE_MS = 1_500;
export const SYNCED_DRAFT_MAX_WAIT_MS = 8_000;

export function createSyncedDraftClientId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    // @effect-diagnostics-next-line cryptoRandomUUID:off - Ephemeral client id constructed outside an Effect runtime.
    return crypto.randomUUID();
  }
  // @effect-diagnostics-next-line globalDate:off globalRandom:off - Fallback id outside an Effect runtime.
  return `client-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface SyncedDraftPayload {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly text: string;
  readonly attachments: ReadonlyArray<SyncedComposerDraftAttachment>;
}

export function syncedDraftFingerprint(
  text: string,
  attachments: ReadonlyArray<SyncedComposerDraftAttachment>,
): string {
  return JSON.stringify([
    text,
    attachments.map((attachment) => [
      attachment.id,
      attachment.type,
      attachment.uploadedAttachmentId,
      attachment.name,
      attachment.mimeType,
      attachment.sizeBytes,
      attachment.source?._tag ?? null,
    ]),
  ]);
}

export function isSyncedDraftEmpty(
  text: string,
  attachments: ReadonlyArray<SyncedComposerDraftAttachment>,
): boolean {
  return text.trim().length === 0 && attachments.length === 0;
}

export interface SyncedDraftStreamEnvelope {
  readonly seq: number;
  readonly event: SyncedDraftEvent;
}

export function createSyncedDraftEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  let seq = 0;
  return {
    upsert: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:synced-drafts:upsert",
      tag: WS_METHODS.syncedDraftsUpsert,
      concurrency: {
        mode: "latest",
        key: (target) => `${target.environmentId}:${target.input.threadId}`,
      },
    }),
    clear: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:synced-drafts:clear",
      tag: WS_METHODS.syncedDraftsClear,
      concurrency: {
        mode: "latest",
        key: (target) => `${target.environmentId}:${target.input.threadId}`,
      },
    }),
    subscribe: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-subscription:synced-drafts",
      tag: WS_METHODS.syncedDraftsSubscribe,
      idleTtlMs: 5_000,
      transform: (stream) =>
        Stream.map(stream, (event): SyncedDraftStreamEnvelope => {
          seq += 1;
          return { seq, event };
        }),
    }),
  };
}

interface PendingEntry {
  payload: SyncedDraftPayload;
  fingerprint: string;
  readyToFlush: boolean;
  debounceTimer: ReturnType<typeof setTimeout> | null;
  maxWaitTimer: ReturnType<typeof setTimeout> | null;
}

interface InFlightEntry {
  readonly payload: SyncedDraftPayload;
  readonly fingerprint: string;
}

export interface SyncedDraftSchedulerOptions {
  readonly selfClientId: string;
  readonly debounceMs?: number;
  readonly maxWaitMs?: number;
  readonly now?: () => number;
  /**
   * Return `false` (or reject) when the push could not be delivered (offline / RPC failure) so the
   * scheduler keeps the draft dirty and retries on reconnect instead of dropping it.
   */
  readonly onFlush: (
    payload: SyncedDraftPayload,
    sourceClientId: string,
  ) => boolean | void | Promise<boolean | void>;
}

export interface SyncedDraftScheduler {
  readonly schedule: (
    key: string,
    payload: SyncedDraftPayload,
    options?: { readonly immediate?: boolean },
  ) => void;
  readonly recordOfflineClear: (key: string, payload: SyncedDraftPayload) => void;
  readonly flushKey: (key: string) => void;
  readonly flushEnvironment: (environmentId: EnvironmentId) => void;
  readonly flushAll: () => void;
  readonly isDirty: (key: string) => boolean;
  readonly shouldApplyRemote: (
    key: string,
    sourceClientId: string | null,
    remoteUpdatedAtIso: string,
  ) => boolean;
  readonly shouldApplyRemoteClear: (key: string, sourceClientId: string | null) => boolean;
  readonly markRemoteApplied: (
    key: string,
    draft: Pick<SyncedComposerDraft, "text" | "attachments"> | null,
  ) => void;
  readonly forgetKey: (key: string) => void;
  readonly withRemoteSuppression: <T>(key: string, fn: () => T) => T;
  readonly isSuppressed: (key: string) => boolean;
  readonly dispose: () => void;
}

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return (
    typeof value === "object" &&
    value !== null &&
    "then" in value &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

export function createSyncedDraftScheduler(
  options: SyncedDraftSchedulerOptions,
): SyncedDraftScheduler {
  const debounceMs = options.debounceMs ?? SYNCED_DRAFT_DEBOUNCE_MS;
  const maxWaitMs = options.maxWaitMs ?? SYNCED_DRAFT_MAX_WAIT_MS;
  const now = options.now ?? Date.now;

  const pendingByKey = new Map<string, PendingEntry>();
  const inFlightByKey = new Map<string, InFlightEntry>();
  const lastAckedFingerprintByKey = new Map<string, string>();
  const dirtySinceMsByKey = new Map<string, number>();
  const lastLocalClearMsByKey = new Map<string, number>();
  const suppressedKeys = new Set<string>();
  let disposed = false;

  const clearTimers = (entry: PendingEntry) => {
    if (entry.debounceTimer !== null) {
      clearTimeout(entry.debounceTimer);
      entry.debounceTimer = null;
    }
    if (entry.maxWaitTimer !== null) {
      clearTimeout(entry.maxWaitTimer);
      entry.maxWaitTimer = null;
    }
  };

  const executeFlush = (key: string) => {
    const entry = pendingByKey.get(key);
    if (!entry) return;

    // Serialize flushes per thread so a clear/upsert pair can never overtake each other in flight.
    if (inFlightByKey.has(key)) {
      clearTimers(entry);
      entry.readyToFlush = true;
      return;
    }

    clearTimers(entry);
    pendingByKey.delete(key);

    if (lastAckedFingerprintByKey.get(key) === entry.fingerprint) {
      dirtySinceMsByKey.delete(key);
      return;
    }

    const inFlight: InFlightEntry = {
      payload: entry.payload,
      fingerprint: entry.fingerprint,
    };
    inFlightByKey.set(key, inFlight);

    const finalize = (succeeded: boolean) => {
      if (inFlightByKey.get(key) === inFlight) {
        inFlightByKey.delete(key);
      }
      if (disposed) return;

      if (succeeded) {
        lastAckedFingerprintByKey.set(key, inFlight.fingerprint);
        if (isSyncedDraftEmpty(inFlight.payload.text, inFlight.payload.attachments)) {
          lastLocalClearMsByKey.set(key, now());
        } else {
          lastLocalClearMsByKey.delete(key);
        }

        const queued = pendingByKey.get(key);
        if (queued) {
          if (queued.readyToFlush) {
            executeFlush(key);
          }
        } else {
          dirtySinceMsByKey.delete(key);
        }
        return;
      }

      // Delivery failed or client went offline: preserve dirty state and queue for next reconnect flush.
      if (!dirtySinceMsByKey.has(key)) {
        dirtySinceMsByKey.set(key, now());
      }
      if (!pendingByKey.has(key)) {
        pendingByKey.set(key, {
          payload: inFlight.payload,
          fingerprint: inFlight.fingerprint,
          readyToFlush: true,
          debounceTimer: null,
          maxWaitTimer: null,
        });
      }
    };

    try {
      const result = options.onFlush(inFlight.payload, options.selfClientId);
      if (isPromiseLike<boolean | void>(result)) {
        void Promise.resolve(result).then(
          (resolved) => finalize(resolved !== false),
          () => finalize(false),
        );
      } else {
        finalize(result !== false);
      }
    } catch {
      finalize(false);
    }
  };

  return {
    schedule: (key, payload, scheduleOptions) => {
      if (suppressedKeys.has(key)) return;
      const fingerprint = syncedDraftFingerprint(payload.text, payload.attachments);
      const lastAcked = lastAckedFingerprintByKey.get(key);
      const inFlight = inFlightByKey.get(key);
      const empty = isSyncedDraftEmpty(payload.text, payload.attachments);

      // If the latest target matches what is already acked (with nothing else in flight), cancel any pending timer.
      if (!inFlight && fingerprint === lastAcked) {
        const existing = pendingByKey.get(key);
        if (existing) {
          clearTimers(existing);
          pendingByKey.delete(key);
        }
        dirtySinceMsByKey.delete(key);
        if (empty) {
          lastLocalClearMsByKey.set(key, now());
        }
        return;
      }

      // Never push an initial empty draft for a thread that has neither been synced nor has an upsert in flight,
      // AND ALWAYS cancel any armed debounce timer so a sent/cleared draft cannot fire later and resurrect!
      if (lastAcked === undefined && !inFlight && empty) {
        const existing = pendingByKey.get(key);
        if (existing) {
          clearTimers(existing);
          pendingByKey.delete(key);
        }
        dirtySinceMsByKey.delete(key);
        lastLocalClearMsByKey.set(key, now());
        return;
      }

      if (!empty) {
        lastLocalClearMsByKey.delete(key);
      }

      if (!dirtySinceMsByKey.has(key)) {
        dirtySinceMsByKey.set(key, now());
      }

      const existing = pendingByKey.get(key);
      if (scheduleOptions?.immediate === true) {
        if (existing) clearTimers(existing);
        pendingByKey.set(key, {
          payload,
          fingerprint,
          readyToFlush: true,
          debounceTimer: null,
          maxWaitTimer: null,
        });
        executeFlush(key);
        return;
      }

      if (existing) {
        if (existing.fingerprint === fingerprint && existing.readyToFlush) {
          // Already parked waiting for reconnect/in-flight completion; never re-arm timers on identical state.
          return;
        }
        existing.payload = payload;
        existing.fingerprint = fingerprint;
        existing.readyToFlush = false;
        if (existing.debounceTimer !== null) {
          clearTimeout(existing.debounceTimer);
        }
        // @effect-diagnostics-next-line globalTimers:off - Synchronous UI debounce outside an Effect runtime.
        existing.debounceTimer = setTimeout(() => executeFlush(key), debounceMs);
        if (existing.maxWaitTimer === null) {
          // @effect-diagnostics-next-line globalTimers:off - Synchronous UI max-wait cap outside an Effect runtime.
          existing.maxWaitTimer = setTimeout(() => executeFlush(key), maxWaitMs);
        }
        return;
      }

      const entry: PendingEntry = {
        payload,
        fingerprint,
        readyToFlush: false,
        // @effect-diagnostics-next-line globalTimers:off - Synchronous UI debounce outside an Effect runtime.
        debounceTimer: setTimeout(() => executeFlush(key), debounceMs),
        // @effect-diagnostics-next-line globalTimers:off - Synchronous UI max-wait cap outside an Effect runtime.
        maxWaitTimer: setTimeout(() => executeFlush(key), maxWaitMs),
      };
      pendingByKey.set(key, entry);
    },

    recordOfflineClear: (key, payload) => {
      if (suppressedKeys.has(key)) return;
      const existing = pendingByKey.get(key);
      if (existing) {
        clearTimers(existing);
        pendingByKey.delete(key);
      }
      const clearTime = now();
      lastLocalClearMsByKey.set(key, clearTime);
      const lastAcked = lastAckedFingerprintByKey.get(key);
      const emptyFp = syncedDraftFingerprint("", []);
      if (lastAcked === undefined && !inFlightByKey.has(key)) {
        dirtySinceMsByKey.delete(key);
        return;
      }
      if (lastAcked === emptyFp && !inFlightByKey.has(key)) {
        dirtySinceMsByKey.delete(key);
        return;
      }
      if (!dirtySinceMsByKey.has(key)) {
        dirtySinceMsByKey.set(key, clearTime);
      }
      // Park silently with no timers until the environment reconnects and calls flushEnvironment.
      pendingByKey.set(key, {
        payload,
        fingerprint: emptyFp,
        readyToFlush: true,
        debounceTimer: null,
        maxWaitTimer: null,
      });
    },

    flushKey: (key) => {
      executeFlush(key);
    },

    flushEnvironment: (environmentId) => {
      for (const [key, entry] of Array.from(pendingByKey.entries())) {
        if (entry.payload.environmentId === environmentId) {
          executeFlush(key);
        }
      }
    },

    flushAll: () => {
      for (const key of Array.from(pendingByKey.keys())) {
        executeFlush(key);
      }
    },

    isDirty: (key) => dirtySinceMsByKey.has(key) || pendingByKey.has(key) || inFlightByKey.has(key),

    shouldApplyRemote: (key, sourceClientId, remoteUpdatedAtIso) => {
      if (sourceClientId !== null && sourceClientId === options.selfClientId) {
        return false;
      }
      const remoteMs = Date.parse(remoteUpdatedAtIso);
      const dirtySince = dirtySinceMsByKey.get(key);
      if (dirtySince !== undefined) {
        if (!Number.isNaN(remoteMs) && remoteMs <= dirtySince) {
          return false;
        }
      }
      const lastLocalClearMs = lastLocalClearMsByKey.get(key);
      if (
        lastLocalClearMs !== undefined &&
        !Number.isNaN(remoteMs) &&
        remoteMs <= lastLocalClearMs
      ) {
        return false;
      }
      return true;
    },

    shouldApplyRemoteClear: (_key, sourceClientId) => {
      return sourceClientId === null || sourceClientId !== options.selfClientId;
    },

    markRemoteApplied: (key, draft) => {
      const existing = pendingByKey.get(key);
      if (existing) {
        clearTimers(existing);
        pendingByKey.delete(key);
      }
      dirtySinceMsByKey.delete(key);
      if (draft === null) {
        lastAckedFingerprintByKey.set(key, syncedDraftFingerprint("", []));
      } else {
        lastLocalClearMsByKey.delete(key);
        lastAckedFingerprintByKey.set(key, syncedDraftFingerprint(draft.text, draft.attachments));
      }
    },

    forgetKey: (key) => {
      const existing = pendingByKey.get(key);
      if (existing) {
        clearTimers(existing);
        pendingByKey.delete(key);
      }
      inFlightByKey.delete(key);
      dirtySinceMsByKey.delete(key);
      lastLocalClearMsByKey.delete(key);
      lastAckedFingerprintByKey.delete(key);
    },

    withRemoteSuppression: (key, fn) => {
      suppressedKeys.add(key);
      try {
        return fn();
      } finally {
        suppressedKeys.delete(key);
      }
    },

    isSuppressed: (key) => suppressedKeys.has(key),

    dispose: () => {
      disposed = true;
      for (const entry of pendingByKey.values()) {
        clearTimers(entry);
      }
      pendingByKey.clear();
      inFlightByKey.clear();
      dirtySinceMsByKey.clear();
      lastLocalClearMsByKey.clear();
      suppressedKeys.clear();
    },
  };
}
