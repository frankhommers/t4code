import { type EnvironmentId } from "@t3tools/contracts";
import { createThreadLifecycleEnvironmentAtoms } from "@t3tools/client-runtime/t4/thread-lifecycle";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentServerConfigsAtom } from "./server";

export const threadLifecycleEnvironment =
  createThreadLifecycleEnvironmentAtoms(connectionAtomRuntime);

export const environmentSupportsSafeKillAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): boolean => {
    return (
      get(environmentServerConfigsAtom).get(environmentId)?.environment?.capabilities
        ?.threadSafeKill === true
    );
  }).pipe(Atom.withLabel(`web:supports-safe-kill:${environmentId}`)),
);

export function readEnvironmentSupportsSafeKill(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment?.capabilities
      ?.threadSafeKill === true
  );
}
