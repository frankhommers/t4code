import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import "~/index.css";
import { useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

it("opens a new side chat with the selected quote when none is open, and appends to it when already open", async () => {
  const previousViewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1400, 900);
  await using _restoreViewport = {
    [Symbol.asyncDispose]: () => page.viewport(previousViewport.width, previousViewport.height),
  };

  const thread = threadWithHistory("side-chat-cite", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  const firstAnswer = page.getByText(`Answer 0 for ${thread.id}.`);
  await expect.element(firstAnswer).toBeVisible();

  // Select text when no side chat is open -> offers Cite + Ask in side chat.
  await userEvent.tripleClick(firstAnswer);
  await expect
    .element(page.getByRole("button", { name: "Cite selection in composer" }))
    .toBeVisible();
  const askInSideChat = page.getByRole("button", {
    name: "Ask about selection in a new side chat",
  });
  await expect.element(askInSideChat).toBeVisible();
  await expect.element(askInSideChat).toHaveTextContent("Ask in side chat");

  // Click Ask in side chat -> forks a new side chat with the quote pre-filled and focuses its composer.
  await userEvent.click(askInSideChat);

  const sideChatPane = page.getByTestId("side-thread-pane");
  await expect.element(sideChatPane).toBeVisible();

  const forkCommands = () =>
    dispatchedCommands().filter((command) => command.type === "thread.fork");
  expect(forkCommands()).toHaveLength(1);
  const sideChatId = forkCommands()[0]!.targetThreadId;
  const sideChatKey = `${ENVIRONMENT_ID}:${sideChatId}`;

  await vi.waitFor(() => {
    const prompt = useComposerDraftStore.getState().draftsByThreadKey[sideChatKey]?.prompt ?? "";
    expect(collectAssistantCitations(prompt).map((entry) => entry.citation.text.trim())).toEqual([
      `Answer 0 for ${thread.id}.`,
    ]);
  });

  await vi.waitFor(() => {
    const active = document.activeElement;
    expect(active?.closest(`[data-side-chat-pane="${sideChatId}"]`)).not.toBeNull();
  });

  // Select another line in the main chat while that side chat is open -> smartly switches to Add to side chat.
  const secondLine = page.getByText("ran the tests");
  await userEvent.tripleClick(secondLine);
  const addToSideChat = page.getByRole("button", {
    name: "Add selection to open side chat",
  });
  await expect.element(addToSideChat).toBeVisible();
  await expect.element(addToSideChat).toHaveTextContent("Add to side chat");

  // Click Add to side chat -> appends to the existing open side chat without forking a second one.
  await userEvent.click(addToSideChat);
  expect(forkCommands()).toHaveLength(1);

  await vi.waitFor(() => {
    const prompt = useComposerDraftStore.getState().draftsByThreadKey[sideChatKey]?.prompt ?? "";
    expect(collectAssistantCitations(prompt).map((entry) => entry.citation.text.trim())).toEqual([
      `Answer 0 for ${thread.id}.`,
      "ran the tests",
    ]);
  });
});
