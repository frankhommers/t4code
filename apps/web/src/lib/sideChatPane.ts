import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  resolveSideThreadOpenTarget,
  type SideThreadOpenIntent,
} from "@t3tools/client-runtime/side-thread";
import type {
  AssistantCitation,
  OrchestrationV2ThreadShell,
  ScopedThreadRef,
  SideThreadOpenTarget,
} from "@t3tools/contracts";

import { formatAssistantCitationForComposer } from "../composer-logic";
import type { ToolCallDiffTarget } from "../diffPanelStore";
import type { LinkedThreadTarget } from "@t3tools/client-runtime/linked-thread";
import type { useNavigate } from "@tanstack/react-router";

import { getClientSettings } from "../hooks/useSettings";
import { linkedThreadRouteParams } from "../linkedThreadSurface";
import { rightPanelHostRef, useRightPanelStore } from "../rightPanelStore";

/** Whether an event started in the side chat pane (`data-side-chat-pane`), which the main chat ignores. */
export function isInSideChatPane(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("[data-side-chat-pane]") !== null;
}

type SideChatComposerFocusHandle = { readonly focusAtEnd: () => void };
type SideChatComposerRef = { readonly current: SideChatComposerFocusHandle | null };

const sideChatComposerRefs = new Map<string, SideChatComposerRef>();
let pendingSideChatFocusKey: string | null = null;

function scheduleSideChatComposerFocus(key: string) {
  window.requestAnimationFrame(() => {
    const handle = sideChatComposerRefs.get(key)?.current;
    if (!handle) return;
    handle.focusAtEnd();
  });
}

/** Registers an embedded side chat's composer so citations from its parent thread can focus it. */
export function registerSideChatComposer(
  threadRef: ScopedThreadRef,
  composerRef: SideChatComposerRef,
): () => void {
  const key = scopedThreadKey(threadRef);
  sideChatComposerRefs.set(key, composerRef);
  if (pendingSideChatFocusKey === key) {
    pendingSideChatFocusKey = null;
    scheduleSideChatComposerFocus(key);
  }
  return () => {
    if (sideChatComposerRefs.get(key) === composerRef) {
      sideChatComposerRefs.delete(key);
    }
  };
}

/** Focuses a side chat's composer at the end immediately if mounted, or once its pane mounts. */
export function focusSideChatComposerAtEnd(threadRef: ScopedThreadRef): void {
  const key = scopedThreadKey(threadRef);
  if (sideChatComposerRefs.has(key)) {
    pendingSideChatFocusKey = null;
    scheduleSideChatComposerFocus(key);
    return;
  }
  pendingSideChatFocusKey = key;
}

/** Appends a citation on its own line in a composer draft, matching standalone-line citation layout. */
export function appendAssistantCitationToPrompt(
  existingPrompt: string,
  citation: AssistantCitation,
): string {
  const formatted = formatAssistantCitationForComposer(citation, "");
  if (existingPrompt.trim().length === 0) return formatted;
  const trimmedEnd = existingPrompt.replace(/[ \t]+$/, "");
  if (trimmedEnd.length === 0) return formatted;
  return trimmedEnd.endsWith("\n") ? `${trimmedEnd}${formatted}` : `${trimmedEnd}\n${formatted}`;
}

/**
 * Opens an embedded side thread's tool diffs in its parent's diff panel and runs its shell commands
 * in the parent's terminal drawer, since the embedded view hides its own. Other panel actions reach
 * the parent through `hostRightPanel`; diff selection and the drawer are not panel state.
 */
export interface SideChatParentPanel {
  /** The thread whose panel shows the embedded one. */
  readonly hostRef: ScopedThreadRef;
  readonly openToolDiff: (target: ToolCallDiffTarget) => void;
  readonly runShellCommand: (command: string) => void;
}

/**
 * Where opening `threadRef` should route. A side chat shows as a tab of its parent, so this opens
 * that tab and returns the parent; any other thread returns `threadRef`.
 */
export function resolveThreadOpenRoute(
  threadRef: ScopedThreadRef,
  thread: Pick<OrchestrationV2ThreadShell, "lineage"> | null,
): ScopedThreadRef {
  const parentThreadId = thread?.lineage.sideChat === true ? thread.lineage.parentThreadId : null;
  if (parentThreadId === null) return threadRef;
  const parentRef = scopeThreadRef(threadRef.environmentId, parentThreadId);
  useRightPanelStore.getState().openThread(parentRef, threadRef.threadId);
  return parentRef;
}

/**
 * Whether `panelRef`'s right panel can show `threadRef` as a tab: a thread of the same environment
 * that is not the one the panel belongs to.
 */
function canOpenThreadInPanel(
  threadRef: ScopedThreadRef,
  panelRef: ScopedThreadRef | null,
): panelRef is ScopedThreadRef {
  if (panelRef === null) return false;
  const host = rightPanelHostRef(panelRef);
  return host.environmentId === threadRef.environmentId && host.threadId !== threadRef.threadId;
}

/**
 * Opens a side chat or subagent where the click asked: as a tab beside `panelRef`, the thread the
 * click happened in, or on the main screen through `navigate`. Returns where it went.
 */
export function openSideThread(input: {
  readonly threadRef: ScopedThreadRef;
  readonly panelRef: ScopedThreadRef | null;
  readonly intent: SideThreadOpenIntent;
  readonly navigate: (threadRef: ScopedThreadRef) => void;
}): SideThreadOpenTarget {
  const { threadRef, panelRef } = input;
  const target = resolveSideThreadOpenTarget({
    preference: getClientSettings().sideThreadOpenTarget,
    intent: input.intent,
    panelAvailable: canOpenThreadInPanel(threadRef, panelRef),
  });
  if (target === "panel" && panelRef !== null) {
    useRightPanelStore.getState().openThread(panelRef, threadRef.threadId);
  } else {
    input.navigate(threadRef);
  }
  return target;
}

/**
 * Opens the read-only view of a linked environment's thread where the click asked: as a tab in
 * `panelRef`'s right panel, or on the main screen, which is also where it goes without a panel.
 */
export function openLinkedThreadRead(input: {
  readonly panelRef: ScopedThreadRef | null;
  readonly target: LinkedThreadTarget;
  readonly intent: SideThreadOpenIntent;
  readonly navigate: ReturnType<typeof useNavigate>;
}) {
  const { panelRef, target } = input;
  const place = resolveSideThreadOpenTarget({
    preference: getClientSettings().sideThreadOpenTarget,
    intent: input.intent,
    panelAvailable: panelRef !== null,
  });
  if (place === "panel" && panelRef !== null) {
    useRightPanelStore.getState().openLinkedThread(panelRef, target);
    return;
  }
  void input.navigate({
    to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
    params: linkedThreadRouteParams(target),
  });
}
