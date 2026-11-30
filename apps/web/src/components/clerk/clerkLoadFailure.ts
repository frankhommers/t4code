import { useClerk } from "@clerk/react";

type ClerkLoadRetryHandler = () => void;

let registeredRetryHandler: ClerkLoadRetryHandler | null = null;

/**
 * Registers an in-place retry handler (used by Electron's headless Clerk shell)
 * so manual retries recover without reloading the entire renderer window.
 */
export function registerClerkLoadRetryHandler(handler: ClerkLoadRetryHandler): () => void {
  registeredRetryHandler = handler;
  return () => {
    if (registeredRetryHandler === handler) {
      registeredRetryHandler = null;
    }
  };
}

export function useClerkLoadFailed() {
  return useClerk().status === "error";
}

export function retryClerkLoad() {
  if (registeredRetryHandler !== null) {
    registeredRetryHandler();
    return;
  }
  // Browser Clerk caches its failed CDN script load for the life of the page,
  // so reloading the window is the fallback when no in-place handler exists.
  window.location.reload();
}
