import { act } from "react";
import { describe, expect, it } from "vite-plus/test";
import { commands, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SidebarRowLayoutRow } from "./SidebarRowLayoutRow";

describe("SidebarRowLayoutRow", () => {
  // A release outside the dialog leaves its outside-press handler armed, and the next click inside
  // closes the dialog.
  it("releases a dragged layout item inside the dialog", async () => {
    // At the default narrow viewport the overlay ends up away from the pointer, so the release
    // never lands on it.
    await page.viewport(1280, 900);
    await using screen = await render(<SidebarRowLayoutRow />);
    await userEvent.click(screen.getByRole("button", { name: "Customize" }));
    const dialog = page.getByRole("dialog", { name: "Sidebar thread rows" });
    await expect.element(dialog).toBeVisible();

    const releases: EventTarget[] = [];
    const record = (event: MouseEvent) => {
      if (event.target) releases.push(event.target);
    };
    document.addEventListener("mouseup", record, true);
    try {
      await userEvent.dragAndDrop(
        dialog.getByRole("button", { name: "Move Spacer" }).first(),
        dialog.getByRole("button", { name: "Move Project name" }),
        { steps: 10 },
      );
    } finally {
      document.removeEventListener("mouseup", record, true);
    }

    const topLine = [
      ...dialog.element().querySelectorAll<HTMLElement>("[data-layout-item-line=top]"),
    ];
    expect(topLine.map((item) => item.dataset.layoutKey)).toEqual([
      "projectIcon",
      "spacer-0",
      "projectName",
      "time",
    ]);
    expect(releases).toHaveLength(1);
    expect(dialog.element().contains(releases[0] as Node)).toBe(true);
  });

  it("announces cancellation as soon as Escape interrupts a pointer drag", async () => {
    await using screen = await render(<SidebarRowLayoutRow />);
    await userEvent.click(screen.getByRole("button", { name: "Customize" }));
    const dialog = page.getByRole("dialog", { name: "Sidebar thread rows" });
    const chip = dialog.getByRole("button", { name: "Move Thread title" });
    await userEvent.hover(chip);
    await commands.pointerDown();
    try {
      await userEvent.hover(dialog.getByRole("button", { name: "Move Project name" }));
      await expect
        .element(page.getByText("Picked up Thread title.", { exact: true }))
        .toBeInTheDocument();
      await act(() =>
        chip.element().dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Escape",
            code: "CapsLock",
            bubbles: true,
            cancelable: true,
          }),
        ),
      );
      await expect
        .element(page.getByText("Put Thread title back.", { exact: true }))
        .toBeInTheDocument();
      await expect.element(dialog).toBeVisible();
    } finally {
      await commands.pointerUp();
    }
  });
});
