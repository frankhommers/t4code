import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationReadScope,
  type EnvironmentId,
  type T4ActiveWait,
  type ThreadId,
} from "@t3tools/contracts";
import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  type ActiveWaitAttentionKind,
  createActiveWaitsEnvironmentAtoms,
  EMPTY_ACTIVE_WAITS,
  EMPTY_THREAD_WAITS_MAP,
  summarizeThreadActiveWaits,
  type ThreadActiveWaitsMap,
  type ThreadActiveWaitsSummary,
} from "@t3tools/client-runtime/t4/active-waits";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentServerConfigsAtom } from "./server";
import { environmentSession, sessionHasScope } from "./session";
import { workspaceConnections } from "./workspace";

export const activeWaitsEnvironment = createActiveWaitsEnvironmentAtoms(connectionAtomRuntime);

const environmentActiveWaitsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): ThreadActiveWaitsMap => {
    const connected = get(workspaceConnections.environmentsAtom).some(
      (environment) =>
        environment.environmentId === environmentId &&
        environment.isEnabled &&
        environment.connectionState === "connected",
    );
    if (!connected) return EMPTY_THREAD_WAITS_MAP;
    const config = get(environmentServerConfigsAtom).get(environmentId);
    if (config?.environment.capabilities.activeWaits !== true) return EMPTY_THREAD_WAITS_MAP;
    if (
      !sessionHasScope(
        get(environmentSession.sessionStateAtom(environmentId)),
        AuthOrchestrationReadScope,
      )
    ) {
      return EMPTY_THREAD_WAITS_MAP;
    }
    return AsyncResult.getOrElse(
      get(activeWaitsEnvironment.subscribe({ environmentId, input: undefined })),
      () => EMPTY_THREAD_WAITS_MAP,
    );
  }).pipe(Atom.withLabel(`mobile:active-waits:${environmentId}`)),
);

/** One thread's active waits; the array keeps its identity until that thread's waits change. */
export const threadActiveWaitsAtom = Atom.family((scopedKey: string) => {
  const ref = parseScopedThreadKey(scopedKey);
  return Atom.make((get): ReadonlyArray<T4ActiveWait> => {
    if (ref === null) return EMPTY_ACTIVE_WAITS;
    return (
      get(environmentActiveWaitsAtom(ref.environmentId)).get(ref.threadId) ?? EMPTY_ACTIVE_WAITS
    );
  }).pipe(Atom.withLabel(`mobile:thread-active-waits:${scopedKey}`));
});

const ATTENTION_KINDS: ReadonlyArray<ActiveWaitAttentionKind> = ["ci_approval", "peer_blocked"];

export function activeWaitsBadgeKey(summary: ThreadActiveWaitsSummary): string {
  return `${summary.attentionKind ?? "none"}:${summary.count}:${summary.peerCount}:${summary.ciCount}`;
}

export function parseActiveWaitsBadgeKey(key: string): ThreadActiveWaitsSummary {
  const [kind, count, peerCount, ciCount] = key.split(":");
  const attentionKind = ATTENTION_KINDS.find((candidate) => candidate === kind) ?? null;
  return {
    count: Number(count),
    peerCount: Number(peerCount),
    ciCount: Number(ciCount),
    needsAttention: attentionKind !== null,
    attentionKind,
    primary: null,
  };
}

/** A primitive per row so list rows re-render only when their own badge changes. */
export const threadActiveWaitsBadgeKeyAtom = Atom.family((scopedKey: string) =>
  Atom.make((get): string | null => {
    const waits = get(threadActiveWaitsAtom(scopedKey));
    return waits.length === 0 ? null : activeWaitsBadgeKey(summarizeThreadActiveWaits(waits));
  }).pipe(Atom.withLabel(`mobile:thread-active-waits-badge:${scopedKey}`)),
);

export function useThreadActiveWaits(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): ReadonlyArray<T4ActiveWait> {
  return useAtomValue(threadActiveWaitsAtom(scopedThreadKey({ environmentId, threadId })));
}

export function useThreadActiveWaitsBadgeKey(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): string | null {
  return useAtomValue(threadActiveWaitsBadgeKeyAtom(scopedThreadKey({ environmentId, threadId })));
}
