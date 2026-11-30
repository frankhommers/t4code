import {
  type EnvironmentId,
  type OrchestrationV2LinkOrigin,
  type OrchestrationV2ThreadHandoff,
  type ThreadId,
  isMovedThreadId,
  linkOriginIsFenced,
  resolveEnvironmentLabel,
  type OrchestrationV2ThreadShell,
  type PeerLinkSummary,
  type PeerLinkThreadInput,
  WS_METHODS,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  followLinkedThread,
  keepLinkedThreadView,
  type LinkedThreadView,
} from "../linkedThread.ts";
import { request, subscribe } from "../rpc/client.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  followStreamInEnvironment,
} from "./runtime.ts";

/** The environment a client reads through, and the linked environment's thread it reads. */
export interface LinkedThreadViewTarget {
  readonly environmentId: EnvironmentId;
  readonly input: PeerLinkThreadInput;
}

const threadViewKey = ({ environmentId, input }: LinkedThreadViewTarget) =>
  JSON.stringify({
    environmentId,
    input: { environmentId: input.environmentId, threadId: input.threadId },
  });

export function createPeerLinkEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const list = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:peer-links:list",
    tag: WS_METHODS.peerLinksList,
    // Listing probes every linked environment, so a list stays fresh briefly.
    staleTimeMs: 10_000,
  });
  // Names only, for opening linked threads with thread read access; it probes nothing.
  const names = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:peer-links:names",
    tag: WS_METHODS.peerLinksNames,
    staleTimeMs: 10_000,
  });
  const refreshLinks = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    Effect.sync(() => {
      registry.refresh(list({ environmentId, input: {} }));
      registry.refresh(names({ environmentId, input: {} }));
    });
  /**
   * What a view of the thread last showed. It outlives the subscription for a while, so coming
   * back to the view shows the thread at once while the stream starts again.
   */
  const lastThreadView = Atom.family((key: string) =>
    Atom.make<LinkedThreadView | null>(null).pipe(
      Atom.setIdleTTL(5 * 60_000),
      Atom.withLabel(`environment-data:peer-links:last-thread-view:${key}`),
    ),
  );
  /**
   * A linked environment's thread, streamed while a view reads it. The subscription ends with its
   * last reader, which closes the stream at the linked environment too.
   */
  const threadView = Atom.family((key: string) => {
    const { environmentId, input } = JSON.parse(key) as LinkedThreadViewTarget;
    const kept = lastThreadView(key);
    const stream = runtime
      .atom(({ registry }) =>
        followStreamInEnvironment(
          environmentId,
          Stream.suspend(() =>
            followLinkedThread({
              items: subscribe(WS_METHODS.peerLinksSubscribeThread, input),
              historyPage: (cursor) =>
                request(WS_METHODS.peerLinksThreadHistoryPage, { ...input, cursor }),
              previous: registry.get(kept),
            }),
          ),
        ),
      )
      .pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-data:peer-links:thread-stream:${key}`));
    return Atom.readable(
      (get) => {
        const live = get(stream);
        if (AsyncResult.isSuccess(live)) {
          get.set(kept, keepLinkedThreadView(get.once(kept), live.value));
        }
        return live;
      },
      (refresh) => refresh(stream),
    ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-data:peer-links:thread-view:${key}`));
  });
  return {
    list,
    names,
    /**
     * Rereads `environmentId`'s link names when they lack one of `wanted`, however fresh they
     * are. Links made elsewhere (the CLI, another client, a batch) are not pushed, so a reader
     * that meets a machine the names lack asks once more; a read under way already answers it.
     */
    refreshNamesLacking: (
      registry: AtomRegistry.AtomRegistry,
      environmentId: EnvironmentId,
      wanted: ReadonlyArray<EnvironmentId>,
    ) => {
      const atom = names({ environmentId, input: {} });
      const result = registry.get(atom);
      if (!AsyncResult.isSuccess(result) || result.waiting) return;
      const known = new Set(result.value.links.map((link) => link.environmentId));
      if (wanted.every((id) => known.has(id))) return;
      registry.refresh(atom);
    },
    link: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:peer-links:link",
      tag: WS_METHODS.peerLinksLink,
      onSuccess: ({ environmentId }, registry) => refreshLinks(registry, environmentId),
    }),
    // Leaves the list alone: a batch refreshes it once, when it ends (`runLinkBatch`).
    linkInBatch: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:peer-links:link-in-batch",
      tag: WS_METHODS.peerLinksLink,
    }),
    unlink: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:peer-links:unlink",
      tag: WS_METHODS.peerLinksUnlink,
      onSuccess: ({ environmentId }, registry) => refreshLinks(registry, environmentId),
    }),
    threadView: (target: LinkedThreadViewTarget) => threadView(threadViewKey(target)),
    lastThreadView: (target: LinkedThreadViewTarget) => lastThreadView(threadViewKey(target)),
    /** One item of a linked environment's thread in full, for a row the reader opened. */
    threadItem: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:peer-links:thread-item",
      tag: WS_METHODS.peerLinksThreadItem,
      idleTtlMs: 0,
    }),
    /** Asks for a one-time pairing with a linked environment. Its answer is a credential: never cached. */
    pairClient: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:peer-links:pair-client",
      tag: WS_METHODS.peerLinksPairClient,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input.environmentId]),
      },
    }),
    /** Asks for a pairing code from a linked environment, to link another one there. Never cached. */
    pairLink: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:peer-links:pair-link",
      tag: WS_METHODS.peerLinksPairLink,
    }),
    // An agent's link card. One answer per card at a time.
    answerRequest: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:peer-links:answer-request",
      tag: WS_METHODS.peerLinksAnswerRequest,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([environmentId, input.threadId, input.turnItemId]),
      },
      onSuccess: ({ environmentId }, registry) => refreshLinks(registry, environmentId),
    }),
  };
}

/** Moving threads to linked environments, as one environment's server does it. */
export function createThreadHandoffEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  options?: {
    /** Reads the source thread's live handoff state so mid-turn confirmations auto-adopt on departure. */
    readonly threadHandoffAtom?: (
      environmentId: EnvironmentId,
      threadId: ThreadId,
    ) => Atom.Atom<OrchestrationV2ThreadHandoff | null | undefined>;
  },
) {
  const sameThread = {
    mode: "singleFlight" as const,
    key: (target: {
      readonly environmentId: EnvironmentId;
      readonly input: { threadId: string };
    }) => JSON.stringify([target.environmentId, target.input.threadId]),
  };
  const adopt = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:thread-handoff:adopt",
    tag: WS_METHODS.threadHandoffAdopt,
    concurrency: sameThread,
  });
  const pendingAdoptions = new Map<string, () => void>();
  const pendingKey = (environmentId: EnvironmentId, threadId: ThreadId) =>
    `${environmentId}\0${threadId}`;
  const watchPendingAdoption = (
    registry: AtomRegistry.AtomRegistry,
    sourceEnvironmentId: EnvironmentId,
    sourceThreadId: ThreadId,
    handoffId: string,
  ) => {
    const key = pendingKey(sourceEnvironmentId, sourceThreadId);
    pendingAdoptions.get(key)?.();
    const atomFactory = options?.threadHandoffAtom;
    if (atomFactory === undefined) return;
    const atom = atomFactory(sourceEnvironmentId, sourceThreadId);
    let seen = false;
    let settled = false;
    let unsubscribe: (() => void) | undefined;
    const stop = () => {
      if (settled) return;
      settled = true;
      unsubscribe?.();
      if (pendingAdoptions.get(key) === stop) pendingAdoptions.delete(key);
    };
    const check = (current: OrchestrationV2ThreadHandoff | null | undefined) => {
      if (settled) return;
      if (current?.handoffId === handoffId) {
        seen = true;
        if (current.state === "departed") {
          stop();
          void Effect.runPromise(
            adopt
              .run(registry, {
                environmentId: current.environmentId,
                input: { threadId: current.threadId },
              })
              .pipe(Effect.ignore),
          );
        } else if (current.state === "failed") {
          stop();
        }
        return;
      }
      if (seen) stop();
    };
    pendingAdoptions.set(key, stop);
    unsubscribe = registry.subscribe(atom, check);
    if (settled) unsubscribe();
    else check(registry.get(atom));
  };
  return {
    adopt,
    options: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:thread-handoff:options",
      tag: WS_METHODS.threadHandoffOptions,
      // Each read asks every linked environment for a matching project.
      staleTimeMs: 15_000,
    }),
    start: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:thread-handoff:start",
      tag: WS_METHODS.threadHandoffStart,
      concurrency: sameThread,
      // The user who moved the thread makes it theirs where it landed, when this client has
      // its own connection there. Otherwise the thread offers that itself once they open it.
      onSuccess: (target, registry, moved) => {
        if (moved.state === "departed") {
          return adopt
            .run(registry, {
              environmentId: moved.environmentId,
              input: { threadId: moved.threadId },
            })
            .pipe(Effect.ignore);
        }
        if (moved.state === "pending" || moved.state === "departing") {
          return Effect.sync(() =>
            watchPendingAdoption(
              registry,
              target.environmentId,
              target.input.threadId,
              moved.handoffId,
            ),
          );
        }
        return Effect.void;
      },
    }),
    cancel: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:thread-handoff:cancel",
      tag: WS_METHODS.threadHandoffCancel,
      concurrency: sameThread,
      onSuccess: (target) =>
        target.input.turnItemId === undefined
          ? Effect.sync(() => {
              pendingAdoptions.get(pendingKey(target.environmentId, target.input.threadId))?.();
            })
          : Effect.void,
    }),
  };
}

const LINK_CLIENT_BRAND_PREFIX = /^(?:T3|T4)\s+Code\s*·\s*/i;

type EnvironmentLabelConfig = Parameters<typeof resolveEnvironmentLabel>[0];

/**
 * Resolves a link origin's display label: prefers the current environment label (including
 * user renames) and strips any stored `T3 Code · ` / `T4 Code · ` OAuth client prefix.
 */
export function resolveLinkOriginLabel(
  origin: Pick<OrchestrationV2LinkOrigin, "label" | "environmentId"> | null | undefined,
  configs?: ReadonlyMap<EnvironmentId, EnvironmentLabelConfig>,
): string {
  if (origin == null) return "";
  const stripped = origin.label.replace(LINK_CLIENT_BRAND_PREFIX, "").trim() || origin.label;
  if (configs === undefined) return stripped;
  if (origin.environmentId !== undefined) {
    const matched = configs.get(origin.environmentId);
    if (matched != null) return resolveEnvironmentLabel(matched, stripped);
  }
  for (const config of configs.values()) {
    if (config?.environment?.label?.trim() === stripped) {
      return resolveEnvironmentLabel(config, stripped);
    }
  }
  return stripped;
}

type ThreadHandoff = NonNullable<OrchestrationV2ThreadShell["handoff"]>;

/**
 * Whether a thread was moved here over a link below full access and nobody here has taken it
 * over yet: its agent may still change only what that link started.
 */
export const threadAwaitsAdoption = (thread: {
  readonly id: string;
  readonly linkOrigin?: OrchestrationV2ThreadShell["linkOrigin"] | null;
}): boolean =>
  isMovedThreadId(thread.id) && thread.linkOrigin != null && linkOriginIsFenced(thread.linkOrigin);

/** A thread can start a move unless one is waiting, under way or done. */
export const threadCanStartHandoff = (handoff: ThreadHandoff | null | undefined): boolean =>
  handoff == null || handoff.state === "failed";

/**
 * The machine a move starts on before the user picks: `preferred` while it can take the thread,
 * else the only one that can. Several with no preference leave the choice blank.
 */
export const defaultHandoffTarget = <
  Option extends {
    readonly environmentId: EnvironmentId;
    readonly reason: string | null;
    readonly projectSelectionRequired?: boolean;
  },
>(
  options: ReadonlyArray<Option>,
  preferred: EnvironmentId | null | undefined,
): Option | undefined => {
  const movable = options.filter(
    (option) => option.reason === null || option.projectSelectionRequired,
  );
  return (
    movable.find((option) => option.environmentId === preferred) ??
    (movable.length === 1 ? movable[0] : undefined)
  );
};

/** The copy left behind takes no messages once the move is under way. */
export const threadHandoffClosesComposer = (
  handoff: ThreadHandoff | null | undefined,
): handoff is Extract<ThreadHandoff, { state: "departing" | "departed" }> =>
  handoff?.state === "departing" || handoff?.state === "departed";

const EXPIRY_WARNING_DAYS = 5;

export type PeerLinkHealth =
  | { readonly kind: "reachable"; readonly expiresInDays: number | null }
  | { readonly kind: "unreachable"; readonly detail: string | null }
  | { readonly kind: "failing"; readonly detail: string }
  | { readonly kind: "expired" };

/**
 * Listing only checks that the peer answers, so a link whose last call failed
 * (the peer revoked it, say) is `failing` with the recorded reason; the next
 * successful call clears it.
 */
export function peerLinkHealth(link: PeerLinkSummary, now: DateTime.Utc): PeerLinkHealth {
  if (link.status === "expired" || DateTime.isLessThanOrEqualTo(link.expiresAt, now)) {
    return { kind: "expired" };
  }
  if (link.status === "unreachable") return { kind: "unreachable", detail: link.lastError };
  if (link.lastError !== null) return { kind: "failing", detail: link.lastError };
  const days = Math.ceil(Duration.toDays(DateTime.distance(now, link.expiresAt)));
  return { kind: "reachable", expiresInDays: days <= EXPIRY_WARNING_DAYS ? days : null };
}

/** A linked machine, and the environment that can get a pairing code from it. */
export interface LinkThroughRoute {
  readonly viaEnvironmentId: EnvironmentId;
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly urls: ReadonlyArray<string>;
}

/**
 * The machines `sourceEnvironmentId` can link to without a pasted code: those another of the
 * client's environments reaches over a full-access link that answers. `hosts` are environments
 * the client is connected to and manages access on, the only ones it may ask.
 */
export function linkThroughRoutes(input: {
  readonly sourceEnvironmentId: EnvironmentId;
  readonly hosts: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly links: ReadonlyArray<PeerLinkSummary>;
  }>;
  readonly now: DateTime.Utc;
}): ReadonlyMap<EnvironmentId, LinkThroughRoute> {
  const routes = new Map<EnvironmentId, LinkThroughRoute>();
  for (const host of input.hosts) {
    if (host.environmentId === input.sourceEnvironmentId) continue;
    for (const link of host.links) {
      if (
        link.environmentId === input.sourceEnvironmentId ||
        link.access !== "full-access" ||
        routes.has(link.environmentId) ||
        peerLinkHealth(link, input.now).kind !== "reachable"
      ) {
        continue;
      }
      routes.set(link.environmentId, {
        viaEnvironmentId: host.environmentId,
        environmentId: link.environmentId,
        label: link.label,
        urls: link.urls,
      });
    }
  }
  return routes;
}

export interface ThreadHandoffNotice {
  readonly tone: "info" | "error";
  readonly title: string;
  readonly detail: string | null;
  /** The thread is already moving or moved, so the composer must refuse new sends. */
  readonly blocksSend: boolean;
  /** Pending waits for the running turn; failed stays visible until dismissed or retried. */
  readonly canCancel: boolean;
  /** The remote thread to open once the handoff has departed. */
  readonly openTarget: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly label: string;
  } | null;
}

export function threadHandoffNotice(
  handoff: OrchestrationV2ThreadHandoff | null | undefined,
  resolve: MFunctionType = mFallback,
): ThreadHandoffNotice | null {
  if (!handoff) return null;
  const label = handoff.label || handoff.environmentId;
  switch (handoff.state) {
    case "pending":
      return {
        tone: "info",
        title: resolve(msg("Moving to {label} when this turn ends", { label })),
        detail: resolve(msg("Send a message to keep it here instead.")),
        blocksSend: false,
        canCancel: true,
        openTarget: null,
      };
    case "departing":
      return {
        tone: "info",
        title: resolve(msg("Moving to {label}…", { label })),
        detail: null,
        blocksSend: true,
        canCancel: false,
        openTarget: null,
      };
    case "departed":
      return {
        tone: "info",
        title: resolve(msg("This thread continues on {label}", { label })),
        detail: resolve(msg("This copy is read-only.")),
        blocksSend: true,
        canCancel: false,
        openTarget: { environmentId: handoff.environmentId, threadId: handoff.threadId, label },
      };
    case "failed":
      return {
        tone: "error",
        title: resolve(msg("Could not move to {label}", { label })),
        detail: handoff.lastError,
        blocksSend: false,
        canCancel: true,
        openTarget: null,
      };
  }
}
