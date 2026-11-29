import { RegistryContext } from "@effect/atom-react";
import type {
  AdvertisedEndpoint,
  DesktopServerExposureState,
  DesktopTailscaleStatus,
} from "@t3tools/contracts";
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

const tailnetEndpoint: AdvertisedEndpoint = {
  id: "tailscale-ipv4",
  label: "Tailscale",
  httpBaseUrl: "http://100.64.0.10:3773/",
  wsBaseUrl: "ws://100.64.0.10:3773/ws",
  reachability: "private-network",
  provider: { id: "tailscale", label: "Tailscale", kind: "private-network", isAddon: false },
  compatibility: { hostedHttpsApp: "mixed-content-blocked", desktopApp: "compatible" },
  source: "server",
  status: "available",
};

describe("TailscaleDirectRow", () => {
  it("does not probe desktop Tailscale status while turned off and confirms before enabling", async () => {
    using _confirmReset = { [Symbol.dispose]: () => resetConfirmDialogForTests() };
    const getTailscaleStatus = vi.fn(async (): Promise<DesktopTailscaleStatus> => ({
      state: "running",
      checkedAt: "2026-11-29T00:00:00.000Z",
      peers: [],
    }));
    const setTailscaleDirectEnabled = vi.fn(async (enabled: boolean) => ({
      state: makeState({ tailscaleDirectEnabled: enabled }),
      requiresRelaunch: true,
    }));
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
        <TailscaleDirectRow
          state={makeState()}
          advertisedEndpoints={[]}
          wslOnly={false}
          managed={undefined}
        />
      </RegistryContext.Provider>,
    );

    const toggle = screen.getByRole("switch", { name: "Enable Tailscale direct access" });
    await expect.element(toggle).not.toBeChecked();
    expect(getTailscaleStatus).not.toHaveBeenCalled();

    await toggle.click();
    expect(seenMessages).toHaveLength(1);
    expect(seenMessages[0]).toContain("will restart");
    expect(setTailscaleDirectEnabled).toHaveBeenCalledWith(true);
  });

  it("shows listening 100.x address when enabled and running, and warns when CLI is unavailable", async () => {
    const getTailscaleStatus = vi.fn(async (): Promise<DesktopTailscaleStatus> => ({
      state: "running",
      checkedAt: "2026-11-29T00:00:00.000Z",
      peers: [],
    }));
    using _bridge = stubGlobal("desktopBridge", {
      getTailscaleStatus,
      setTailscaleDirectEnabled: vi.fn(async () => ({
        state: makeState({ tailscaleDirectEnabled: true }),
        requiresRelaunch: false,
      })),
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
    });

    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };

    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <TailscaleDirectRow
          state={makeState({ tailscaleDirectEnabled: true })}
          advertisedEndpoints={[tailnetEndpoint]}
          wslOnly={false}
          managed={undefined}
        />
      </RegistryContext.Provider>,
    );

    await expect
      .element(screen.getByText(/Listening on http:\/\/100\.64\.0\.10:3773/))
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
          advertisedEndpoints={[]}
          wslOnly={false}
          managed={undefined}
        />
      </RegistryContext.Provider>,
    );
    await expect.element(screen2.getByText(/Tailscale CLI is unavailable/)).toBeVisible();
  });
});
