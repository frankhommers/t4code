import { RegistryContext } from "@effect/atom-react";
import type { DesktopServerExposureState, DesktopTailscaleStatus } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import {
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

  it("shows ready status when enabled and running, and warns when CLI is unavailable", async () => {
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
        />
      </RegistryContext.Provider>,
    );

    await expect
      .element(screen.getByText(/Ready for certificate-pinned Tailscale direct peer links/))
      .toBeVisible();
    expect(getTailscaleStatus).toHaveBeenCalledOnce();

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
        />
      </RegistryContext.Provider>,
    );
    await expect.element(screen2.getByText(/Tailscale CLI is unavailable/)).toBeVisible();
  });
});
