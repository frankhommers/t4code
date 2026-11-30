import { Clerk } from "@clerk/clerk-js";
import { passkeys, type PasskeySupport } from "@clerk/electron/passkeys";
import {
  buildClerkUIScriptAttributes,
  clerkUIScriptUrl,
  InternalClerkProvider,
  type Ui,
} from "@clerk/react/internal";
import {
  createClerkLoadRecovery,
  type RecoverableClerkInstance,
  setManagedRelayAuthLoadState,
} from "@t3tools/client-runtime/relay";
import { useEffect, type ComponentProps, type ReactNode } from "react";

import { ManagedRelayAuthProvider } from "../../cloud/managedAuth";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { clerkAppearance } from "./clerkAppearance";
import { registerClerkLoadRetryHandler } from "./clerkLoadFailure";

const SDK_METADATA = { name: "@clerk/electron", version: "0.1.20" } as const;
const CLERK_CLIENT_JWT_KEY = "__clerk_client_jwt";
const VIRTUAL_ROUTER_BASE_PATH = "CLERK-ROUTER/VIRTUAL";
const ALLOWED_PROTOCOLS = ["http:", "https:"];
const INITIAL_BOOTSTRAP_REQUEST_TIMEOUT_MS = 15_000;
const UI_SCRIPT_TIMEOUT_MS = 15_000;
const UI_RETRY_INITIAL_DELAY_MS = 2_000;
const UI_RETRY_MAX_DELAY_MS = 30_000;

interface ClerkElectronBridge {
  readonly tokenCache: {
    readonly getToken: (key: string) => Promise<string | null>;
    readonly saveToken: (key: string, value: string) => Promise<void>;
  };
  readonly oauthTransport?: {
    readonly getRedirectUrl: () => string;
    readonly open: (url: string) => Promise<{ callbackUrl: string }>;
  };
}

type ElectronClerkWindow = Window & {
  readonly __clerk_internal_electron?: ClerkElectronBridge;
  readonly __internal_ClerkUICtor?: unknown;
};

type ElectronClerkInstance = Clerk &
  RecoverableClerkInstance & {
    __internal_createPublicCredentials?: PasskeySupport["create"];
    __internal_getPublicCredentials?: PasskeySupport["get"];
    __internal_isWebAuthnSupported?: PasskeySupport["isSupported"];
    __internal_isWebAuthnAutofillSupported?: PasskeySupport["isAutoFillSupported"];
    __internal_isWebAuthnPlatformAuthenticatorSupported?: PasskeySupport["isPlatformAuthenticatorSupported"];
  };

let cachedClerk: {
  readonly instance: ElectronClerkInstance;
  readonly publishableKey: string;
} | null = null;

function getElectronBridge(): ClerkElectronBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as ElectronClerkWindow).__clerk_internal_electron;
}

function attachPasskeys(clerk: ElectronClerkInstance, support: PasskeySupport): void {
  clerk.__internal_createPublicCredentials = support.create;
  clerk.__internal_getPublicCredentials = support.get;
  clerk.__internal_isWebAuthnSupported = support.isSupported;
  clerk.__internal_isWebAuthnAutofillSupported = support.isAutoFillSupported;
  clerk.__internal_isWebAuthnPlatformAuthenticatorSupported =
    support.isPlatformAuthenticatorSupported;
}

function getOrCreateElectronClerkInstance(
  publishableKey: string,
  support: PasskeySupport,
): ElectronClerkInstance {
  if (cachedClerk?.publishableKey === publishableKey) {
    attachPasskeys(cachedClerk.instance, support);
    return cachedClerk.instance;
  }
  const clerk = new Clerk(publishableKey) as ElectronClerkInstance;
  attachPasskeys(clerk, support);
  const bootstrapRequestTimers = new WeakMap<object, ReturnType<typeof setTimeout>>();
  clerk.__internal_onBeforeRequest(async (request) => {
    request.credentials = "omit";
    request.url?.searchParams.append("_is_native", "1");
    request.url?.searchParams.append("_electron_sdk_version", SDK_METADATA.version);
    if (!clerk.loaded && !request.signal && typeof AbortController !== "undefined") {
      const controller = new AbortController();
      const timer = setTimeout(() => {
        bootstrapRequestTimers.delete(request);
        controller.abort();
      }, INITIAL_BOOTSTRAP_REQUEST_TIMEOUT_MS);
      bootstrapRequestTimers.set(request, timer);
      request.signal = controller.signal;
    }
    const token = await getElectronBridge()?.tokenCache.getToken(CLERK_CLIENT_JWT_KEY);
    if (token) {
      const headers = new Headers(request.headers);
      headers.set("Authorization", `Bearer ${token}`);
      request.headers = headers;
    }
  });
  clerk.__internal_onAfterResponse(async (request, response) => {
    if (request) {
      const timer = bootstrapRequestTimers.get(request);
      if (timer !== undefined) {
        clearTimeout(timer);
        bootstrapRequestTimers.delete(request);
      }
    }
    const authorization = response?.headers.get("Authorization");
    if (!authorization) return;
    const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : authorization;
    await getElectronBridge()?.tokenCache.saveToken(CLERK_CLIENT_JWT_KEY, token);
  });
  cachedClerk = { instance: clerk, publishableKey };
  return clerk;
}

interface RetryableClerkUILoader {
  readonly promise: Promise<unknown>;
  readonly retryNow: () => void;
  readonly acquire: () => () => void;
}

let cachedUILoader: {
  readonly publishableKey: string;
  readonly loader: RetryableClerkUILoader;
} | null = null;

function readLoadedClerkUICtor(): unknown {
  if (typeof window === "undefined") return undefined;
  const ctor = (window as ElectronClerkWindow).__internal_ClerkUICtor;
  return typeof ctor === "function" ? ctor : undefined;
}

function loadClerkUIScriptOnce(publishableKey: string): Promise<unknown> {
  const existingCtor = readLoadedClerkUICtor();
  if (existingCtor) return Promise.resolve(existingCtor);
  if (typeof document === "undefined") {
    return Promise.reject(new Error("Document is unavailable."));
  }
  const scriptUrl = clerkUIScriptUrl({ publishableKey });
  document.querySelector("script[data-clerk-ui-script]")?.remove();

  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.async = true;
    script.crossOrigin = "anonymous";
    script.setAttribute("data-clerk-ui-script", "");
    const attributes = buildClerkUIScriptAttributes({ publishableKey });
    for (const [key, value] of Object.entries(attributes)) {
      script.setAttribute(key, value);
    }
    script.src = scriptUrl;

    let settled = false;
    const finish = (
      outcome:
        | { readonly ok: true; readonly ctor: unknown }
        | { readonly ok: false; readonly error: Error },
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      if (outcome.ok) {
        resolve(outcome.ctor);
      } else {
        script.remove();
        reject(outcome.error);
      }
    };

    const timeoutId = setTimeout(() => {
      finish({ ok: false, error: new Error("Timed out loading Clerk UI script.") });
    }, UI_SCRIPT_TIMEOUT_MS);

    script.addEventListener("load", () => {
      const ctor = readLoadedClerkUICtor();
      if (ctor) {
        finish({ ok: true, ctor });
      } else {
        finish({ ok: false, error: new Error("Clerk UI script loaded without constructor.") });
      }
    });
    script.addEventListener("error", () => {
      finish({ ok: false, error: new Error("Failed to load Clerk UI script.") });
    });

    document.head.appendChild(script);
  });
}

// Never caches a rejected promise: offline startups retry loading Clerk UI once connectivity returns.
function getOrCreateRetryableClerkUILoader(publishableKey: string): RetryableClerkUILoader {
  if (cachedUILoader?.publishableKey === publishableKey) {
    return cachedUILoader.loader;
  }

  let resolved = false;
  let inFlight = false;
  let activeConsumers = 0;
  let failureCount = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let resolvePromise: (ctor: unknown) => void = () => {};

  const promise = new Promise<unknown>((resolve) => {
    resolvePromise = resolve;
  });

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const scheduleRetry = () => {
    if (resolved || inFlight || timer !== null || activeConsumers <= 0) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    const delay = Math.min(UI_RETRY_INITIAL_DELAY_MS * 2 ** failureCount, UI_RETRY_MAX_DELAY_MS);
    timer = setTimeout(() => {
      timer = null;
      if (activeConsumers <= 0) return;
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      attempt();
    }, delay);
  };

  const attempt = () => {
    if (resolved || inFlight) return;
    clearTimer();
    inFlight = true;
    void loadClerkUIScriptOnce(publishableKey)
      .then((ctor) => {
        resolved = true;
        inFlight = false;
        resolvePromise(ctor);
      })
      .catch(() => {
        inFlight = false;
        failureCount = Math.min(failureCount + 1, 8);
        scheduleRetry();
      });
  };

  const loader: RetryableClerkUILoader = {
    promise,
    retryNow: () => {
      if (resolved) return;
      failureCount = 0;
      attempt();
    },
    acquire: () => {
      activeConsumers += 1;
      if (!resolved && !inFlight && timer === null) {
        attempt();
      }
      return () => {
        activeConsumers = Math.max(0, activeConsumers - 1);
        if (activeConsumers === 0) {
          clearTimer();
        }
      };
    },
  };

  cachedUILoader = { publishableKey, loader };
  return loader;
}

function createOAuthTransport() {
  const bridge = getElectronBridge()?.oauthTransport;
  if (!bridge) return undefined;
  return {
    getRedirectUrl: () => bridge.getRedirectUrl(),
    open: (url: URL) => bridge.open(url.href),
  };
}

function createRouterHandlers() {
  const navigate = (to: string, metadata?: { readonly windowNavigate: (to: string) => void }) => {
    if (to.includes(VIRTUAL_ROUTER_BASE_PATH)) return;
    metadata?.windowNavigate(to);
  };
  return { routerPush: navigate, routerReplace: navigate };
}

function defaultAllowedRedirectProtocols(): string[] | undefined {
  const protocol = typeof window !== "undefined" ? window.location?.protocol : undefined;
  if (!protocol || ALLOWED_PROTOCOLS.includes(protocol) || protocol === "file:") return undefined;
  return [protocol];
}

/** Load only lazily inside desktop; clerk-js is statically bundled and would otherwise enter every
 * client's startup graph. */
export default function ElectronManagedAuthShell({
  publishableKey,
  children,
}: {
  readonly publishableKey: string;
  readonly children: ReactNode;
}) {
  const clerk = getOrCreateElectronClerkInstance(publishableKey, passkeys);
  const uiLoader = getOrCreateRetryableClerkUILoader(publishableKey);
  const oauthTransport = createOAuthTransport();
  const routerHandlers = createRouterHandlers();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to Electron Clerk status and browser network/visibility events to recover in-place from offline startup failures
  useEffect(() => {
    const releaseUiLoader = uiLoader.acquire();
    const isNavigatorOnline = () => typeof navigator === "undefined" || navigator.onLine !== false;
    const recovery = createClerkLoadRecovery({
      clerk,
      isOnline: isNavigatorOnline,
      onStateChange: (state) => {
        setManagedRelayAuthLoadState(appAtomRegistry, state);
      },
    });

    const unregisterManualRetry = registerClerkLoadRetryHandler(() => {
      uiLoader.retryNow();
      void recovery.retryNow();
    });

    const handleOnline = () => {
      uiLoader.retryNow();
      void recovery.wake("online");
    };
    const handleFocus = () => {
      if (!isNavigatorOnline()) return;
      uiLoader.retryNow();
      void recovery.wake("foreground");
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible" && isNavigatorOnline()) {
        uiLoader.retryNow();
        void recovery.wake("foreground");
      }
    };

    window.addEventListener("online", handleOnline);
    window.addEventListener("focus", handleFocus);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("focus", handleFocus);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      unregisterManualRetry();
      recovery.dispose();
      releaseUiLoader();
    };
  }, [clerk, uiLoader]);

  const clerkProp = clerk as unknown as NonNullable<
    ComponentProps<typeof InternalClerkProvider>["Clerk"]
  >;
  const uiProp = { ClerkUI: uiLoader.promise } as unknown as Ui;
  const allowedRedirectProtocols = defaultAllowedRedirectProtocols();

  return (
    <InternalClerkProvider
      appearance={clerkAppearance}
      publishableKey={publishableKey}
      sdkMetadata={SDK_METADATA}
      Clerk={clerkProp}
      standardBrowser={false}
      // Headless load starts clerk.load() without blocking on the CDN UI script and registers
      // replayWhenLoadIsFinished; rethrowOfflineNetworkErrors prevents offline cold starts from
      // resolving as a placeholder "ready" client with no client.id.
      experimental={
        {
          runtimeEnvironment: "headless",
          rethrowOfflineNetworkErrors: true,
        } as Record<string, unknown>
      }
      ui={uiProp}
      {...(allowedRedirectProtocols ? { allowedRedirectProtocols } : {})}
      {...(oauthTransport ? { __internal_oauthTransport: oauthTransport } : {})}
      {...routerHandlers}
    >
      <ManagedRelayAuthProvider>{children}</ManagedRelayAuthProvider>
    </InternalClerkProvider>
  );
}
