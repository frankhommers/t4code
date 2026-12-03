import { describe, expect, it, vi } from "vite-plus/test";

import { fakeTimers } from "../../test/render";
import {
  clampSelectionActionPosition,
  observeSelectionActions,
  resolveSelectionActionPosition,
  resolveSelectionLineForPointer,
  SELECTION_MULTI_CLICK_INTERVAL_MS,
} from "./selectionActions";

describe("observeSelectionActions", () => {
  it.each([
    { immediateMultiClick: false, nextFrame: [], afterInterval: [[{ x: 40, y: 12 }]] },
    {
      immediateMultiClick: true,
      nextFrame: [[{ x: 40, y: 12, avoidPointer: true }]],
      afterInterval: [[{ x: 40, y: 12, avoidPointer: true }]],
    },
  ])(
    "double-click with immediateMultiClick=$immediateMultiClick",
    ({ immediateMultiClick, nextFrame, afterInterval }) => {
      using stack = new DisposableStack();
      const element = stack.adopt(document.body.appendChild(document.createElement("div")), (e) =>
        e.remove(),
      );
      stack.use(fakeTimers());
      const onSelection = vi.fn();
      const actions = observeSelectionActions({
        element,
        immediateMultiClick,
        onSelection,
        onDismiss: () => {},
      });
      stack.defer(() => actions.dispose());

      element.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, isPrimary: true, button: 0 }),
      );
      element.dispatchEvent(
        new MouseEvent("mouseup", {
          bubbles: true,
          button: 0,
          detail: 2,
          clientX: 40,
          clientY: 12,
        }),
      );

      vi.advanceTimersByTime(20);
      expect(onSelection.mock.calls).toEqual(nextFrame);
      vi.advanceTimersByTime(SELECTION_MULTI_CLICK_INTERVAL_MS - 21);
      expect(onSelection.mock.calls).toEqual(nextFrame);
      vi.advanceTimersByTime(50);
      expect(onSelection.mock.calls).toEqual(afterInterval);
    },
  );

  it("consumes Escape only while an action element is shown", () => {
    using stack = new DisposableStack();
    // A side chat pane listens around the viewport; the main chat listens on the window.
    const pane = stack.adopt(document.body.appendChild(document.createElement("div")), (e) =>
      e.remove(),
    );
    const element = pane.appendChild(document.createElement("div"));
    let actionElement: HTMLElement | null = document.createElement("button");
    const onDismiss = vi.fn(() => {
      actionElement = null;
    });
    const actions = observeSelectionActions({
      element,
      getActionElement: () => actionElement,
      onSelection: () => {},
      onDismiss,
    });
    stack.defer(() => actions.dispose());
    const reached: string[] = [];
    const onPane = () => reached.push("pane");
    const onWindow = () => reached.push("window");
    pane.addEventListener("keydown", onPane);
    window.addEventListener("keydown", onWindow);
    stack.defer(() => {
      pane.removeEventListener("keydown", onPane);
      window.removeEventListener("keydown", onWindow);
    });
    const escape = (target: EventTarget) => {
      const event = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };

    expect(escape(element)).toBe(true);
    expect(reached).toEqual([]);
    expect(escape(element)).toBe(false);
    expect(reached).toEqual(["pane", "window"]);

    reached.length = 0;
    actionElement = document.createElement("button");
    expect(escape(document.body)).toBe(true);
    expect(reached).toEqual([]);
    expect(onDismiss).toHaveBeenCalledTimes(3);
  });
});

describe("selection action positioning", () => {
  it("anchors immediate multi-click selections near pointer.x below the clicked line instead of line.right", () => {
    const rects = [
      { left: 24, top: 90, right: 320, bottom: 116 },
      { left: 320, top: 92, right: 980, bottom: 115 },
    ];
    const pointer = { x: 160, y: 103, avoidPointer: true };
    const anchor = resolveSelectionLineForPointer(rects, pointer);
    expect(anchor).toEqual({
      line: { left: 24, top: 90, right: 980, bottom: 116 },
      pointer,
    });

    const position = resolveSelectionActionPosition({
      bounds: { left: 0, top: 0, width: 1200, height: 800 },
      selectionRect: anchor!.line,
      pointer: anchor!.pointer,
      viewport: { width: 1200, height: 800 },
    });
    expect(position).toEqual({
      x: 160,
      y: 120,
      flipAboveY: 86,
    });
  });

  it("clamps multi-click clicks on a list marker or right gutter to the line span", () => {
    const rects = [{ left: 48, top: 90, right: 640, bottom: 116 }];
    const markerAnchor = resolveSelectionLineForPointer(rects, {
      x: 20,
      y: 102,
      avoidPointer: true,
    });
    expect(markerAnchor?.pointer.x).toBe(48);

    const rightGutterAnchor = resolveSelectionLineForPointer(rects, {
      x: 820,
      y: 102,
      avoidPointer: true,
    });
    expect(rightGutterAnchor?.pointer.x).toBe(640);
  });

  it("flips above the line when placing below would overflow the bottom of the viewport", () => {
    const position = resolveSelectionActionPosition({
      bounds: { left: 0, top: 0, width: 1200, height: 900 },
      selectionRect: { top: 860, right: 980, bottom: 884 },
      pointer: { x: 160, y: 872, avoidPointer: true },
      viewport: { width: 1200, height: 900 },
    });
    const clamped = clampSelectionActionPosition(
      position,
      { width: 220, height: 30 },
      { width: 1200, height: 900 },
    );
    expect(clamped.left).toBe(160);
    expect(clamped.top).toBe(826);
    expect(clamped.top + 30).toBeLessThan(872);
  });
});
