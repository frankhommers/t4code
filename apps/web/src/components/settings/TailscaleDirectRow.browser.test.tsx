import { RegistryContext } from "@effect/atom-react";
import type { DesktopServerExposureState, DesktopTailscaleStatus } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  completeConfirmDialogClose,
  readConfirmDialogState,
  resetConfirmDialogForTests,
  respondToConfirmDialog,
  subscribeConfirmDialogHost,
} from "~/confirmDialog";
import { render, stubGlobal } from "../../../test/render";
import "../../index.css";
import { TailscaleDirectRow } from "./TailscaleDirectRow";

const makeState = (
  overrides?: Partial<DesktopServerExposureState>,
): DesktopServerExposureState => ({
  mode: "local-only",
  endpointUrl: null,
  advertisedHost: null,
  port: 3773,
  tailscaleServeEnabled: false,
  tailscaleServePort: 443,
  tailscaleDirectEnabled: false,
  tailscaleSignInEnabled: false,
  ...overrides,
});

describe("TailscaleDirectRow", () => {
  it("does not probe desktop Tailscale status while turned off and confirms accurate pinned-TLS restart", async () => {
    using _confirmReset = { [Symbol.dispose]: () => resetConfirmDialogForTests() };
    const getTailscaleStatus = vi.fn(async (): Promise<DesktopTailscaleStatus> => ({
      state: "running",
      checkedAt: "2026-11-29T00:00:00.000Z",
      peers: [],
    }));
    const setTailscaleDirectEnabled = vi.fn(async (enabled: boolean) =>
      makeState({ tailscaleDirectEnabled: enabled }),
    );
    using _bridge = stubGlobal("desktopBridge", {
      getTailscaleStatus,
      setTailscaleDirectEnabled,
      getServerExposureState: vi.fn(async () => makeState()),
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
    });

    const seenMessages: Array<string> = [];
    const unsubscribe = subscribeConfirmDialogHost(() => {
      const current = readConfirmDialogState();
      if (current.status === "confirming") {
        seenMessages.push(current.message);
        respondToConfirmDialog(true);
      }
    });
    using _unsub = { [Symbol.dispose]: () => unsubscribe() };

    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <TailscaleDirectRow state={makeState()} wslOnly={false} managed={undefined} />
      </RegistryContext.Provider>,
    );

    const toggle = screen.getByRole("switch", { name: "Enable Tailscale direct access" });
    await expect.element(toggle).not.toBeChecked();
    expect(getTailscaleStatus).not.toHaveBeenCalled();

    await toggle.click();
    expect(seenMessages).toHaveLength(1);
    expect(seenMessages[0]).toContain("certificate-pinned TLS listener");
    expect(seenMessages[0]).toContain("will restart");
    expect(seenMessages[0]).not.toContain("Remote-access authentication will be enabled");
    expect(setTailscaleDirectEnabled).toHaveBeenCalledWith(true);
  });

  it("uses accurate network-accessible copy and warns on turn-off when Network access stays on", async () => {
    using _confirmReset = { [Symbol.dispose]: () => resetConfirmDialogForTests() };
    const setTailscaleDirectEnabled = vi.fn(async (enabled: boolean) =>
      makeState({ mode: "network-accessible", tailscaleDirectEnabled: enabled }),
    );
    using _bridge = stubGlobal("desktopBridge", {
      getTailscaleStatus: vi.fn(async (): Promise<DesktopTailscaleStatus> => ({
        state: "running",
        checkedAt: "2026-11-29T00:00:00.000Z",
        peers: [],
      })),
      setTailscaleDirectEnabled,
      getServerExposureState: vi.fn(async () =>
        makeState({ mode: "network-accessible", tailscaleDirectEnabled: true }),
      ),
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
    });

    const seenMessages: Array<string> = [];
    const unsubscribe = subscribeConfirmDialogHost(() => {
      const current = readConfirmDialogState();
      if (current.status === "confirming") {
        seenMessages.push(current.message);
        respondToConfirmDialog(true);
      }
    });
    using _unsub = { [Symbol.dispose]: () => unsubscribe() };

    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <TailscaleDirectRow
          state={makeState({ mode: "network-accessible", tailscaleDirectEnabled: true })}
          wslOnly={false}
          managed={undefined}
        />
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByText(/alongside Network access/)).toBeVisible();
    await screen.getByRole("switch", { name: "Enable Tailscale direct access" }).click();
    expect(seenMessages).toHaveLength(1);
    expect(seenMessages[0]).toContain("Network access is still on");
    expect(setTailscaleDirectEnabled).toHaveBeenCalledWith(false);
  });

  it("shows listening status only when listener is active and running, and warns on failure or missing CLI", async () => {
    const getTailscaleStatus = vi.fn(async (): Promise<DesktopTailscaleStatus> => ({
      state: "running",
      checkedAt: "2026-11-29T00:00:00.000Z",
      peers: [],
    }));
    using _bridge = stubGlobal("desktopBridge", {
      getTailscaleStatus,
      setTailscaleDirectEnabled: vi.fn(async () => makeState({ tailscaleDirectEnabled: true })),
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
    });

    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <TailscaleDirectRow
          state={makeState({ tailscaleDirectEnabled: true })}
          wslOnly={false}
          managed={undefined}
          listenerActive={true}
        />
      </RegistryContext.Provider>,
    );

    await expect
      .element(screen.getByText(/Listening for certificate-pinned Tailscale direct peer links/))
      .toBeVisible();
    expect(getTailscaleStatus).toHaveBeenCalledOnce();

    // When the listener failed to bind, warn instead of claiming ready.
    const registryFailed = AtomRegistry.make();
    using _registryFailed = { [Symbol.dispose]: () => registryFailed.dispose() };
    await using screenFailed = await render(
      <RegistryContext.Provider value={registryFailed}>
        <TailscaleDirectRow
          state={makeState({ tailscaleDirectEnabled: true })}
          wslOnly={false}
          managed={undefined}
          listenerActive={false}
        />
      </RegistryContext.Provider>,
    );
    await expect
      .element(screenFailed.getByText(/Tailscale direct listener failed to start/))
      .toBeVisible();

    const registry2 = AtomRegistry.make();
    using _registry2 = { [Symbol.dispose]: () => registry2.dispose() };
    getTailscaleStatus.mockResolvedValue({
      state: "not_installed",
      checkedAt: "2026-11-29T00:00:00.000Z",
      peers: [],
    });
    await using screen2 = await render(
      <RegistryContext.Provider value={registry2}>
        <TailscaleDirectRow
          state={makeState({ tailscaleDirectEnabled: true })}
          wslOnly={false}
          managed={undefined}
          listenerActive={true}
        />
      </RegistryContext.Provider>,
    );
    await expect.element(screen2.getByText(/Tailscale CLI is unavailable/)).toBeVisible();
  });

  it("handles sign-in-only copy without restart and respects managed policy lock", async () => {
    using _confirmReset = { [Symbol.dispose]: () => resetConfirmDialogForTests() };
    const setTailscaleDirectEnabled = vi.fn(async (enabled: boolean) =>
      makeState({ tailscaleSignInEnabled: true, tailscaleDirectEnabled: enabled }),
    );
    using _bridge = stubGlobal("desktopBridge", {
      getTailscaleStatus: vi.fn(async (): Promise<DesktopTailscaleStatus> => ({
        state: "running",
        checkedAt: "2026-11-29T00:00:00.000Z",
        peers: [],
      })),
      setTailscaleDirectEnabled,
      getServerExposureState: vi.fn(async () => makeState({ tailscaleSignInEnabled: true })),
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
    });

    const seenMessages: Array<string> = [];
    const unsubscribe = subscribeConfirmDialogHost(() => {
      const current = readConfirmDialogState();
      if (current.status === "confirming") {
        seenMessages.push(current.message);
        respondToConfirmDialog(true);
        completeConfirmDialogClose();
      }
    });
    using _unsub = { [Symbol.dispose]: () => unsubscribe() };

    // Turning direct access ON when Tailscale sign-in is already on does not say "will restart".
    const registryOn = AtomRegistry.make();
    using _registryOn = { [Symbol.dispose]: () => registryOn.dispose() };
    await using screenOn = await render(
      <RegistryContext.Provider value={registryOn}>
        <TailscaleDirectRow
          state={makeState({ tailscaleSignInEnabled: true, tailscaleDirectEnabled: false })}
          wslOnly={false}
          managed={undefined}
        />
      </RegistryContext.Provider>,
    );
    await screenOn.getByRole("switch", { name: "Enable Tailscale direct access" }).click();
    expect(seenMessages).toHaveLength(1);
    expect(seenMessages[0]).not.toContain("will restart");
    expect(seenMessages[0]).toContain("keep its certificate-pinned Tailscale direct listener");

    // Turning direct access OFF when Tailscale sign-in is still on names Tailscale sign-in.
    const registryOff = AtomRegistry.make();
    using _registryOff = { [Symbol.dispose]: () => registryOff.dispose() };
    await using screenOff = await render(
      <RegistryContext.Provider value={registryOff}>
        <TailscaleDirectRow
          state={makeState({ tailscaleSignInEnabled: true, tailscaleDirectEnabled: true })}
          wslOnly={false}
          managed={undefined}
        />
      </RegistryContext.Provider>,
    );
    await screenOff.getByRole("switch", { name: "Enable Tailscale direct access" }).click();
    expect(seenMessages).toHaveLength(2);
    expect(seenMessages[1]).toContain("Tailscale sign-in is still on");

    // Managed policy renders the toggle inside an inert wrapper when direct access is off.
    const registryManaged = AtomRegistry.make();
    using _registryManaged = { [Symbol.dispose]: () => registryManaged.dispose() };
    await using screenManaged = await render(
      <RegistryContext.Provider value={registryManaged}>
        <TailscaleDirectRow
          state={makeState({ tailscaleDirectEnabled: false })}
          wslOnly={false}
          managed="Managed by Example Corp."
        />
      </RegistryContext.Provider>,
    );
    const managedSwitch = screenManaged.container.querySelector('[role="switch"]');
    expect(managedSwitch?.closest("[inert]")).not.toBeNull();
  });
});
