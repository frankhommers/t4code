import { reportAtomCommandResult, settlePromise } from "../state/runtime.ts";

/**
 * The slice of a Clerk instance the account service needs. Clerk emits on
 * every resource change (token refreshes, profile edits), so the service
 * dedupes emissions down to account changes.
 */
export interface CloudAccountSource {
  readonly addListener: (
    listener: (resources: {
      readonly client?: { readonly id?: string | null | undefined } | null | undefined;
      readonly user?: { readonly id: string } | null | undefined;
    }) => void,
  ) => () => void;
  /**
   * Optional Clerk sign-out entry points wrapped while attached so explicit
   * user sign-out is distinguished from passive session expiration.
   */
  signOut?: (...args: ReadonlyArray<never>) => Promise<unknown>;
  readonly clerkjs?:
    | {
        signOut?: (...args: ReadonlyArray<never>) => Promise<unknown>;
      }
    | null
    | undefined;
}

export interface CloudAccountPersistence {
  readonly readLastAccountId: () => string | null | Promise<string | null>;
  readonly writeLastAccountId: (accountId: string | null) => void | Promise<void>;
  /**
   * Optional marker written synchronously while an explicit `signOut()` runs so
   * browser reloads/redirects during sign-out still complete full cleanup on launch.
   */
  readonly readPendingExplicitSignOut?: () => boolean | Promise<boolean>;
  readonly writePendingExplicitSignOut?: (pending: boolean) => void | Promise<void>;
}

/**
 * Clerk's load status cannot prove its API answered: offline it emits an
 * id-less client, and a failed launch fetch emits a "client_init" placeholder
 * built from the session cookie. Only a real /v1/client response has an id.
 */
const isClientFromClerkApi = (
  client: { readonly id?: string | null | undefined } | null | undefined,
) => Boolean(client?.id) && client?.id !== "client_init";

interface CloudAccountSignIn {
  readonly _tag: "SignIn";
  readonly accountId: string;
  /** Signed-in account being replaced; its data is removed before activation. */
  readonly switchFromAccountId: string | null;
  readonly isAccountTransition: boolean;
}

export type CloudAccountStep =
  | { readonly _tag: "None" }
  | {
      readonly _tag: "SignOut";
      /** Account whose data is removed; null removes data of any account. */
      readonly previousAccountId: string | null;
      readonly isAccountTransition: boolean;
    }
  | CloudAccountSignIn;

/**
 * `previous` is undefined until Clerk's first emission. A first emission that
 * is signed out still cleans up, so data left by an account that signed out
 * while the app was closed does not linger. The service only plans that step
 * once Clerk's API has confirmed the sign-out.
 */
export function planCloudAccountStep(
  previous: string | null | undefined,
  next: string | null,
): CloudAccountStep {
  if (previous === next) return { _tag: "None" };
  const isAccountTransition = previous !== undefined;
  if (next === null) {
    return { _tag: "SignOut", previousAccountId: previous ?? null, isAccountTransition };
  }
  return {
    _tag: "SignIn",
    accountId: next,
    switchFromAccountId: previous ?? null,
    isAccountTransition,
  };
}

export interface CloudAccountHandlers<S extends CloudAccountSource> {
  /** Synchronously drops every credential so nothing reads the old account during cleanup. */
  readonly deactivate: () => void;
  readonly cleanUp: (input: {
    readonly source: S;
    readonly accountId: string | null;
    /** Whether `accountId` finished activating, so per-account registrations exist. */
    readonly wasActive: boolean;
  }) => Promise<void>;
  /**
   * Cleanup for passive session expiration (e.g. Clerk 7-day expiry or signed-out
   * cold start). Clears cached relay tokens while preserving saved relay
   * environments for the same account. Falls back to `cleanUp` when omitted.
   */
  readonly onSessionExpired?: (input: {
    readonly source: S;
    readonly accountId: string | null;
    readonly wasActive: boolean;
  }) => Promise<void>;
  /** Persists last signed-in account ownership across restarts. */
  readonly persistence?: CloudAccountPersistence;
  /** Async work that must finish before the session is visible (draft restore etc.). */
  readonly prepare?: (input: {
    readonly source: S;
    readonly accountId: string;
    readonly isCurrent: () => boolean;
  }) => Promise<void>;
  readonly activate: (input: {
    readonly source: S;
    readonly accountId: string;
    readonly isAccountTransition: boolean;
    /** True when re-authenticating the same account after a passive expiry. */
    readonly isSameAccountReconnect: boolean;
  }) => void;
  readonly onSignOutTransition?: () => void;
  readonly onStateChange?: (state: CloudAccountState) => void;
  /** Releases credentials when the service stops observing a Clerk instance. */
  readonly detach: () => void;
}

export type CloudAccountState =
  | { readonly _tag: "Unobserved" }
  | { readonly _tag: "SignedOut" }
  | { readonly _tag: "Activating"; readonly accountId: string }
  | { readonly _tag: "Active"; readonly accountId: string }
  /**
   * Activation rejected. The next emission for the same account retries the
   * original step, so a transient failure recovers on Clerk's next resource
   * change (token refreshes emit regularly) without re-requesting onboarding.
   */
  | {
      readonly _tag: "Failed";
      readonly accountId: string;
      readonly step: CloudAccountSignIn;
      readonly wasActive: boolean;
    };

export interface CloudAccountService<S extends CloudAccountSource> {
  /**
   * Observes `source` until the returned function runs. Attaching while another
   * source is attached detaches that one first.
   */
  readonly attach: (source: S) => () => void;
  /**
   * Marks the current or imminent sign-out as user-initiated (e.g. from native
   * mobile profile UI that bypasses JS `clerk.signOut`) so saved relay
   * environments are removed.
   */
  readonly confirmExplicitSignOut: () => void;
  readonly getState: () => CloudAccountState;
}

type SignOutFn = (...args: ReadonlyArray<never>) => Promise<unknown>;
interface SignOutTarget {
  signOut?: SignOutFn;
}

const EXPLICIT_SIGNOUT_SETTLE_TIMEOUT_MS = 1_000;

export function createCloudAccountService<S extends CloudAccountSource>(
  handlers: CloudAccountHandlers<S>,
): CloudAccountService<S> {
  let attached: {
    readonly source: S;
    readonly unsubscribe: () => void;
    readonly wrappedTargets: Map<SignOutTarget, SignOutFn>;
  } | null = null;
  let state: CloudAccountState = { _tag: "Unobserved" };
  // Bumped on every account change so a superseded activation never applies.
  let generation = 0;
  let tail: Promise<void> = Promise.resolve();
  let lastKnownAccountId: string | null = null;
  let explicitSignOutDepth = 0;
  let explicitSignOutPending = false;
  let explicitSignOutResetTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingPassiveSignOut: {
    readonly generation: number;
    readonly source: S;
    readonly accountId: string | null;
    readonly wasActive: boolean;
  } | null = null;

  const setState = (next: CloudAccountState) => {
    state = next;
    handlers.onStateChange?.(next);
  };

  const clearExplicitSignOutTimer = () => {
    if (explicitSignOutResetTimer !== null) {
      clearTimeout(explicitSignOutResetTimer);
      explicitSignOutResetTimer = null;
    }
  };

  const writePendingExplicitSignOut = (pending: boolean) => {
    const writer = handlers.persistence?.writePendingExplicitSignOut;
    if (!writer) return;
    try {
      const result = writer(pending);
      if (result && typeof (result as Promise<void>).catch === "function") {
        void (result as Promise<void>).catch(() => undefined);
      }
    } catch {
      // Ignore best-effort storage errors so sign-out/sign-in flow is never blocked.
    }
  };

  const writeLastAccountIdSafe = async (accountId: string | null) => {
    const writer = handlers.persistence?.writeLastAccountId;
    if (!writer) return;
    try {
      await writer(accountId);
    } catch {
      // Ignore best-effort storage errors so sign-in/cleanup completion is never blocked.
    }
  };

  const readLastAccountIdSafe = async (): Promise<string | null> => {
    const reader = handlers.persistence?.readLastAccountId;
    if (!reader) return null;
    try {
      return await reader();
    } catch {
      return null;
    }
  };

  const readPendingExplicitSignOutSafe = async (): Promise<boolean> => {
    const reader = handlers.persistence?.readPendingExplicitSignOut;
    if (!reader) return false;
    try {
      return Boolean(await reader());
    } catch {
      return false;
    }
  };

  const enqueue = (label: string, operation: () => Promise<void>) => {
    const run = tail.then(operation, operation);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    void settlePromise(() => run).then((result) => reportAtomCommandResult(result, { label }));
  };

  const observedAccount = (): string | null | undefined => {
    switch (state._tag) {
      case "Unobserved":
        return undefined;
      case "SignedOut":
        return null;
      default:
        return state.accountId;
    }
  };

  const wrapSignOutTarget = (
    wrappedTargets: Map<SignOutTarget, SignOutFn>,
    target: SignOutTarget | null | undefined,
  ) => {
    if (!target || typeof target.signOut !== "function" || wrappedTargets.has(target)) return;
    const original = target.signOut;
    const wrapped: SignOutFn = async (...args) => {
      explicitSignOutDepth += 1;
      explicitSignOutPending = true;
      clearExplicitSignOutTimer();
      writePendingExplicitSignOut(true);
      let threw = false;
      try {
        return await original.apply(target, [...args]);
      } catch (error) {
        threw = true;
        throw error;
      } finally {
        explicitSignOutDepth = Math.max(0, explicitSignOutDepth - 1);
        if (explicitSignOutDepth === 0 && state._tag !== "SignedOut") {
          if (threw) {
            explicitSignOutPending = false;
            writePendingExplicitSignOut(false);
          } else {
            // Keep the flag briefly in case Clerk emits asynchronously or the browser is unloading;
            // clear it if signOut was a no-op (e.g. removing a different session in multi-session mode).
            clearExplicitSignOutTimer();
            // @effect-diagnostics-next-line globalTimers:off - Settles explicit sign-out latch outside an Effect runtime.
            explicitSignOutResetTimer = setTimeout(() => {
              explicitSignOutResetTimer = null;
              if (explicitSignOutDepth === 0 && state._tag !== "SignedOut") {
                explicitSignOutPending = false;
                writePendingExplicitSignOut(false);
              }
            }, EXPLICIT_SIGNOUT_SETTLE_TIMEOUT_MS);
          }
        }
      }
    };
    try {
      target.signOut = wrapped;
      wrappedTargets.set(target, original);
    } catch {
      // Ignore read-only test mocks.
    }
  };

  const activate = (source: S, step: CloudAccountSignIn, wasActive: boolean) => {
    const activation = generation;
    const isCurrent = () => activation === generation;
    clearExplicitSignOutTimer();
    explicitSignOutPending = false;
    pendingPassiveSignOut = null;
    setState({ _tag: "Activating", accountId: step.accountId });
    const deactivatedSynchronously =
      step.switchFromAccountId !== null ||
      (lastKnownAccountId !== null && lastKnownAccountId !== step.accountId);
    if (deactivatedSynchronously) {
      handlers.deactivate();
    }
    enqueue("cloud account activation", async () => {
      let isSameAccountReconnect = false;
      try {
        const previousOwner =
          step.switchFromAccountId ?? lastKnownAccountId ?? (await readLastAccountIdSafe());
        if (!isCurrent()) return;
        const switchFromAccountId =
          previousOwner !== null && previousOwner !== step.accountId ? previousOwner : null;
        isSameAccountReconnect = step.isAccountTransition && previousOwner === step.accountId;
        if (switchFromAccountId !== null) {
          if (!deactivatedSynchronously) {
            handlers.deactivate();
          }
          await handlers.cleanUp({
            source,
            accountId: switchFromAccountId,
            wasActive: step.switchFromAccountId !== null ? wasActive : false,
          });
          if (lastKnownAccountId === switchFromAccountId) {
            lastKnownAccountId = null;
          }
          await writeLastAccountIdSafe(null);
        }
        writePendingExplicitSignOut(false);
        if (!isCurrent()) return;
        await handlers.prepare?.({ source, accountId: step.accountId, isCurrent });
        if (!isCurrent()) return;
        lastKnownAccountId = step.accountId;
        await writeLastAccountIdSafe(step.accountId);
      } catch (error) {
        if (isCurrent()) {
          setState({ _tag: "Failed", accountId: step.accountId, step, wasActive });
        }
        throw error;
      }
      if (!isCurrent()) return;
      setState({ _tag: "Active", accountId: step.accountId });
      handlers.activate({
        source,
        accountId: step.accountId,
        isAccountTransition: step.isAccountTransition,
        isSameAccountReconnect,
      });
    });
  };

  const observe = (source: S, next: string | null) => {
    const previousState = state;
    if (previousState._tag === "Failed" && previousState.accountId === next) {
      generation += 1;
      activate(source, previousState.step, previousState.wasActive);
      return;
    }
    const step = planCloudAccountStep(observedAccount(), next);
    if (step._tag === "None") return;
    generation += 1;
    const currentGeneration = generation;
    const wasActive = previousState._tag === "Active";

    if (step._tag === "SignOut") {
      setState({ _tag: "SignedOut" });
      if (step.isAccountTransition) handlers.onSignOutTransition?.();
      handlers.deactivate();
      const wasExplicit = explicitSignOutPending;
      explicitSignOutPending = false;
      clearExplicitSignOutTimer();
      const passiveAccountId = step.previousAccountId ?? lastKnownAccountId;
      if (!wasExplicit && handlers.onSessionExpired !== undefined) {
        pendingPassiveSignOut = {
          generation: currentGeneration,
          source,
          accountId: passiveAccountId,
          wasActive,
        };
      } else {
        pendingPassiveSignOut = null;
      }
      enqueue("cloud account cleanup", async () => {
        const persistedExplicit = !wasExplicit ? await readPendingExplicitSignOutSafe() : false;
        const shouldCleanUp =
          wasExplicit || persistedExplicit || handlers.onSessionExpired === undefined;
        if (!shouldCleanUp) {
          await handlers.onSessionExpired?.({
            source,
            accountId: step.previousAccountId,
            wasActive,
          });
          return;
        }
        if (pendingPassiveSignOut?.generation === currentGeneration) {
          pendingPassiveSignOut = null;
        }
        const cleanupAccountId =
          step.previousAccountId ??
          (persistedExplicit ? (lastKnownAccountId ?? (await readLastAccountIdSafe())) : null);
        await handlers.cleanUp({ source, accountId: cleanupAccountId, wasActive });
        if (lastKnownAccountId === cleanupAccountId || cleanupAccountId === null) {
          lastKnownAccountId = null;
        }
        await writeLastAccountIdSafe(null);
        writePendingExplicitSignOut(false);
      });
      return;
    }

    activate(source, step, wasActive);
  };

  const confirmExplicitSignOut = () => {
    if (state._tag === "SignedOut") {
      const passive = pendingPassiveSignOut;
      if (!passive) return;
      pendingPassiveSignOut = null;
      enqueue("cloud account cleanup", async () => {
        if (generation !== passive.generation) return;
        const cleanupAccountId =
          passive.accountId ?? lastKnownAccountId ?? (await readLastAccountIdSafe());
        await handlers.cleanUp({
          source: passive.source,
          accountId: cleanupAccountId,
          wasActive: passive.wasActive,
        });
        if (generation === passive.generation) {
          lastKnownAccountId = null;
        }
        await writeLastAccountIdSafe(null);
        writePendingExplicitSignOut(false);
      });
      return;
    }
    explicitSignOutPending = true;
    clearExplicitSignOutTimer();
    writePendingExplicitSignOut(true);
  };

  const detach = () => {
    if (!attached) return;
    attached.unsubscribe();
    for (const [target, original] of attached.wrappedTargets) {
      try {
        target.signOut = original;
      } catch {
        // Ignore read-only test mocks.
      }
    }
    attached = null;
    generation += 1;
    clearExplicitSignOutTimer();
    explicitSignOutDepth = 0;
    explicitSignOutPending = false;
    pendingPassiveSignOut = null;
    lastKnownAccountId = null;
    setState({ _tag: "Unobserved" });
    handlers.detach();
  };

  return {
    attach(source) {
      detach();
      const wrappedTargets = new Map<SignOutTarget, SignOutFn>();
      wrapSignOutTarget(wrappedTargets, source);
      wrapSignOutTarget(wrappedTargets, source.clerkjs);
      const current = {
        source,
        wrappedTargets,
        unsubscribe: source.addListener((resources) => {
          wrapSignOutTarget(wrappedTargets, source.clerkjs);
          // Clerk reports `user: undefined` until it loads; pending sessions
          // still carry a user and count as signed in.
          if (resources.user === undefined) return;
          const next = resources.user?.id ?? null;
          // An unreachable Clerk API at launch looks signed out; stay unobserved
          // until Clerk confirms it, so saved environments survive offline starts.
          if (
            next === null &&
            state._tag === "Unobserved" &&
            !isClientFromClerkApi(resources.client)
          ) {
            return;
          }
          observe(source, next);
        }),
      };
      attached = current;
      return () => {
        if (attached === current) detach();
      };
    },
    confirmExplicitSignOut,
    getState: () => state,
  };
}
