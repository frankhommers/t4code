import { type EnvironmentId } from "@t3tools/contracts";
import { createThreadLifecycleEnvironmentAtoms } from "@t3tools/client-runtime/t4/thread-lifecycle";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "./atom-registry";
import { environmentServerConfigsAtom } from "./server";

export const threadLifecycleEnvironment =
  createThreadLifecycleEnvironmentAtoms(connectionAtomRuntime);

export function environmentSupportsSafeKill(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment?.capabilities
      ?.threadSafeKill === true
  );
}
