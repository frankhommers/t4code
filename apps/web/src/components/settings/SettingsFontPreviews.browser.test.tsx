import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { isMacPlatform } from "~/lib/utils";
import { registerCommands } from "~/shortcuts/dispatcher";
import { GhosttyTerminalSurface } from "~/terminal/ghostty/surface";
import { TerminalFontPreview } from "./SettingsFontPreviews";

it("lets Escape and bound app shortcuts pass through the terminal preview", async () => {
  using create = vi.spyOn(GhosttyTerminalSurface, "create");
  const onEscape = vi.fn();
  await using screen = await render(
    <div
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented) onEscape();
      }}
    >
      <TerminalFontPreview family="monospace" size={13} />
    </div>,
  );
  await vi.waitFor(() => expect(create).toHaveBeenCalled());
  const [surface] = await Promise.all(create.mock.results.map((result) => result.value));
  if (!surface) throw new Error("Terminal preview surface is missing");
  const onCommand = vi.fn((event: KeyboardEvent) => {
    event.preventDefault();
  });
  using _commands = {
    [Symbol.dispose]: registerCommands(
      { "commandPalette.toggle": onCommand },
      {
        keybindings: () => [
          {
            command: "commandPalette.toggle",
            shortcut: {
              key: "k",
              metaKey: false,
              ctrlKey: false,
              shiftKey: false,
              altKey: false,
              modKey: true,
            },
          },
        ],
      },
    ),
  };
  const canvas = screen.getByLabelText("Terminal font preview").element().querySelector("canvas");
  if (!canvas) throw new Error("Terminal preview canvas is missing");

  await userEvent.click(canvas);
  await expect.element(screen.getByRole("textbox", { name: "Terminal input" })).toHaveFocus();

  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(onEscape).toHaveBeenCalledTimes(1));

  const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
  await userEvent.keyboard(`{${modifier}>}k{/${modifier}}`);
  await vi.waitFor(() => expect(onCommand).toHaveBeenCalledTimes(1));

  using write = vi.spyOn(surface, "write");
  await userEvent.keyboard("a{Backspace}{Enter}");
  await vi.waitFor(() =>
    expect(write.mock.calls.map(([chunk]) => chunk)).toEqual([
      "a",
      "\b \b",
      expect.stringContaining("\r\n"),
    ]),
  );
});
