import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type EnvironmentId,
  type SyncedComposerDraft,
  type SyncedComposerDraftAttachment,
  type SyncedDraftEvent,
} from "@t3tools/contracts";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  createSyncedDraftClientId,
  createSyncedDraftEnvironmentAtoms,
  createSyncedDraftScheduler,
  isSyncedDraftEmpty,
  syncedDraftFingerprint,
  type SyncedDraftPayload,
  type SyncedDraftScheduler,
} from "@t3tools/client-runtime/t4/synced-drafts";
import { AsyncResult, Atom } from "effect/reactivity";
import { AppState, type AppStateStatus } from "react-native";

import { connectionAtomRuntime } from "../connection/runtime";
import type { DraftComposerAttachment } from "../lib/composerImages";
import { refreshAssetUrl } from "./assets";
import { appAtomRegistry } from "./atom-registry";
import { isNewTaskDraftKey } from "./new-task-draft-key";
import { isQueuedEditDraftKey } from "./queued-edit-draft-key";
import { environmentServerConfigsAtom } from "./server";
import { environmentSession, readEnvironmentScope, sessionHasScope } from "./session";
import {
  applyRemoteSyncedComposerDraft,
  composerDraftsAtom,
  ensureComposerDraftsLoaded,
  type ComposerDraft,
} from "./use-composer-drafts";
import { workspaceConnections } from "./workspace";

export const syncedDraftEnvironment = createSyncedDraftEnvironmentAtoms(connectionAtomRuntime);

const subscribableSyncedDraftEnvironmentIdsAtom = Atom.make((get): ReadonlyArray<EnvironmentId> => {
  const environments = get(workspaceConnections.environmentsAtom);
  const configs = get(environmentServerConfigsAtom);
  const ids: EnvironmentId[] = [];
  for (const environment of environments) {
    if (environment.connectionState !== "connected") continue;
    const config = configs.get(environment.environmentId);
    if (config?.environment.capabilities.syncedDrafts !== true) continue;
    if (
      !sessionHasScope(
        get(environmentSession.sessionStateAtom(environment.environmentId)),
        AuthOrchestrationReadScope,
      )
    ) {
      continue;
    }
    ids.push(environment.environmentId);
  }
  return ids;
}).pipe(Atom.withLabel("mobile:synced-draft-environments"));

function extractMobileSyncedAttachments(
  environmentId: EnvironmentId,
  draft: ComposerDraft,
): ReadonlyArray<SyncedComposerDraftAttachment> {
  const result: SyncedComposerDraftAttachment[] = [];
  for (const attachment of draft.attachments) {
    if (
      attachment.uploadedAttachmentId === undefined ||
      attachment.uploadEnvironmentId !== environmentId
    ) {
      continue;
    }
    if (attachment.type === "image") {
      result.push({
        id: attachment.id,
        type: "image",
        uploadedAttachmentId: attachment.uploadedAttachmentId,
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
      });
    } else {
      result.push({
        id: attachment.id,
        type: "file",
        uploadedAttachmentId: attachment.uploadedAttachmentId,
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
        ...(attachment.source ? { source: attachment.source } : {}),
      });
    }
  }
  return result;
}

function attachmentsFingerprint(attachments: ReadonlyArray<SyncedComposerDraftAttachment>): string {
  return syncedDraftFingerprint("", attachments);
}

function canPushSyncedDraft(environmentId: EnvironmentId): boolean {
  const environment = appAtomRegistry
    .get(workspaceConnections.environmentsAtom)
    .find((candidate) => candidate.environmentId === environmentId);
  if (environment?.connectionState !== "connected") return false;
  const config = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId);
  if (config?.environment.capabilities.syncedDrafts !== true) return false;
  return readEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
}

async function hydrateMobileRemoteAttachments(
  environmentId: EnvironmentId,
  existingDraft: ComposerDraft | undefined,
  remoteAttachments: ReadonlyArray<SyncedComposerDraftAttachment>,
  resolveImageUrl: (environmentId: EnvironmentId, attachmentId: string) => Promise<string | null>,
): Promise<ReadonlyArray<DraftComposerAttachment>> {
  const hydrated: DraftComposerAttachment[] = [];
  for (const attachment of remoteAttachments) {
    const existing = existingDraft?.attachments.find((candidate) => candidate.id === attachment.id);
    if (
      existing &&
      existing.type === attachment.type &&
      existing.uploadEnvironmentId === environmentId &&
      existing.uploadedAttachmentId === attachment.uploadedAttachmentId
    ) {
      hydrated.push(existing);
      continue;
    }

    if (attachment.type === "image") {
      const previewUri =
        (await resolveImageUrl(environmentId, attachment.uploadedAttachmentId).catch(() => null)) ??
        "";
      hydrated.push({
        id: attachment.id,
        type: "image",
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
        previewUri,
        uploadedAttachmentId: attachment.uploadedAttachmentId,
        uploadEnvironmentId: environmentId,
      });
    } else {
      hydrated.push({
        id: attachment.id,
        type: "file",
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
        ...(attachment.source ? { source: attachment.source } : {}),
        uploadedAttachmentId: attachment.uploadedAttachmentId,
        uploadEnvironmentId: environmentId,
      });
    }
  }
  return hydrated;
}

export interface MobileSyncedDraftBridgeOptions {
  readonly selfClientId?: string;
  readonly debounceMs?: number;
  readonly maxWaitMs?: number;
  /** Coalesces rapid typing/IME updates off the synchronous keystroke hot path. */
  readonly scanCoalesceMs?: number;
  readonly resolveImageUrl?: (
    environmentId: EnvironmentId,
    attachmentId: string,
  ) => Promise<string | null>;
  readonly onFlush?: (
    payload: SyncedDraftPayload,
    sourceClientId: string,
  ) => boolean | void | Promise<boolean | void>;
  readonly canPush?: (environmentId: EnvironmentId) => boolean;
}

const DEFAULT_MOBILE_SCAN_COALESCE_MS = 250;
const LOCAL_EDIT_QUIET_WINDOW_MS = 3_000;

let activeFlushAll: (() => void) | null = null;

export function flushMobileSyncedComposerDrafts(): void {
  activeFlushAll?.();
}

export function createMobileSyncedDraftBridge(options: MobileSyncedDraftBridgeOptions = {}) {
  ensureComposerDraftsLoaded();
  const selfClientId = options.selfClientId ?? createSyncedDraftClientId();
  const canPush = options.canPush ?? canPushSyncedDraft;
  const scanCoalesceMs = options.scanCoalesceMs ?? DEFAULT_MOBILE_SCAN_COALESCE_MS;
  const resolveImageUrl =
    options.resolveImageUrl ??
    ((environmentId: EnvironmentId, attachmentId: string) =>
      refreshAssetUrl(environmentId, { _tag: "attachment", attachmentId }));

  const previousAttachmentFpByKey = new Map<string, string>();
  const trackedNonEmptyKeys = new Set<string>();
  const applyGenerationByKey = new Map<string, number>();
  const lastLocalEditMsByKey = new Map<string, number>();
  const deferredRemoteByKey = new Map<
    string,
    {
      readonly environmentId: EnvironmentId;
      readonly draft: SyncedComposerDraft;
      readonly sourceClientId: string | null;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  let lastObservedDrafts: Record<string, ComposerDraft> = appAtomRegistry.get(composerDraftsAtom);
  let lastScannedDrafts: Record<string, ComposerDraft> = {};
  let pendingScanTimer: ReturnType<typeof setTimeout> | null = null;

  const cancelDeferredRemote = (key: string) => {
    const deferred = deferredRemoteByKey.get(key);
    if (deferred) {
      clearTimeout(deferred.timer);
      deferredRemoteByKey.delete(key);
    }
  };

  const defaultFlush = async (
    payload: SyncedDraftPayload,
    sourceClientId: string,
  ): Promise<boolean> => {
    if (!canPush(payload.environmentId)) return false;
    if (isSyncedDraftEmpty(payload.text, payload.attachments)) {
      const result = await runAtomCommand(
        appAtomRegistry,
        syncedDraftEnvironment.clear,
        {
          environmentId: payload.environmentId,
          input: { threadId: payload.threadId, sourceClientId },
        },
        { reportFailure: false, reportDefect: false },
      );
      return AsyncResult.isSuccess(result);
    }
    const result = await runAtomCommand(
      appAtomRegistry,
      syncedDraftEnvironment.upsert,
      {
        environmentId: payload.environmentId,
        input: {
          threadId: payload.threadId,
          text: payload.text,
          attachments: payload.attachments,
          sourceClientId,
        },
      },
      { reportFailure: false, reportDefect: false },
    );
    return AsyncResult.isSuccess(result);
  };

  const effectiveDebounceMs =
    options.debounceMs !== undefined
      ? Math.max(0, options.debounceMs - scanCoalesceMs)
      : Math.max(0, 2_000 - scanCoalesceMs);

  const scheduler: SyncedDraftScheduler = createSyncedDraftScheduler({
    selfClientId,
    debounceMs: effectiveDebounceMs,
    maxWaitMs: options.maxWaitMs ?? 15_000,
    onFlush: (payload, sourceClientId) => {
      if (!canPush(payload.environmentId)) return false;
      return (options.onFlush ?? defaultFlush)(payload, sourceClientId);
    },
  });

  const scanOutbound = (filterEnvironmentId?: EnvironmentId) => {
    const drafts = appAtomRegistry.get(composerDraftsAtom);
    const prevDrafts = filterEnvironmentId === undefined ? lastScannedDrafts : null;
    if (filterEnvironmentId === undefined) {
      lastScannedDrafts = drafts;
    }

    for (const key in drafts) {
      const draft = drafts[key];
      if (!draft) continue;
      // O(1) fast path: skip every draft whose immutable record reference did not change.
      if (prevDrafts !== null && prevDrafts[key] === draft) {
        continue;
      }
      if (isNewTaskDraftKey(key) || isQueuedEditDraftKey(key) || key.startsWith("pending-task:")) {
        continue;
      }
      const threadRef = parseScopedThreadKey(key);
      if (!threadRef) continue;
      if (filterEnvironmentId !== undefined && threadRef.environmentId !== filterEnvironmentId) {
        continue;
      }
      if (scheduler.isSuppressed(key)) continue;

      const attachments = extractMobileSyncedAttachments(threadRef.environmentId, draft);
      const nextAttachmentFp = attachmentsFingerprint(attachments);
      const prevAttachmentFp = previousAttachmentFpByKey.get(key);
      const attachmentsChanged =
        prevAttachmentFp !== undefined && prevAttachmentFp !== nextAttachmentFp;
      previousAttachmentFpByKey.set(key, nextAttachmentFp);

      const empty = isSyncedDraftEmpty(draft.text, attachments);
      const wasTrackedNonEmpty = trackedNonEmptyKeys.has(key);
      if (!empty) {
        trackedNonEmptyKeys.add(key);
      } else {
        trackedNonEmptyKeys.delete(key);
      }

      const payload: SyncedDraftPayload = {
        environmentId: threadRef.environmentId,
        threadId: threadRef.threadId,
        text: draft.text,
        attachments,
      };

      if (!canPush(threadRef.environmentId)) {
        if (empty && wasTrackedNonEmpty) {
          scheduler.recordOfflineClear(key, {
            environmentId: threadRef.environmentId,
            threadId: threadRef.threadId,
            text: "",
            attachments: [],
          });
        }
        continue;
      }

      scheduler.schedule(key, payload, { immediate: attachmentsChanged || empty });
    }

    for (const key of Array.from(trackedNonEmptyKeys)) {
      if (drafts[key] !== undefined) continue;
      const threadRef = parseScopedThreadKey(key);
      if (!threadRef) {
        trackedNonEmptyKeys.delete(key);
        continue;
      }
      if (filterEnvironmentId !== undefined && threadRef.environmentId !== filterEnvironmentId) {
        continue;
      }
      if (scheduler.isSuppressed(key)) continue;

      trackedNonEmptyKeys.delete(key);
      previousAttachmentFpByKey.set(key, attachmentsFingerprint([]));
      const emptyPayload: SyncedDraftPayload = {
        environmentId: threadRef.environmentId,
        threadId: threadRef.threadId,
        text: "",
        attachments: [],
      };
      if (!canPush(threadRef.environmentId)) {
        scheduler.recordOfflineClear(key, emptyPayload);
        continue;
      }
      scheduler.schedule(key, emptyPayload, { immediate: true });
    }
  };

  const flushPendingScan = () => {
    if (pendingScanTimer !== null) {
      clearTimeout(pendingScanTimer);
      pendingScanTimer = null;
      scanOutbound();
    }
  };

  const scheduleOutboundScan = () => {
    if (scanCoalesceMs <= 0) {
      scanOutbound();
      return;
    }
    // Trailing debounce keeps active keystroke bursts completely free of scan/fingerprint work.
    if (pendingScanTimer !== null) {
      clearTimeout(pendingScanTimer);
    }
    pendingScanTimer = setTimeout(() => {
      pendingScanTimer = null;
      scanOutbound();
    }, scanCoalesceMs);
  };

  const applyRemoteUpsert = async (
    environmentId: EnvironmentId,
    draft: SyncedComposerDraft,
    sourceClientId: string | null,
  ) => {
    const key = scopedThreadKey(scopeThreadRef(environmentId, draft.threadId));
    if (!scheduler.shouldApplyRemote(key, sourceClientId, draft.updatedAt)) {
      return;
    }

    const currentDraft = appAtomRegistry.get(composerDraftsAtom)[key];
    const currentSyncedAttachments = currentDraft
      ? extractMobileSyncedAttachments(environmentId, currentDraft)
      : [];
    const currentFp = syncedDraftFingerprint(currentDraft?.text ?? "", currentSyncedAttachments);
    const remoteFp = syncedDraftFingerprint(draft.text, draft.attachments);
    if (currentFp === remoteFp) {
      cancelDeferredRemote(key);
      scheduler.markRemoteApplied(key, draft);
      previousAttachmentFpByKey.set(key, attachmentsFingerprint(draft.attachments));
      if (isSyncedDraftEmpty(draft.text, draft.attachments)) {
        trackedNonEmptyKeys.delete(key);
      } else {
        trackedNonEmptyKeys.add(key);
      }
      return;
    }

    // Never interrupt active typing/IME/dictation with a remote reset; defer until the draft settles.
    const lastLocalEditMs = lastLocalEditMsByKey.get(key);
    if (lastLocalEditMs !== undefined) {
      const elapsed = Date.now() - lastLocalEditMs;
      if (elapsed < LOCAL_EDIT_QUIET_WINDOW_MS) {
        cancelDeferredRemote(key);
        const timer = setTimeout(() => {
          const entry = deferredRemoteByKey.get(key);
          if (entry && entry.timer === timer) {
            deferredRemoteByKey.delete(key);
            void applyRemoteUpsert(entry.environmentId, entry.draft, entry.sourceClientId);
          }
        }, LOCAL_EDIT_QUIET_WINDOW_MS - elapsed);
        deferredRemoteByKey.set(key, { environmentId, draft, sourceClientId, timer });
        return;
      }
    }
    cancelDeferredRemote(key);

    const generation = (applyGenerationByKey.get(key) ?? 0) + 1;
    applyGenerationByKey.set(key, generation);

    const hydratedAttachments = await hydrateMobileRemoteAttachments(
      environmentId,
      currentDraft,
      draft.attachments,
      resolveImageUrl,
    );

    // Abort if local keystrokes arrived during async attachment hydration so we never clobber active input.
    const postAwaitDraft = appAtomRegistry.get(composerDraftsAtom)[key];
    const postAwaitAttachments = postAwaitDraft
      ? extractMobileSyncedAttachments(environmentId, postAwaitDraft)
      : [];
    const postAwaitFp = syncedDraftFingerprint(postAwaitDraft?.text ?? "", postAwaitAttachments);
    if (
      postAwaitFp !== currentFp ||
      lastLocalEditMsByKey.get(key) !== lastLocalEditMs ||
      applyGenerationByKey.get(key) !== generation ||
      !scheduler.shouldApplyRemote(key, sourceClientId, draft.updatedAt)
    ) {
      return;
    }

    scheduler.withRemoteSuppression(key, () => {
      applyRemoteSyncedComposerDraft(key, {
        text: draft.text,
        attachments: hydratedAttachments,
      });
      const updatedDrafts = appAtomRegistry.get(composerDraftsAtom);
      lastObservedDrafts = updatedDrafts;
      lastScannedDrafts = updatedDrafts;
      scheduler.markRemoteApplied(key, draft);
      previousAttachmentFpByKey.set(key, attachmentsFingerprint(draft.attachments));
      if (isSyncedDraftEmpty(draft.text, draft.attachments)) {
        trackedNonEmptyKeys.delete(key);
      } else {
        trackedNonEmptyKeys.add(key);
      }
    });
  };

  const applyRemoteClear = (
    environmentId: EnvironmentId,
    threadId: SyncedComposerDraft["threadId"],
    sourceClientId: string | null,
  ) => {
    const key = scopedThreadKey(scopeThreadRef(environmentId, threadId));
    if (!scheduler.shouldApplyRemoteClear(key, sourceClientId)) {
      return;
    }
    // Reconnect snapshots (sourceClientId === null) must not clear a draft actively being typed.
    if (sourceClientId === null) {
      const lastLocalEditMs = lastLocalEditMsByKey.get(key);
      if (
        lastLocalEditMs !== undefined &&
        Date.now() - lastLocalEditMs < LOCAL_EDIT_QUIET_WINDOW_MS
      ) {
        return;
      }
    }
    cancelDeferredRemote(key);
    const generation = (applyGenerationByKey.get(key) ?? 0) + 1;
    applyGenerationByKey.set(key, generation);

    scheduler.withRemoteSuppression(key, () => {
      applyRemoteSyncedComposerDraft(key, null);
      const updatedDrafts = appAtomRegistry.get(composerDraftsAtom);
      lastObservedDrafts = updatedDrafts;
      lastScannedDrafts = updatedDrafts;
      scheduler.markRemoteApplied(key, null);
      previousAttachmentFpByKey.set(key, attachmentsFingerprint([]));
      trackedNonEmptyKeys.delete(key);
    });
  };

  const handleEvent = (environmentId: EnvironmentId, event: SyncedDraftEvent) => {
    switch (event.type) {
      case "snapshot": {
        flushPendingScan();
        const snapshotKeys = new Set(
          event.drafts.map((draft) =>
            scopedThreadKey(scopeThreadRef(environmentId, draft.threadId)),
          ),
        );
        const applies = event.drafts.map((draft) => applyRemoteUpsert(environmentId, draft, null));
        for (const key of Array.from(trackedNonEmptyKeys)) {
          if (snapshotKeys.has(key) || scheduler.isDirty(key)) continue;
          const threadRef = parseScopedThreadKey(key);
          if (!threadRef || threadRef.environmentId !== environmentId) continue;
          applyRemoteClear(environmentId, threadRef.threadId, null);
        }
        void Promise.all(applies).then(() => {
          scheduler.flushEnvironment(environmentId);
          scanOutbound(environmentId);
        });
        return;
      }
      case "upserted": {
        void applyRemoteUpsert(environmentId, event.draft, event.draft.sourceClientId);
        return;
      }
      case "cleared": {
        applyRemoteClear(environmentId, event.threadId, event.sourceClientId);
        return;
      }
    }
  };

  const streamDisposers = new Map<EnvironmentId, () => void>();
  const lastSeqByEnv = new Map<EnvironmentId, number>();

  const syncSubscriptions = (environmentIds: ReadonlyArray<EnvironmentId>) => {
    const activeSet = new Set(environmentIds);
    for (const [envId, dispose] of Array.from(streamDisposers.entries())) {
      if (!activeSet.has(envId)) {
        dispose();
        streamDisposers.delete(envId);
        lastSeqByEnv.delete(envId);
      }
    }
    for (const envId of environmentIds) {
      if (streamDisposers.has(envId)) continue;
      const streamAtom = syncedDraftEnvironment.subscribe({
        environmentId: envId,
        input: undefined,
      });
      const unsubscribe = appAtomRegistry.subscribe(
        streamAtom,
        (result) => {
          if (!AsyncResult.isSuccess(result)) return;
          const { seq, event } = result.value;
          if ((lastSeqByEnv.get(envId) ?? 0) >= seq) return;
          lastSeqByEnv.set(envId, seq);
          handleEvent(envId, event);
        },
        { immediate: true },
      );
      streamDisposers.set(envId, unsubscribe);
    }
  };

  const unsubscribeEnvs = appAtomRegistry.subscribe(
    subscribableSyncedDraftEnvironmentIdsAtom,
    syncSubscriptions,
    { immediate: true },
  );
  const unsubscribeDrafts = appAtomRegistry.subscribe(composerDraftsAtom, (drafts) => {
    // Stamp locally edited keys synchronously before the 250ms coalesce window so a concurrent
    // remote upsert or reconnect snapshot cannot reset the native editor mid-composition.
    const prev = lastObservedDrafts;
    lastObservedDrafts = drafts;
    const now = Date.now();
    for (const key in drafts) {
      const nextDraft = drafts[key];
      if (nextDraft !== prev[key] && !scheduler.isSuppressed(key)) {
        lastLocalEditMsByKey.set(key, now);
        cancelDeferredRemote(key);
      }
    }
    for (const key in prev) {
      if (drafts[key] === undefined && !scheduler.isSuppressed(key)) {
        lastLocalEditMsByKey.delete(key);
        cancelDeferredRemote(key);
      }
    }
    scheduleOutboundScan();
  });

  const flushAll = () => {
    flushPendingScan();
    scheduler.flushAll();
  };

  const appStateSubscription =
    typeof AppState?.addEventListener === "function"
      ? AppState.addEventListener("change", (nextState: AppStateStatus) => {
          if (nextState !== "active") {
            flushAll();
          }
        })
      : null;

  activeFlushAll = flushAll;

  return {
    selfClientId,
    handleEvent,
    scanOutbound,
    flushAll,
    dispose: () => {
      if (activeFlushAll === flushAll) {
        activeFlushAll = null;
      }
      flushAll();
      if (pendingScanTimer !== null) {
        clearTimeout(pendingScanTimer);
        pendingScanTimer = null;
      }
      for (const deferred of deferredRemoteByKey.values()) {
        clearTimeout(deferred.timer);
      }
      deferredRemoteByKey.clear();
      scheduler.dispose();
      unsubscribeEnvs();
      unsubscribeDrafts();
      appStateSubscription?.remove();
      for (const dispose of streamDisposers.values()) dispose();
      streamDisposers.clear();
    },
  };
}

export function installMobileSyncedDrafts(): () => void {
  return createMobileSyncedDraftBridge().dispose;
}
