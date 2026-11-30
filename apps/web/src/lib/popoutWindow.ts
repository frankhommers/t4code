import type { ScopedThreadRef } from "@t3tools/contracts";

export const POPOUT_WINDOW_QUERY_KEY = "window";
export const POPOUT_WINDOW_CHAT_VALUE = "chat";

let testPopoutOverride: boolean | null = null;
let latchedPopoutChatWindow: boolean | null = null;

function readInitialPopoutChatWindow(): boolean {
  if (typeof window === "undefined") return false;
  const searchParams = new URLSearchParams(window.location.search);
  if (searchParams.get(POPOUT_WINDOW_QUERY_KEY) === POPOUT_WINDOW_CHAT_VALUE) {
    return true;
  }
  const hash = window.location.hash;
  const queryIndex = hash.indexOf("?");
  if (queryIndex !== -1) {
    const hashParams = new URLSearchParams(hash.slice(queryIndex + 1));
    if (hashParams.get(POPOUT_WINDOW_QUERY_KEY) === POPOUT_WINDOW_CHAT_VALUE) {
      return true;
    }
  }
  return false;
}

/** True when this browser/Electron window is a dedicated popout chat window. */
export function isPopoutChatWindow(): boolean {
  if (testPopoutOverride !== null) return testPopoutOverride;
  if (latchedPopoutChatWindow === null) {
    latchedPopoutChatWindow = readInitialPopoutChatWindow();
  }
  return latchedPopoutChatWindow;
}

/** Test-only override for popout window mode without reloading the document. */
export function setPopoutChatWindowForTesting(value: boolean | null): void {
  testPopoutOverride = value;
}

export function buildPopoutThreadUrl(threadRef: ScopedThreadRef): string {
  const pathname = `/${encodeURIComponent(threadRef.environmentId)}/${encodeURIComponent(threadRef.threadId)}`;
  const search = `?${POPOUT_WINDOW_QUERY_KEY}=${POPOUT_WINDOW_CHAT_VALUE}`;
  if (typeof window === "undefined") {
    return `${pathname}${search}`;
  }
  return `${window.location.origin}${pathname}${search}`;
}

export function canOpenThreadInSeparateWindow(): boolean {
  return !isPopoutChatWindow();
}

export async function openThreadInSeparateWindow(
  threadRef: ScopedThreadRef,
  options?: { readonly title?: string | null },
): Promise<boolean> {
  if (typeof window === "undefined") return false;
  if (typeof window.desktopBridge?.openThreadWindow === "function") {
    await window.desktopBridge.openThreadWindow({
      environmentId: threadRef.environmentId,
      threadId: threadRef.threadId,
      ...(options?.title ? { title: options.title } : {}),
    });
    return true;
  }
  const popupName = `t4code-chat-${threadRef.environmentId}-${threadRef.threadId}`;
  const popup = window.open(
    buildPopoutThreadUrl(threadRef),
    popupName,
    "popup=yes,width=560,height=780,resizable=yes,scrollbars=yes",
  );
  if (!popup) return false;
  popup.focus();
  return true;
}

export function canFocusThreadInMainWindow(): boolean {
  if (typeof window === "undefined") return false;
  if (typeof window.desktopBridge?.focusMainThread === "function") return true;
  return Boolean(window.opener && !window.opener.closed);
}

export async function focusThreadInMainWindow(threadRef: ScopedThreadRef): Promise<boolean> {
  if (typeof window === "undefined") return false;
  if (typeof window.desktopBridge?.focusMainThread === "function") {
    await window.desktopBridge.focusMainThread({
      environmentId: threadRef.environmentId,
      threadId: threadRef.threadId,
    });
    return true;
  }
  if (window.opener && !window.opener.closed) {
    window.opener.focus();
    return true;
  }
  return false;
}
