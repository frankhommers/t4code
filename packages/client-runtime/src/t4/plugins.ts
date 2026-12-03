import {
  matchPluginLinkUrl,
  WS_METHODS,
  type EnvironmentId,
  type T4InstalledPluginSummary,
  type T4MatchedPluginLink,
  type T4PluginRegistrySnapshot,
  type T4PluginResolvedLink,
  type T4PluginResolveLinksResult,
} from "@t3tools/contracts";
import * as Stream from "effect/Stream";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "../state/runtime.ts";

export interface T4PluginSnapshotEnvelope {
  readonly seq: number;
  readonly snapshot: T4PluginRegistrySnapshot;
}

export function createPluginEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  let seq = 0;
  return {
    subscribe: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-subscription:t4-plugins",
      tag: WS_METHODS.pluginsSubscribe,
      idleTtlMs: 30_000,
      transform: (stream) =>
        Stream.map(stream, (snapshot): T4PluginSnapshotEnvelope => {
          seq += 1;
          return { seq, snapshot };
        }),
    }),
    resolveLinks: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:t4-plugins:resolve-links",
      tag: WS_METHODS.pluginsResolveLinks,
    }),
    command: createEnvironmentRpcCommand(runtime, {
      label: "environment-command:t4-plugins:command",
      tag: WS_METHODS.pluginsCommand,
    }),
  };
}

export interface T4PluginMatchedPresentation {
  readonly match: T4MatchedPluginLink;
  readonly plugin: T4InstalledPluginSummary;
  readonly iconDataUri: string | null;
}

export function matchPluginLinkInSnapshot(
  url: string,
  snapshot: T4PluginRegistrySnapshot | null | undefined,
): T4PluginMatchedPresentation | null {
  if (!snapshot || snapshot.pluginsDisabledByEnv || snapshot.plugins.length === 0) {
    return null;
  }
  const match = matchPluginLinkUrl(url, snapshot.plugins);
  if (!match) return null;
  const plugin = snapshot.plugins.find((candidate) => candidate.id === match.pluginId);
  if (!plugin || !plugin.enabled) return null;
  return {
    match,
    plugin,
    iconDataUri: plugin.icons[match.iconKey] ?? null,
  };
}

export interface T4PluginLinkResolutionState {
  readonly status: "idle" | "loading" | "resolved";
  readonly resolved: T4PluginResolvedLink | null;
}

const IDLE_RESOLUTION_STATE: T4PluginLinkResolutionState = Object.freeze({
  status: "idle",
  resolved: null,
});

const LOADING_RESOLUTION_STATE: T4PluginLinkResolutionState = Object.freeze({
  status: "loading",
  resolved: null,
});

type LinkResolveExecutor = (
  environmentId: EnvironmentId,
  urls: ReadonlyArray<string>,
  bypassCache: boolean,
) => Promise<T4PluginResolveLinksResult | null>;

const CLIENT_BATCH_WINDOW_MS = 50;
const CLIENT_MAX_BATCH_URLS = 200;

export class T4PluginLinkBatcher {
  private readonly generationByEnv = new Map<EnvironmentId, number>();
  private readonly resolvedStateByKey = new Map<string, T4PluginLinkResolutionState>();
  private readonly inFlightKeys = new Set<string>();
  private readonly pendingUrlsByEnv = new Map<EnvironmentId, Set<string>>();
  private readonly timerByEnv = new Map<EnvironmentId, ReturnType<typeof setTimeout>>();
  private readonly listenersByKey = new Map<string, Set<() => void>>();
  private readonly execute: LinkResolveExecutor;

  constructor(execute: LinkResolveExecutor) {
    this.execute = execute;
  }

  private cacheKey(environmentId: EnvironmentId, url: string): string {
    return `${environmentId}\0${url}`;
  }

  private notifyKey(key: string): void {
    const listeners = this.listenersByKey.get(key);
    if (!listeners) return;
    for (const listener of Array.from(listeners)) {
      listener();
    }
  }

  private notifyKeys(keys: Iterable<string>): void {
    const notified = new Set<() => void>();
    for (const key of keys) {
      const listeners = this.listenersByKey.get(key);
      if (!listeners) continue;
      for (const listener of Array.from(listeners)) {
        if (!notified.has(listener)) {
          notified.add(listener);
          listener();
        }
      }
    }
  }

  private setResolved(key: string, resolved: T4PluginResolvedLink): void {
    this.resolvedStateByKey.set(key, Object.freeze({ status: "resolved", resolved }));
  }

  syncGeneration(environmentId: EnvironmentId, generation: number): void {
    const previous = this.generationByEnv.get(environmentId);
    if (previous === generation) return;
    this.generationByEnv.set(environmentId, generation);
    if (previous === undefined) return;

    const prefix = `${environmentId}\0`;
    const changedKeys: string[] = [];
    for (const key of Array.from(this.resolvedStateByKey.keys())) {
      if (key.startsWith(prefix)) {
        this.resolvedStateByKey.delete(key);
        changedKeys.push(key);
      }
    }
    for (const key of Array.from(this.inFlightKeys)) {
      if (key.startsWith(prefix)) {
        this.inFlightKeys.delete(key);
        changedKeys.push(key);
      }
    }
    const timer = this.timerByEnv.get(environmentId);
    if (timer) {
      clearTimeout(timer);
      this.timerByEnv.delete(environmentId);
    }
    this.pendingUrlsByEnv.delete(environmentId);
    if (changedKeys.length > 0) {
      this.notifyKeys(changedKeys);
    }
  }

  /** Returns a referentially stable snapshot suitable for React's useSyncExternalStore. */
  getState(environmentId: EnvironmentId, url: string): T4PluginLinkResolutionState {
    const key = this.cacheKey(environmentId, url);
    const cached = this.resolvedStateByKey.get(key);
    if (cached) {
      return cached;
    }
    if (this.inFlightKeys.has(key)) {
      return LOADING_RESOLUTION_STATE;
    }
    return IDLE_RESOLUTION_STATE;
  }

  subscribeUrl(environmentId: EnvironmentId, url: string, listener: () => void): () => void {
    const key = this.cacheKey(environmentId, url);
    let listeners = this.listenersByKey.get(key);
    if (!listeners) {
      listeners = new Set();
      this.listenersByKey.set(key, listeners);
    }
    listeners.add(listener);
    return () => {
      const set = this.listenersByKey.get(key);
      if (!set) return;
      set.delete(listener);
      if (set.size === 0) {
        this.listenersByKey.delete(key);
      }
    };
  }

  subscribeUrls(
    environmentId: EnvironmentId,
    urls: ReadonlyArray<string>,
    listener: () => void,
  ): () => void {
    if (urls.length === 0) return () => undefined;
    const unsubs = urls.map((url) => this.subscribeUrl(environmentId, url, listener));
    return () => {
      for (const unsub of unsubs) {
        unsub();
      }
    };
  }

  request(environmentId: EnvironmentId, url: string, generation?: number): void {
    if (generation !== undefined) {
      this.syncGeneration(environmentId, generation);
    }
    const key = this.cacheKey(environmentId, url);
    if (this.resolvedStateByKey.has(key) || this.inFlightKeys.has(key)) return;
    let pending = this.pendingUrlsByEnv.get(environmentId);
    if (!pending) {
      pending = new Set();
      this.pendingUrlsByEnv.set(environmentId, pending);
    }
    if (pending.has(url)) return;
    pending.add(url);
    this.inFlightKeys.add(key);
    this.notifyKey(key);

    if (pending.size >= CLIENT_MAX_BATCH_URLS) {
      this.flushEnvironment(environmentId);
      return;
    }

    if (!this.timerByEnv.has(environmentId)) {
      // @effect-diagnostics-next-line globalTimers:off -- 50ms client-side batch coalescing window
      const timer = setTimeout(() => {
        this.timerByEnv.delete(environmentId);
        this.flushEnvironment(environmentId);
      }, CLIENT_BATCH_WINDOW_MS);
      this.timerByEnv.set(environmentId, timer);
    }
  }

  async refresh(environmentId: EnvironmentId, url: string): Promise<T4PluginResolvedLink | null> {
    const key = this.cacheKey(environmentId, url);
    const generationAtStart = this.generationByEnv.get(environmentId);
    this.inFlightKeys.add(key);
    this.notifyKey(key);
    try {
      const result = await this.execute(environmentId, [url], true);
      if (!result) return null;
      if (
        generationAtStart !== undefined &&
        this.generationByEnv.get(environmentId) !== generationAtStart
      ) {
        return null;
      }
      const matched = result.items.find((item) => item.url === url) ?? null;
      const previous = this.resolvedStateByKey.get(key)?.resolved ?? null;
      // Preserve an existing good title when a manual refresh encounters a transient error.
      if (matched && !(matched.status === "error" && previous?.status === "ok")) {
        this.setResolved(key, matched);
      }
      return matched;
    } finally {
      this.inFlightKeys.delete(key);
      this.notifyKey(key);
    }
  }

  private flushEnvironment(environmentId: EnvironmentId): void {
    const timer = this.timerByEnv.get(environmentId);
    if (timer) {
      clearTimeout(timer);
      this.timerByEnv.delete(environmentId);
    }
    const pending = this.pendingUrlsByEnv.get(environmentId);
    if (!pending || pending.size === 0) return;
    const urls = [...pending].slice(0, CLIENT_MAX_BATCH_URLS);
    for (const url of urls) {
      pending.delete(url);
    }
    if (pending.size === 0) {
      this.pendingUrlsByEnv.delete(environmentId);
    } else {
      // @effect-diagnostics-next-line globalTimers:off -- 50ms client-side batch coalescing window
      const nextTimer = setTimeout(() => {
        this.timerByEnv.delete(environmentId);
        this.flushEnvironment(environmentId);
      }, CLIENT_BATCH_WINDOW_MS);
      this.timerByEnv.set(environmentId, nextTimer);
    }

    const generationAtStart = this.generationByEnv.get(environmentId);
    void this.execute(environmentId, urls, false)
      .then((result) => {
        if (!result) return;
        if (
          generationAtStart !== undefined &&
          this.generationByEnv.get(environmentId) !== generationAtStart
        ) {
          return;
        }
        const updatedKeys: string[] = [];
        for (const item of result.items) {
          const key = this.cacheKey(environmentId, item.url);
          if (item.status !== "error") {
            this.setResolved(key, item);
          }
          this.inFlightKeys.delete(key);
          updatedKeys.push(key);
        }
        if (updatedKeys.length > 0) {
          this.notifyKeys(updatedKeys);
        }
      })
      .finally(() => {
        const remainingKeys: string[] = [];
        for (const url of urls) {
          const key = this.cacheKey(environmentId, url);
          if (this.inFlightKeys.delete(key)) {
            remainingKeys.push(key);
          }
        }
        if (remainingKeys.length > 0) {
          this.notifyKeys(remainingKeys);
        }
      });
  }
}
