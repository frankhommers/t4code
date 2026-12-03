import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  createPluginEnvironmentAtoms,
  matchPluginLinkInSnapshot,
  T4PluginLinkBatcher,
  type T4PluginLinkResolutionState,
  type T4PluginMatchedPresentation,
} from "@t3tools/client-runtime/t4/plugins";
import {
  AuthEnvironmentMaintainScope,
  AuthOrchestrationReadScope,
  type EnvironmentId,
  type T4PluginCommandInput,
  type T4PluginCommandResult,
  type T4PluginRegistrySnapshot,
  type T4PluginResolvedLink,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect, useSyncExternalStore } from "react";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentServerConfigsAtom } from "./server";
import { environmentSession, sessionHasScope } from "./session";

export const pluginEnvironment = createPluginEnvironmentAtoms(connectionAtomRuntime);

export const pluginLinkBatcher = new T4PluginLinkBatcher(
  async (environmentId, urls, bypassCache) => {
    const result = await runAtomCommand(
      appAtomRegistry,
      pluginEnvironment.resolveLinks,
      {
        environmentId,
        input: { urls: [...urls], ...(bypassCache ? { bypassCache: true } : {}) },
      },
      { reportFailure: false, reportDefect: false },
    );
    return result._tag === "Success" ? result.value : null;
  },
);

const NULL_PLUGIN_SNAPSHOT_ATOM = Atom.make<T4PluginRegistrySnapshot | null>(null).pipe(
  Atom.withLabel("web-t4-plugins:snapshot:null"),
);

const pluginSnapshotAtomFamily = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): T4PluginRegistrySnapshot | null => {
    const config = get(environmentServerConfigsAtom).get(environmentId);
    if (config?.environment.capabilities.plugins !== true) return null;
    const connection = AsyncResult.getOrElse(
      get(environmentCatalog.stateAtom(environmentId)),
      () => null,
    );
    if (connection?.phase !== "connected") return null;
    if (
      !sessionHasScope(
        get(environmentSession.sessionStateAtom(environmentId)),
        AuthOrchestrationReadScope,
      )
    ) {
      return null;
    }
    const envelope = AsyncResult.getOrElse(
      get(pluginEnvironment.subscribe({ environmentId, input: undefined })),
      () => null,
    );
    const snapshot = envelope?.snapshot ?? null;
    if (snapshot !== null) {
      pluginLinkBatcher.syncGeneration(environmentId, snapshot.generation);
    }
    return snapshot;
  }).pipe(Atom.withLabel(`web-t4-plugins:snapshot:${environmentId}`)),
);

export function usePluginRegistrySnapshot(
  environmentId: EnvironmentId | null | undefined,
): T4PluginRegistrySnapshot | null {
  return useAtomValue(
    environmentId ? pluginSnapshotAtomFamily(environmentId) : NULL_PLUGIN_SNAPSHOT_ATOM,
  );
}

const NULL_SESSION_STATE_ATOM = Atom.make<null>(null).pipe(
  Atom.withLabel("web-t4-plugins:session:null"),
);

export function useCanMaintainPlugins(environmentId: EnvironmentId | null | undefined): boolean {
  const sessionState = useAtomValue(
    environmentId ? environmentSession.sessionStateAtom(environmentId) : NULL_SESSION_STATE_ATOM,
  );
  return environmentId !== null && environmentId !== undefined && sessionState !== null
    ? sessionHasScope(sessionState, AuthEnvironmentMaintainScope)
    : false;
}

export async function runT4PluginCommand(
  environmentId: EnvironmentId,
  input: T4PluginCommandInput,
): Promise<
  | { readonly ok: true; readonly result: T4PluginCommandResult }
  | { readonly ok: false; readonly message: string }
> {
  const exit = await runAtomCommand(
    appAtomRegistry,
    pluginEnvironment.command,
    { environmentId, input },
    { reportFailure: false, reportDefect: false },
  );
  if (exit._tag === "Success") {
    return { ok: true, result: exit.value };
  }
  const cause = exit.cause;
  const message =
    typeof cause === "object" &&
    cause !== null &&
    "message" in cause &&
    typeof cause.message === "string"
      ? cause.message
      : String(cause);
  return { ok: false, message };
}

const IDLE_RESOLUTION: T4PluginLinkResolutionState = {
  status: "idle",
  resolved: null,
};

export interface PluginLinkPresentationResult {
  readonly matched: T4PluginMatchedPresentation | null;
  readonly resolved: T4PluginResolvedLink | null;
  readonly iconDataUri: string | null;
  readonly isLoading: boolean;
  readonly refresh: () => Promise<T4PluginResolvedLink | null>;
}

export function usePluginLinkPresentation(
  environmentId: EnvironmentId | null | undefined,
  href: string | null | undefined,
  options?: { readonly enabled?: boolean },
): PluginLinkPresentationResult {
  const snapshot = usePluginRegistrySnapshot(environmentId);
  const matched = href ? matchPluginLinkInSnapshot(href, snapshot) : null;
  const shouldResolve =
    options?.enabled !== false &&
    environmentId !== null &&
    environmentId !== undefined &&
    href !== null &&
    href !== undefined &&
    matched !== null &&
    matched.match.resolve;

  const state = useSyncExternalStore(
    (onStoreChange) =>
      shouldResolve
        ? pluginLinkBatcher.subscribeUrl(environmentId, href, onStoreChange)
        : () => undefined,
    () => (shouldResolve ? pluginLinkBatcher.getState(environmentId, href) : IDLE_RESOLUTION),
    () => IDLE_RESOLUTION,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- enqueues external RPC link resolution in the shared client batcher
  useEffect(() => {
    if (!shouldResolve) return;
    pluginLinkBatcher.request(environmentId, href, snapshot?.generation);
  }, [shouldResolve, environmentId, href, snapshot?.generation]);

  const resolved = state.resolved;
  const iconDataUri =
    (resolved?.iconKey ? matched?.plugin.icons[resolved.iconKey] : null) ??
    matched?.iconDataUri ??
    null;

  return {
    matched,
    resolved,
    iconDataUri,
    isLoading: state.status === "loading",
    refresh: () =>
      shouldResolve ? pluginLinkBatcher.refresh(environmentId, href) : Promise.resolve(null),
  };
}
