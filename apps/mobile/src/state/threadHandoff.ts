import { useAtomValue } from "@effect/atom-react";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { createThreadHandoffEnvironmentAtoms } from "@t3tools/client-runtime/state/peerLinks";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentServerConfigsAtom } from "./server";
import { environmentShell } from "./shell";

const threadHandoffAtom = (environmentId: EnvironmentId, threadId: ThreadId) =>
  Atom.make((get) => {
    const snapshot = get(environmentShell.stateValueAtom(environmentId)).snapshot;
    if (Option.isNone(snapshot)) return undefined;
    return snapshot.value.threads.find((thread) => thread.id === threadId)?.handoff;
  });

export const threadHandoffEnvironment = createThreadHandoffEnvironmentAtoms(connectionAtomRuntime, {
  threadHandoffAtom,
});

/** Whether `environmentId` offers links and this app may move its threads over one. */
export function useCanMoveThreads(environmentId: EnvironmentId | null): boolean {
  const permitted = useAtomValue(threadHandoffEnvironment.start.permissionAtom(environmentId));
  return useAtomValue(
    environmentServerConfigsAtom,
    (configs) =>
      permitted &&
      offersLinkedEnvironments(environmentId === null ? undefined : configs.get(environmentId)),
  );
}
