import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  createPluginEnvironmentAtoms,
  matchPluginLinkInSnapshot,
  T4PluginLinkBatcher,
  type T4PluginMatchedPresentation,
} from "@t3tools/client-runtime/t4/plugins";
import {
  AuthEnvironmentMaintainScope,
  AuthOrchestrationReadScope,
  type EnvironmentId,
  type T4PluginCommandInput,
  type T4PluginCommandResult,
  type T4PluginRegistrySnapshot,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect, useMemo, useSyncExternalStore } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "./atom-registry";
import { environmentServerConfigsAtom } from "./server";
import { environmentSession, sessionHasScope } from "./session";
import { workspaceConnections } from "./workspace";

export const mobilePluginEnvironment = createPluginEnvironmentAtoms(connectionAtomRuntime);

export const mobilePluginLinkBatcher = new T4PluginLinkBatcher(
  async (environmentId, urls, bypassCache) => {
    const result = await runAtomCommand(
      appAtomRegistry,
      mobilePluginEnvironment.resolveLinks,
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
  Atom.withLabel("mobile-t4-plugins:snapshot:null"),
);

const NULL_SESSION_ATOM = Atom.make<null>(null).pipe(
  Atom.withLabel("mobile-t4-plugins:session:null"),
);

export interface MobilePluginLinkEnrichment {
  readonly iconUri: string | null;
  readonly label: string | null;
}

const EMPTY_ENRICHMENT_MAP: ReadonlyMap<string, MobilePluginLinkEnrichment> = new Map();

export const mobilePluginCapableEnvironmentIdsAtom = Atom.make(
  (get): ReadonlyArray<EnvironmentId> => {
    const environments = get(workspaceConnections.environmentsAtom);
    const configs = get(environmentServerConfigsAtom);
    const ids: EnvironmentId[] = [];
    for (const environment of environments) {
      if (environment.connectionState !== "connected") continue;
      if (configs.get(environment.environmentId)?.environment.capabilities.plugins !== true) {
        continue;
      }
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
  },
).pipe(Atom.withLabel("mobile-t4-plugins:capable-environments"));

const mobilePluginSnapshotAtomFamily = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): T4PluginRegistrySnapshot | null => {
    const environments = get(workspaceConnections.environmentsAtom);
    const env = environments.find((candidate) => candidate.environmentId === environmentId);
    if (!env || env.connectionState !== "connected") return null;
    if (
      get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities.plugins !==
      true
    ) {
      return null;
    }
    if (
      !sessionHasScope(
        get(environmentSession.sessionStateAtom(environmentId)),
        AuthOrchestrationReadScope,
      )
    ) {
      return null;
    }
    const envelope = AsyncResult.getOrElse(
      get(mobilePluginEnvironment.subscribe({ environmentId, input: undefined })),
      () => null,
    );
    const snapshot = envelope?.snapshot ?? null;
    if (snapshot !== null) {
      mobilePluginLinkBatcher.syncGeneration(environmentId, snapshot.generation);
    }
    return snapshot;
  }).pipe(Atom.withLabel(`mobile-t4-plugins:snapshot:${environmentId}`)),
);

export function useMobilePluginSnapshot(
  environmentId: EnvironmentId | null | undefined,
): T4PluginRegistrySnapshot | null {
  return useAtomValue(
    environmentId ? mobilePluginSnapshotAtomFamily(environmentId) : NULL_PLUGIN_SNAPSHOT_ATOM,
  );
}

export function useMobileCanMaintainPlugins(
  environmentId: EnvironmentId | null | undefined,
): boolean {
  const sessionState = useAtomValue(
    environmentId ? environmentSession.sessionStateAtom(environmentId) : NULL_SESSION_ATOM,
  );
  return environmentId !== null && environmentId !== undefined && sessionState !== null
    ? sessionHasScope(sessionState, AuthEnvironmentMaintainScope)
    : false;
}

export async function runMobilePluginCommand(
  environmentId: EnvironmentId,
  input: T4PluginCommandInput,
): Promise<
  | { readonly ok: true; readonly result: T4PluginCommandResult }
  | { readonly ok: false; readonly message: string }
> {
  const exit = await runAtomCommand(
    appAtomRegistry,
    mobilePluginEnvironment.command,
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

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function isCustomLabelText(label: string | undefined, url: string): boolean {
  const trimmed = label?.trim();
  if (!trimmed) return false;
  const withoutScheme = url.replace(/^https?:\/\//iu, "");
  return trimmed !== url && trimmed !== withoutScheme;
}

function markdownHasCustomLabelForUrl(markdown: string, url: string): boolean {
  const escaped = escapeRegExp(url);
  // Inline links with optional title: [label](url) or [label](url "title")
  const inlinePattern = new RegExp(
    `\\[([^\\]]+)\\]\\(\\s*<?${escaped}>?(?:\\s+(?:"[^"]*"|'[^']*'|\\([^)]*\\)))?\\s*\\)`,
    "gu",
  );
  for (const match of markdown.matchAll(inlinePattern)) {
    if (isCustomLabelText(match[1], url)) return true;
  }

  // Reference definitions: [ref]: url -> detect any [label][ref] or [ref][] referencing it.
  const refDefPattern = new RegExp(`^\\s*\\[([^\\]]+)\\]:\\s*<?${escaped}>?(?:\\s|$)`, "gmu");
  for (const defMatch of markdown.matchAll(refDefPattern)) {
    const refId = defMatch[1]?.trim();
    if (!refId) continue;
    const escapedRef = escapeRegExp(refId);
    const refUsePattern = new RegExp(`\\[([^\\]]+)\\]\\[${escapedRef}\\]`, "giu");
    for (const useMatch of markdown.matchAll(refUsePattern)) {
      if (isCustomLabelText(useMatch[1], url)) return true;
    }
    if (isCustomLabelText(refId, url)) {
      const collapsedPattern = new RegExp(`\\[${escapedRef}\\](?:\\[\\])?(?!:)`, "giu");
      if (collapsedPattern.test(markdown)) return true;
    }
  }
  return false;
}

const MOBILE_MAX_PILL_TITLE_CHARS = 34;

export function truncateMobilePluginTitle(title: string): string {
  const chars = Array.from(title.trim());
  if (chars.length <= MOBILE_MAX_PILL_TITLE_CHARS) return title.trim();
  return `${chars
    .slice(0, MOBILE_MAX_PILL_TITLE_CHARS - 1)
    .join("")
    .trimEnd()}…`;
}

function buildMobileEnrichmentMap(
  environmentId: EnvironmentId | null | undefined,
  matchedEntries: ReadonlyArray<readonly [string, T4PluginMatchedPresentation]>,
  markdown: string,
  _batcherVersion: string,
): ReadonlyMap<string, MobilePluginLinkEnrichment> {
  if (!environmentId || matchedEntries.length === 0) return EMPTY_ENRICHMENT_MAP;
  const result = new Map<string, MobilePluginLinkEnrichment>();
  for (const [url, matched] of matchedEntries) {
    const state = mobilePluginLinkBatcher.getState(environmentId, url);
    const resolved = state.resolved;
    const iconUri =
      (resolved?.iconKey ? matched.plugin.icons[resolved.iconKey] : null) ??
      matched.iconDataUri ??
      null;
    const hasCustomLabel = markdownHasCustomLabelForUrl(markdown, url);
    const label =
      !hasCustomLabel && resolved?.status === "ok" && resolved.title
        ? truncateMobilePluginTitle(resolved.title)
        : null;
    if (iconUri || label) {
      result.set(url, { iconUri, label });
    }
  }
  return result.size === 0 ? EMPTY_ENRICHMENT_MAP : result;
}

export function useMobilePluginLinkEnrichments(
  environmentId: EnvironmentId | null | undefined,
  urls: ReadonlyArray<string>,
  markdown: string,
  streaming: boolean,
): ReadonlyMap<string, MobilePluginLinkEnrichment> {
  // Never fall back to another environment: multi-environment links must only resolve on their own host.
  const snapshot = useMobilePluginSnapshot(environmentId);

  const { matchedEntries, resolvableUrls, resolvableKey } = useMemo(() => {
    if (!environmentId || !snapshot || urls.length === 0) {
      return {
        matchedEntries: [] as Array<readonly [string, T4PluginMatchedPresentation]>,
        resolvableUrls: [] as string[],
        resolvableKey: "",
      };
    }
    const seen = new Set<string>();
    const entries: Array<readonly [string, T4PluginMatchedPresentation]> = [];
    const resolvable: string[] = [];
    for (const url of urls) {
      if (seen.has(url)) continue;
      seen.add(url);
      const matched = matchPluginLinkInSnapshot(url, snapshot);
      if (!matched) continue;
      entries.push([url, matched]);
      if (matched.match.resolve && !streaming) {
        resolvable.push(url);
      }
    }
    return {
      matchedEntries: entries,
      resolvableUrls: resolvable,
      resolvableKey: resolvable.join("\n"),
    };
  }, [environmentId, snapshot, urls, streaming]);

  const version = useSyncExternalStore(
    (onStoreChange) =>
      environmentId && resolvableUrls.length > 0
        ? mobilePluginLinkBatcher.subscribeUrls(environmentId, resolvableUrls, onStoreChange)
        : () => undefined,
    () => {
      if (!environmentId || resolvableUrls.length === 0) return "";
      return resolvableUrls
        .map((url) => {
          const state = mobilePluginLinkBatcher.getState(environmentId, url);
          return `${url}:${state.status}:${state.resolved?.title ?? ""}:${state.resolved?.iconKey ?? ""}`;
        })
        .join("|");
    },
    () => "",
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- enqueues external RPC link resolution in the shared client batcher
  useEffect(() => {
    if (!environmentId || !resolvableKey) return;
    for (const url of resolvableKey.split("\n")) {
      if (url) mobilePluginLinkBatcher.request(environmentId, url, snapshot?.generation);
    }
  }, [environmentId, resolvableKey, snapshot?.generation]);

  return useMemo(
    () => buildMobileEnrichmentMap(environmentId, matchedEntries, markdown, version),
    [environmentId, matchedEntries, markdown, version],
  );
}
