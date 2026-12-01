import type { ToastManagerAddOptions } from "@base-ui/react/toast";
import type { ScopedThreadRef } from "@t3tools/contracts";
import type { ComponentPropsWithoutRef, ReactNode } from "react";

import type { ThreadToastData } from "./toast";

// Embedded thread panes (e.g. Task Board split view) render outside /$environmentId/$threadId,
// so they publish their mounted thread ref here for thread-scoped toasts to remain visible.
const embeddedToastThreadStack: Array<{
  readonly token: symbol;
  readonly threadRef: ScopedThreadRef;
}> = [];
const embeddedToastThreadListeners = new Set<() => void>();
let activeEmbeddedToastThreadRef: ScopedThreadRef | null = null;

function emitEmbeddedToastThreadChange(): void {
  activeEmbeddedToastThreadRef = embeddedToastThreadStack.at(-1)?.threadRef ?? null;
  for (const listener of embeddedToastThreadListeners) {
    listener();
  }
}

export function registerEmbeddedToastThreadRef(threadRef: ScopedThreadRef): () => void {
  const token = Symbol("embedded-toast-thread");
  embeddedToastThreadStack.push({ token, threadRef });
  emitEmbeddedToastThreadChange();
  return () => {
    const index = embeddedToastThreadStack.findIndex((entry) => entry.token === token);
    if (index === -1) return;
    embeddedToastThreadStack.splice(index, 1);
    emitEmbeddedToastThreadChange();
  };
}

export function subscribeEmbeddedToastThreadRef(listener: () => void): () => void {
  embeddedToastThreadListeners.add(listener);
  return () => {
    embeddedToastThreadListeners.delete(listener);
  };
}

export function getEmbeddedToastThreadRef(): ScopedThreadRef | null {
  return activeEmbeddedToastThreadRef;
}

export type StackedThreadToastOptions = {
  type: "error" | "warning" | "success" | "info" | "loading";
  title: ReactNode;
  description?: ReactNode;
  timeout?: number;
  priority?: "low" | "high";
  actionProps?: ComponentPropsWithoutRef<"button">;
  actionVariant?: ThreadToastData["actionVariant"];
  data?: Omit<ThreadToastData, "actionLayout">;
};

export function stackedThreadToast(
  options: StackedThreadToastOptions,
): ToastManagerAddOptions<ThreadToastData> {
  const { type, title, description, timeout, priority, actionProps, actionVariant, data } = options;

  const mergedData: ThreadToastData = {
    ...(data !== undefined ? data : {}),
    actionLayout: "stacked-end",
  };
  if (actionVariant !== undefined) {
    mergedData.actionVariant = actionVariant;
  }

  const payload: ToastManagerAddOptions<ThreadToastData> = {
    type,
    title,
    data: mergedData,
  };

  if (description !== undefined) {
    payload.description = description;
  }
  if (timeout !== undefined) {
    payload.timeout = timeout;
  }
  if (priority !== undefined) {
    payload.priority = priority;
  }
  if (actionProps !== undefined) {
    payload.actionProps = actionProps;
  }

  return payload;
}
