import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { useComposerMultilinePrompt } from "./useComposerMultilinePrompt";

function Composer({ text }: { readonly text: string }) {
  const [multiline, observeBody] = useComposerMultilinePrompt();
  return (
    <div ref={observeBody} style={{ width: 200, lineHeight: "20px" }}>
      <div data-testid="composer-editor" contentEditable suppressContentEditableWarning>
        {text}
      </div>
      <output>{multiline ? "multiline" : "single line"}</output>
    </div>
  );
}

function PillComposer({ text }: { readonly text: string }) {
  const [multiline, observeBody] = useComposerMultilinePrompt();
  const isPill = !multiline;
  return (
    <div
      data-chat-composer-surface="true"
      data-chat-composer-pill={isPill ? "true" : "false"}
      style={{ width: 380, display: isPill ? "flex" : "block" }}
    >
      <div
        ref={observeBody}
        style={{
          width: isPill ? 210 : 360,
          lineHeight: "20px",
          fontSize: "14px",
        }}
      >
        <div
          data-testid="composer-editor"
          contentEditable
          suppressContentEditableWarning
          style={{ width: "100%", lineHeight: "20px" }}
        >
          <p style={{ margin: 0 }}>{text}</p>
        </div>
      </div>
      <output>{multiline ? "expanded" : "pill"}</output>
    </div>
  );
}

it("notices when typing makes the prompt wrap", async () => {
  await using screen = await render(<Composer text="short" />, { router: false });
  await expect.element(screen.getByText("single line")).toBeVisible();
  await screen.rerender(<Composer text={"a long prompt that wraps ".repeat(6)} />);
  await expect.element(screen.getByText("multiline")).toBeVisible();
});

it("keeps expanded card stable via pill-width hysteresis and collapses back when shortened", async () => {
  await using screen = await render(<PillComposer text="short text" />, { router: false });
  await expect.element(screen.getByText("pill")).toBeVisible();

  // Wraps inside the 210px pill slot, yet fits on one line inside the 360px expanded card.
  await screen.rerender(
    <PillComposer text="this wraps inside the compact pill slot cleanly" />,
  );
  await expect.element(screen.getByText("expanded")).toBeVisible();

  // Clearing or shortening well below the pill slot returns cleanly to pill mode.
  await screen.rerender(<PillComposer text="hi" />);
  await expect.element(screen.getByText("pill")).toBeVisible();
});
