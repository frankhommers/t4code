import { createMemoryHistory } from "@tanstack/react-router";
import { ProviderInstanceId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import "~/index.css";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

it("uses a single-line pill in narrow viewports and lifts to show model + effort when multiline", async () => {
  const previousViewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(460, 760);
  await using _restoreViewport = {
    [Symbol.asyncDispose]: () => page.viewport(previousViewport.width, previousViewport.height),
  };

  const thread = {
    ...threadWithHistory("thread-compact-pill", 1),
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
      options: [{ id: "reasoningEffort", value: "high" }],
    },
  };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    router: false,
  });

  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const surface = () => document.querySelector<HTMLElement>('[data-chat-composer-surface="true"]');
  const modelButton = () => page.getByRole("button", { name: "GPT-5.4", exact: true });

  await vi.waitFor(() => {
    expect(surface()?.getAttribute("data-chat-composer-pill")).toBe("true");
  });
  // Left attach, live editor, and icon-only model trigger are all present in pill mode.
  await expect.element(page.getByRole("button", { name: "Attach files" })).toBeVisible();
  await expect.element(modelButton()).toBeVisible();
  expect(modelButton().element().textContent?.trim()).toBe("");
  const pillHeight = surface()!.getBoundingClientRect().height;
  expect(pillHeight).toBeLessThan(60);

  // Focusing and typing a short single-line message keeps the compact single-line pill intact.
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("hello world");
  expect(surface()?.getAttribute("data-chat-composer-pill")).toBe("true");
  expect(document.activeElement).toBe(editor.element());

  // Typing a newline lifts the composer to the expanded 2-row card showing model name + thinking level.
  await userEvent.keyboard("{Shift>}{Enter}{/Shift}second line");
  await vi.waitFor(() => {
    expect(surface()?.getAttribute("data-chat-composer-pill")).toBe("false");
  });
  expect(document.activeElement).toBe(editor.element());
  expect(modelButton().element().textContent).toContain("GPT-5.4");
  expect(surface()!.getBoundingClientRect().height).toBeGreaterThan(pillHeight + 20);

  // Clearing back to empty returns cleanly to the compact single-line pill.
  await userEvent.keyboard("{Meta>}a{/Meta}{Backspace}");
  await vi.waitFor(() => {
    expect(surface()?.getAttribute("data-chat-composer-pill")).toBe("true");
  });
  expect(modelButton().element().textContent?.trim()).toBe("");
});
