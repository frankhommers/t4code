export type ClerkAuthLoadState = "idle" | "loading" | "ready" | "error";

export type ClerkRecoveryWakeReason = "online" | "network-changed" | "foreground" | "manual";

export interface RecoverableClerkInstance {
  readonly status?: string;
  readonly loaded?: boolean;
  readonly on?: (
    event: "status",
    listener: (status: string) => void,
    options?: { readonly notify?: boolean },
  ) => void;
  readonly off?: (event: "status", listener: (status: string) => void) => void;
  readonly __internal_reloadInitialResources?: () => Promise<unknown>;
}

export interface ClerkLoadRecoveryOptions {
  readonly clerk: RecoverableClerkInstance;
  readonly onStateChange?: (state: ClerkAuthLoadState) => void;
  readonly onRetryError?: (error: unknown) => void;
  readonly isOnline?: () => boolean;
  readonly now?: () => number;
  readonly setTimeoutFn?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  readonly clearTimeoutFn?: (handle: ReturnType<typeof setTimeout>) => void;
  readonly initialDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly stuckLoadingNudgeMs?: number;
}

export interface ClerkLoadRecoveryController {
  readonly getState: () => ClerkAuthLoadState;
  readonly wake: (reason: ClerkRecoveryWakeReason) => Promise<boolean>;
  readonly retryNow: () => Promise<boolean>;
  readonly dispose: () => void;
}

const DEFAULT_INITIAL_DELAY_MS = 2_000;
const DEFAULT_MAX_DELAY_MS = 30_000;
const DEFAULT_STUCK_LOADING_NUDGE_MS = 5_000;
const NON_RETRYABLE_CLERK_ERROR_CODES = new Set([
  "unsupported_app_version",
  "native_api_disabled",
  "publishable_key_not_valid",
]);

function isNonRetryableClerkError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as {
    readonly status?: unknown;
    readonly code?: unknown;
    readonly errors?: unknown;
  };
  if (candidate.status === 403) return true;
  if (typeof candidate.code === "string" && NON_RETRYABLE_CLERK_ERROR_CODES.has(candidate.code)) {
    return true;
  }
  if (Array.isArray(candidate.errors)) {
    return candidate.errors.some(
      (entry) =>
        typeof entry === "object" &&
        entry !== null &&
        typeof (entry as { readonly code?: unknown }).code === "string" &&
        NON_RETRYABLE_CLERK_ERROR_CODES.has((entry as { readonly code: string }).code),
    );
  }
  return false;
}

function normalizeClerkStatus(
  clerk: RecoverableClerkInstance,
  rawStatus?: string,
): ClerkAuthLoadState {
  const status = rawStatus ?? clerk.status;
  if (status === "ready" || status === "degraded" || clerk.loaded === true) return "ready";
  if (status === "error") return "error";
  return "loading";
}

/**
 * Automatically retries Clerk's initial resource fetch when startup hits a DNS/TLS
 * or offline error, and wakes immediately on network recovery, foregrounding, or manual retry.
 */
export function createClerkLoadRecovery(
  options: ClerkLoadRecoveryOptions,
): ClerkLoadRecoveryController {
  const {
    clerk,
    onStateChange,
    onRetryError,
    isOnline = () => true,
    now = () => globalThis.performance.now(),
    setTimeoutFn = globalThis.setTimeout,
    clearTimeoutFn = globalThis.clearTimeout,
    initialDelayMs = DEFAULT_INITIAL_DELAY_MS,
    maxDelayMs = DEFAULT_MAX_DELAY_MS,
    stuckLoadingNudgeMs = DEFAULT_STUCK_LOADING_NUDGE_MS,
  } = options;

  const startedAtMs = now();
  let disposed = false;
  let state: ClerkAuthLoadState = normalizeClerkStatus(clerk);
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let failureCount = 0;
  let autoRetryPaused = false;
  let inFlight: Promise<boolean> | null = null;

  const clearRetryTimer = () => {
    if (retryTimer !== null) {
      clearTimeoutFn(retryTimer);
      retryTimer = null;
    }
  };

  const setState = (next: ClerkAuthLoadState) => {
    if (state === next) return;
    state = next;
    onStateChange?.(next);
  };

  const scheduleBackoffRetry = () => {
    if (
      disposed ||
      autoRetryPaused ||
      state !== "error" ||
      retryTimer !== null ||
      inFlight !== null
    ) {
      return;
    }
    if (!isOnline()) return;
    const delay = Math.min(initialDelayMs * 2 ** failureCount, maxDelayMs);
    retryTimer = setTimeoutFn(() => {
      retryTimer = null;
      if (disposed || autoRetryPaused || state !== "error" || !isOnline()) return;
      void attemptReload();
    }, delay);
  };

  const attemptReload = (): Promise<boolean> => {
    if (disposed) return Promise.resolve(false);
    if (state === "ready" || normalizeClerkStatus(clerk) === "ready") {
      clearRetryTimer();
      setState("ready");
      return Promise.resolve(true);
    }
    if (typeof clerk.__internal_reloadInitialResources !== "function") {
      return Promise.resolve(false);
    }
    if (inFlight !== null) return inFlight;

    clearRetryTimer();
    let run: Promise<boolean> | null = null;
    run = (async () => {
      try {
        await clerk.__internal_reloadInitialResources?.();
        if (disposed) return false;
        if (normalizeClerkStatus(clerk) === "ready") {
          failureCount = 0;
          autoRetryPaused = false;
          setState("ready");
          return true;
        }
        return false;
      } catch (error) {
        if (disposed) return false;
        onRetryError?.(error);
        if (isNonRetryableClerkError(error)) {
          autoRetryPaused = true;
          clearRetryTimer();
          return false;
        }
        failureCount = Math.min(failureCount + 1, 8);
        return false;
      } finally {
        if (inFlight === run) {
          inFlight = null;
        }
        if (!disposed && !autoRetryPaused && state === "error") {
          scheduleBackoffRetry();
        }
      }
    })();

    inFlight = run;
    return run;
  };

  const handleStatus = (rawStatus: string) => {
    if (disposed) return;
    const next = normalizeClerkStatus(clerk, rawStatus);
    setState(next);
    if (next === "ready") {
      failureCount = 0;
      autoRetryPaused = false;
      clearRetryTimer();
      return;
    }
    if (next === "error") {
      scheduleBackoffRetry();
    }
  };

  onStateChange?.(state);
  if (typeof clerk.on === "function") {
    clerk.on("status", handleStatus, { notify: true });
  }
  if (state === "error") {
    scheduleBackoffRetry();
  }

  const wake = (reason: ClerkRecoveryWakeReason): Promise<boolean> => {
    if (disposed) return Promise.resolve(false);
    if (state === "ready" || normalizeClerkStatus(clerk) === "ready") {
      setState("ready");
      return Promise.resolve(true);
    }
    if (reason !== "manual" && (!isOnline() || autoRetryPaused)) {
      return Promise.resolve(false);
    }
    if (reason === "manual") {
      autoRetryPaused = false;
    }
    if (state === "error") {
      failureCount = 0;
      clearRetryTimer();
      return attemptReload();
    }
    // An initial fetch started on a dead socket can sit in "loading" until its own timeout.
    const shouldNudgeLoading =
      reason === "manual" ||
      ((reason === "online" || reason === "network-changed") &&
        now() - startedAtMs >= stuckLoadingNudgeMs);
    if (shouldNudgeLoading) {
      return attemptReload();
    }
    return Promise.resolve(false);
  };

  return {
    getState: () => state,
    wake,
    retryNow: () => wake("manual"),
    dispose: () => {
      if (disposed) return;
      disposed = true;
      clearRetryTimer();
      if (typeof clerk.off === "function") {
        clerk.off("status", handleStatus);
      }
    },
  };
}
