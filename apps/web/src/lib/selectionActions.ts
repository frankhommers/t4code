export type SelectionActionPoint = {
  x: number;
  y: number;
  /** Keep the floating action vertically clear of the click point (e.g. double/triple-click). */
  avoidPointer?: boolean;
  /** Optional y ceiling for the toolbar's bottom edge when placing below would overflow the viewport. */
  flipAboveY?: number;
};

export const SELECTION_MULTI_CLICK_INTERVAL_MS = 500;
const SELECTION_SCROLL_SETTLE_MS = 150;
const POINTER_VERTICAL_CLEARANCE_PX = 8;

export function resolveSelectionActionPosition(options: {
  bounds: { left: number; top: number; width: number; height: number };
  selectionRect: { top?: number; right: number; bottom: number } | null;
  pointer: SelectionActionPoint | null;
  viewport: { width: number; height: number };
}): SelectionActionPoint {
  const { bounds, selectionRect, pointer, viewport } = options;
  const avoidPointer = pointer?.avoidPointer === true;
  const preferred =
    pointer === null
      ? {
          x: selectionRect?.right ?? bounds.left + bounds.width - 140,
          y: selectionRect ? selectionRect.bottom + 4 : bounds.top + 12,
        }
      : avoidPointer
        ? {
            x: pointer.x,
            y: Math.max(
              selectionRect ? selectionRect.bottom + 4 : pointer.y + POINTER_VERTICAL_CLEARANCE_PX,
              pointer.y + POINTER_VERTICAL_CLEARANCE_PX,
            ),
          }
        : pointer;
  let flipAboveY: number | undefined;
  if (pointer === null || avoidPointer) {
    const candidates: number[] = [];
    if (selectionRect?.top !== undefined) candidates.push(selectionRect.top - 4);
    if (avoidPointer) candidates.push(pointer.y - POINTER_VERTICAL_CLEARANCE_PX);
    if (candidates.length > 0) {
      flipAboveY = Math.max(8, Math.min(...candidates));
    }
  }
  return {
    x: Math.max(
      8,
      Math.min(Math.max(bounds.left, preferred.x), bounds.left + bounds.width, viewport.width - 8),
    ),
    y: Math.max(
      8,
      Math.min(Math.max(bounds.top, preferred.y), bounds.top + bounds.height, viewport.height - 8),
    ),
    ...(flipAboveY !== undefined ? { flipAboveY } : {}),
  };
}

export function clampSelectionActionPosition(
  position: SelectionActionPoint,
  size: { width: number; height: number },
  viewport: { width: number; height: number },
  margin = 8,
): { left: number; top: number } {
  const left = Math.max(margin, Math.min(position.x, viewport.width - size.width - margin));
  const maxTop = viewport.height - size.height - margin;
  const targetTop =
    position.flipAboveY !== undefined && position.y > maxTop
      ? position.flipAboveY - size.height
      : position.y;
  const top = Math.max(margin, Math.min(targetTop, maxTop));
  return { left, top };
}

export type SelectionRect = { left: number; top: number; right: number; bottom: number };

export function resolveSelectionLineForPointer(
  rects: readonly SelectionRect[],
  pointer: SelectionActionPoint | null,
): { line: SelectionRect; pointer: SelectionActionPoint } | null {
  if (pointer === null) return null;
  const nonEmpty = rects.filter((line) => line.right > line.left || line.bottom > line.top);
  let matched = nonEmpty.find(
    (line) =>
      pointer.x >= line.left - 8 &&
      pointer.x <= line.right + 8 &&
      pointer.y >= line.top - 8 &&
      pointer.y <= line.bottom + 8,
  );
  if (!matched && pointer.avoidPointer) {
    let bestDistance = Infinity;
    for (const line of nonEmpty) {
      if (pointer.y < line.top - 8 || pointer.y > line.bottom + 8) continue;
      const dx =
        pointer.x < line.left
          ? line.left - pointer.x
          : pointer.x > line.right
            ? pointer.x - line.right
            : 0;
      if (dx < bestDistance) {
        bestDistance = dx;
        matched = line;
      }
    }
  }
  if (!matched) return null;
  let left = matched.left;
  let right = matched.right;
  let top = matched.top;
  let bottom = matched.bottom;
  for (const line of nonEmpty) {
    if (line.bottom > matched.top + 1 && line.top < matched.bottom - 1) {
      left = Math.min(left, line.left);
      right = Math.max(right, line.right);
      top = Math.min(top, line.top);
      bottom = Math.max(bottom, line.bottom);
    }
  }
  const clampedX = Math.max(left, Math.min(pointer.x, right));
  return {
    line: { left, top, right, bottom },
    pointer: clampedX === pointer.x ? pointer : { ...pointer, x: clampedX },
  };
}

export function isSelectionRectVisible(rect: SelectionRect, clips: readonly SelectionRect[]) {
  let { left, top, right, bottom } = rect;
  for (const clip of clips) {
    left = Math.max(left, clip.left);
    top = Math.max(top, clip.top);
    right = Math.min(right, clip.right);
    bottom = Math.min(bottom, clip.bottom);
  }
  return right > left && bottom > top;
}

/**
 * Interactive popovers pass getActionElement to keep editing their fields from replacing the
 * captured source selection.
 */
export function observeSelectionActions({
  element,
  getActionElement,
  restoreAfterScroll = false,
  immediateMultiClick = false,
  onSelection,
  onDismiss,
}: {
  element: HTMLElement;
  getActionElement?: () => HTMLElement | null;
  restoreAfterScroll?: boolean;
  /**
   * Show double- and triple-click selections at once instead of waiting out the multi-click
   * interval. Their pointer carries `avoidPointer: true` so the action stays horizontally near
   * the cursor while anchoring below the line, clear of the spot where a following click lands.
   */
  immediateMultiClick?: boolean;
  onSelection: (pointer: SelectionActionPoint | null) => void;
  onDismiss: (reason: "interaction" | "cancel") => void;
}) {
  const document = element.ownerDocument;
  const view = document.defaultView!;
  let pointerDown = false;
  let gestureActive = false;
  let dismissed = false;
  let restorable = false;
  let pointer: SelectionActionPoint | null = null;
  let timer: number | null = null;
  let frame: number | null = null;

  const isActionTarget = (target: EventTarget | null) =>
    target !== null && (getActionElement?.()?.contains(target as Node) ?? false);

  const cancelPending = () => {
    if (timer !== null) view.clearTimeout(timer);
    if (frame !== null) view.cancelAnimationFrame(frame);
    timer = frame = null;
  };
  const cancel = () => {
    cancelPending();
    pointerDown = gestureActive = false;
    pointer = null;
    dismissed = true;
    restorable = false;
  };
  const dismiss = () => {
    cancel();
    onDismiss("cancel");
  };
  const onContextMenu = () => {
    cancel();
    onDismiss("interaction");
  };
  const schedule = (delay: number) => {
    restorable = true;
    cancelPending();
    timer = view.setTimeout(() => {
      timer = null;
      frame = view.requestAnimationFrame(() => {
        frame = null;
        onSelection(pointer);
      });
    }, delay);
  };
  const onPointerDown = (event: PointerEvent) => {
    if (!event.isPrimary) return;
    if (isActionTarget(event.target)) {
      cancel();
      return;
    }
    cancelPending();
    pointerDown = event.button === 0;
    const inside = element.contains(event.target as Node);
    gestureActive = false;
    dismissed = true;
    restorable = false;
    pointer = null;
    if (inside) onDismiss("interaction");
    else if (getActionElement?.()) onDismiss("cancel");
  };
  const onSelectionStart = (event: PointerEvent) => {
    if (!event.isPrimary) return;
    const target = event.target as Element | null;
    if (target?.closest("button, [role=button]")) return;
    gestureActive = event.button === 0 && !event.defaultPrevented;
    dismissed = !gestureActive;
  };
  const onPointerUp = (event: PointerEvent) => {
    // Preventing pointerdown (for example on a toolbar) can suppress mouseup.
    if (event.isPrimary && event.button === 0) pointerDown = false;
  };
  const onMouseUp = (event: MouseEvent) => {
    if (event.button !== 0) return;
    pointerDown = false;
    if (!gestureActive) return;
    gestureActive = false;
    const multiClick = event.detail >= 2;
    pointer =
      multiClick && immediateMultiClick
        ? { x: event.clientX, y: event.clientY, avoidPointer: true }
        : { x: event.clientX, y: event.clientY };
    schedule(multiClick && !immediateMultiClick ? SELECTION_MULTI_CLICK_INTERVAL_MS : 0);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.currentTarget === document && event.composedPath().includes(element)) return;
    if (isActionTarget(event.target) && event.key !== "Escape") return;
    if (event.key === "Escape") {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (getActionElement?.()) {
        event.preventDefault();
        event.stopPropagation();
      }
      dismiss();
    } else if (!pointerDown) {
      cancelPending();
      gestureActive = false;
      pointer = null;
      dismissed = false;
    }
  };
  const onFocusIn = (event: FocusEvent) => {
    if (isActionTarget(event.target)) cancel();
    else if (!pointerDown && getActionElement?.()) dismiss();
  };
  const onScroll = () => {
    cancelPending();
    // Autoscroll during a drag must not cancel that gesture's eventual release.
    if (!pointerDown) {
      pointer = null;
      if (restoreAfterScroll && !dismissed && restorable) schedule(SELECTION_SCROLL_SETTLE_MS);
      else dismissed = true;
    }
    onDismiss("cancel");
  };

  document.addEventListener("pointerdown", onPointerDown, true);
  element.addEventListener("pointerdown", onSelectionStart);
  view.addEventListener("pointerup", onPointerUp);
  view.addEventListener("mouseup", onMouseUp);
  view.addEventListener("pointercancel", dismiss);
  element.addEventListener("keydown", onKeyDown);
  document.addEventListener("keydown", onKeyDown);
  document.addEventListener("focusin", onFocusIn);
  element.addEventListener("contextmenu", onContextMenu, true);
  element.addEventListener("scroll", onScroll, true);
  view.addEventListener("blur", dismiss);
  view.addEventListener("resize", dismiss);

  return {
    get pending() {
      return timer !== null || frame !== null;
    },
    cancel,
    selectionChanged() {
      if (isActionTarget(document.activeElement)) return;
      if (pointerDown || gestureActive) {
        onDismiss("cancel");
      } else if (!dismissed && timer === null && frame === null) {
        schedule(0);
      }
    },
    dispose() {
      cancel();
      document.removeEventListener("pointerdown", onPointerDown, true);
      element.removeEventListener("pointerdown", onSelectionStart);
      view.removeEventListener("pointerup", onPointerUp);
      view.removeEventListener("mouseup", onMouseUp);
      view.removeEventListener("pointercancel", dismiss);
      element.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("focusin", onFocusIn);
      element.removeEventListener("contextmenu", onContextMenu, true);
      element.removeEventListener("scroll", onScroll, true);
      view.removeEventListener("blur", dismiss);
      view.removeEventListener("resize", dismiss);
    },
  };
}
