import { useState } from "react";
import { describe, expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { CommandPaletteContent } from "./CommandPaletteContent";
import { CommandDialog, CommandDialogPopup, CommandItem, CommandList } from "./ui/command";

function SubmenuPalette() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      <CommandDialog open={open} onOpenChange={setOpen}>
        <CommandDialogPopup aria-label="Command palette">
          <CommandPaletteContent
            items={["Project A"]}
            inputProps={{
              placeholder: "Search projects",
              startAddon: (
                <button type="button" aria-label="Back">
                  Back
                </button>
              ),
            }}
          >
            <CommandList>
              {(item: string) => <CommandItem value={item}>{item}</CommandItem>}
            </CommandList>
          </CommandPaletteContent>
        </CommandDialogPopup>
      </CommandDialog>
    </>
  );
}

function DisabledInputPalette() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      <CommandDialog open={open} onOpenChange={setOpen}>
        <CommandDialogPopup aria-label="File picker">
          <CommandPaletteContent
            inputProps={{ disabled: true, placeholder: "Search files…" }}
            mode="none"
            value=""
          >
            <div>Open a project to search its files.</div>
          </CommandPaletteContent>
        </CommandDialogPopup>
      </CommandDialog>
    </>
  );
}

function SwapToDisabledInputPalette() {
  const [mode, setMode] = useState<"command" | "files">("command");
  return (
    // Base UI's focusout restore only fires on DOM removal in Chromium, not Firefox/WebKit.
    <CommandDialog open disablePointerDismissal>
      <CommandDialogPopup aria-label={mode === "command" ? "Command palette" : "File picker"}>
        {mode === "command" ? (
          <CommandPaletteContent
            key="command"
            items={["Go to file"]}
            inputProps={{
              placeholder: "Search commands",
              onKeyDown: (event) => {
                if (event.key === "p" && event.ctrlKey) {
                  event.preventDefault();
                  setMode("files");
                }
              },
            }}
          >
            <CommandList>
              {(item: string) => <CommandItem value={item}>{item}</CommandItem>}
            </CommandList>
          </CommandPaletteContent>
        ) : (
          <CommandPaletteContent
            key="files"
            inputProps={{ disabled: true, placeholder: "Search files…" }}
            mode="none"
            value=""
          >
            <div>Open a project to search its files.</div>
          </CommandPaletteContent>
        )}
      </CommandDialogPopup>
    </CommandDialog>
  );
}

describe("CommandPaletteContent", () => {
  it("focuses the search input, not the Back button, when it opens into a submenu", async () => {
    await using _screen = await render(<SubmenuPalette />);

    await userEvent.click(page.getByRole("button", { name: "Open" }));

    await expect.element(page.getByPlaceholder("Search projects")).toHaveFocus();
  });

  it("focuses the dialog popup when its search input is disabled", async () => {
    await using _screen = await render(<DisabledInputPalette />);

    await userEvent.click(page.getByRole("button", { name: "Open" }));

    await expect.element(page.getByRole("dialog", { name: "File picker" })).toHaveFocus();
  });

  it("focuses the dialog popup when an open palette swaps to a disabled search input", async () => {
    await using _screen = await render(<SwapToDisabledInputPalette />);
    await expect.element(page.getByPlaceholder("Search commands")).toHaveFocus();

    await userEvent.keyboard("{Control>}p{/Control}");

    await expect.element(page.getByRole("dialog", { name: "File picker" })).toHaveFocus();
  });
});
