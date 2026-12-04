import "./index.css";

import { describe, expect, it } from "vite-plus/test";
import { render } from "../test/render";

import { RedactedSensitiveText } from "./components/settings/RedactedSensitiveText";
import { Alert, AlertDescription } from "./components/ui/alert";
import { Badge } from "./components/ui/badge";
import { Button } from "./components/ui/button";

describe("Native UI user-select policy (Lock #42)", () => {
  it("disables selection on app chrome and interactive controls by default", async () => {
    await using screen = await render(
      <div>
        <div data-testid="chrome-label">Sidebar Project</div>
        <Button data-testid="btn">
          <span>Deploy</span>
          <code data-testid="btn-code">main</code>
        </Button>
        <Badge data-testid="badge">Active</Badge>
        <kbd data-testid="kbd">⌘K</kbd>
        <input data-testid="checkbox" type="checkbox" />
        <Alert variant="sidebar">
          <AlertDescription data-testid="sidebar-alert">Update available</AlertDescription>
        </Alert>
      </div>,
    );

    expect(getComputedStyle(document.body).userSelect).toBe("none");
    expect(getComputedStyle(screen.getByTestId("chrome-label").element()).userSelect).toBe("none");
    expect(getComputedStyle(screen.getByTestId("btn").element()).userSelect).toBe("none");
    expect(getComputedStyle(screen.getByTestId("btn-code").element()).userSelect).toBe("none");
    expect(getComputedStyle(screen.getByTestId("badge").element()).userSelect).toBe("none");
    expect(getComputedStyle(screen.getByTestId("kbd").element()).userSelect).toBe("none");
    expect(getComputedStyle(screen.getByTestId("checkbox").element()).userSelect).toBe("none");
    expect(getComputedStyle(screen.getByTestId("sidebar-alert").element()).userSelect).toBe("none");
  });

  it("keeps inputs, markdown prose, diffs shadow DOM, previews, alerts, and utilities selectable while preserving nested chrome guards", async () => {
    await using screen = await render(
      <div>
        <input data-testid="text-input" type="text" defaultValue="hello" />
        <textarea data-testid="textarea" defaultValue="multiline" />
        <div data-testid="editable" contentEditable suppressContentEditableWarning>
          Editable prompt
        </div>

        <div className="chat-markdown">
          <p data-testid="md-paragraph">Assistant reply prose</p>
          <a data-testid="md-file-link" className="chat-markdown-file-link select-text" href="#f">
            src/index.ts
          </a>
          <div data-testid="md-code-header" className="chat-markdown-codeblock-header select-none">
            <span>ts</span>
            <button data-testid="md-copy-btn" type="button">
              Copy
            </button>
          </div>
          <button data-testid="md-inline-btn" type="button">
            Expand
          </button>
        </div>

        <div data-testid="worklog-collapsed" className="select-none [&_*]:select-none">
          <div data-testid="worklog-md" className="chat-markdown">
            Collapsed thinking preview
          </div>
        </div>

        <pre data-testid="standalone-pre">stack trace line 1</pre>
        <code data-testid="standalone-code">pnpm run build</code>

        <div data-preview-row="0">
          <div data-testid="preview-gutter" className="select-none">
            1
          </div>
          <div data-testid="preview-cell">const x = 1;</div>
        </div>

        <Alert variant="error">
          <AlertDescription data-testid="error-alert">
            Connection refused on port 3773
          </AlertDescription>
        </Alert>

        <div data-testid="utility-opt-in" className="select-text">
          Explicitly selectable text
        </div>
      </div>,
    );

    const diffHost = document.createElement("diffs-container");
    const shadow = diffHost.attachShadow({ mode: "open" });
    const shadowLine = document.createElement("span");
    shadowLine.textContent = "+ added line";
    shadow.appendChild(shadowLine);
    screen.container.appendChild(diffHost);

    expect(getComputedStyle(screen.getByTestId("text-input").element()).userSelect).toBe("text");
    expect(getComputedStyle(screen.getByTestId("textarea").element()).userSelect).toBe("text");
    expect(getComputedStyle(screen.getByTestId("editable").element()).userSelect).toBe("text");
    expect(getComputedStyle(screen.getByTestId("md-paragraph").element()).userSelect).toBe("text");
    expect(getComputedStyle(screen.getByTestId("md-file-link").element()).userSelect).toBe("text");
    expect(getComputedStyle(screen.getByTestId("md-code-header").element()).userSelect).toBe(
      "none",
    );
    expect(getComputedStyle(screen.getByTestId("md-copy-btn").element()).userSelect).toBe("none");
    expect(getComputedStyle(screen.getByTestId("md-inline-btn").element()).userSelect).toBe("none");
    expect(getComputedStyle(screen.getByTestId("worklog-md").element()).userSelect).toBe("none");
    expect(getComputedStyle(screen.getByTestId("standalone-pre").element()).userSelect).toBe(
      "text",
    );
    expect(getComputedStyle(screen.getByTestId("standalone-code").element()).userSelect).toBe(
      "text",
    );
    expect(getComputedStyle(screen.getByTestId("preview-gutter").element()).userSelect).toBe(
      "none",
    );
    expect(getComputedStyle(screen.getByTestId("preview-cell").element()).userSelect).toBe("text");
    expect(getComputedStyle(screen.getByTestId("error-alert").element()).userSelect).toBe("text");
    expect(getComputedStyle(screen.getByTestId("utility-opt-in").element()).userSelect).toBe(
      "text",
    );
    expect(getComputedStyle(diffHost).userSelect).toBe("text");
    expect(getComputedStyle(shadowLine).userSelect).toBe("text");
  });

  it("keeps RedactedSensitiveText non-selectable while hidden and selectable once revealed", async () => {
    await using screen = await render(
      <RedactedSensitiveText
        value="user@example.com"
        ariaLabel="Account email"
        revealTooltip="Reveal"
        hideTooltip="Hide"
      />,
    );

    const button = screen.getByRole("button", { name: "Account email" });
    expect(getComputedStyle(button.element()).userSelect).toBe("none");

    await button.click();
    expect(getComputedStyle(button.element()).userSelect).toBe("text");
  });
});
