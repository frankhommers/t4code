import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import "~/routes/_chat.settings.general";
import "~/routes/_chat.settings.connections";
import "~/routes/_chat.settings.appearance";
import "~/routes/_chat.settings.providers";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { act, render } from "../../../test/render";
import { clearLastSettingsPath, readLastSettingsPath } from "./lastSettingsSection";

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

it("remembers the last visited settings section across reopen without hover preloads overwriting it", async () => {
  clearLastSettingsPath();
  using _resetLastSettingsPath = { [Symbol.dispose]: () => clearLastSettingsPath() };
  const thread = threadWithHistory("thread-settings-memory", 1);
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

  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  // First time entering Settings lands on General.
  await act(() => router.navigate({ to: "/settings" }));
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe("/settings/general");
  });

  // Switch to Environments (/settings/connections) via the Settings sidebar.
  const environmentsButton = page.getByRole("button", { name: "Environments", exact: true });
  await expect.element(environmentsButton).toBeVisible();
  await userEvent.click(environmentsButton);
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe("/settings/connections");
    expect(readLastSettingsPath()).toBe("/settings/connections");
  });

  // Hovering Appearance triggers preloadRoute — must NOT overwrite the remembered section.
  await userEvent.hover(page.getByRole("button", { name: "Appearance", exact: true }));
  expect(readLastSettingsPath()).toBe("/settings/connections");

  // Close Settings (return to thread) and re-enter via /settings.
  await act(() => router.navigate({ href: `/${ENVIRONMENT_ID}/${thread.id}` }));
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${thread.id}`);
  });

  await act(() => router.navigate({ to: "/settings" }));
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe("/settings/connections");
  });

  // Switching to Providers and reopening remembers Providers.
  await userEvent.click(page.getByRole("button", { name: "Providers", exact: true }));
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe("/settings/providers");
    expect(readLastSettingsPath()).toBe("/settings/providers");
  });
  await act(() => router.navigate({ href: `/${ENVIRONMENT_ID}/${thread.id}` }));
  await act(() => router.navigate({ to: "/settings" }));
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe("/settings/providers");
  });
});
