import { useAtomValue } from "@effect/atom-react";
import type { AdvertisedEndpoint, DesktopServerExposureState } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import { APP_DISPLAY_NAME } from "~/branding";
import { requestConfirmDialog } from "~/confirmDialog";
import { refreshDesktopNetworkAccessState } from "~/state/desktopNetworkAccess";
import { desktopTailscaleStatusAtom, noDesktopTailscaleStatusAtom } from "~/state/desktopTailscale";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

/**
 * Independent desktop toggle that exposes the backend over Tailscale IPv4 while refusing
 * LAN connections, without turning on passwordless Tailscale sign-in.
 */
export function TailscaleDirectRow({
  state,
  advertisedEndpoints,
  wslOnly,
  managed,
}: {
  readonly state: DesktopServerExposureState | null;
  readonly advertisedEndpoints: ReadonlyArray<AdvertisedEndpoint>;
  readonly wslOnly: boolean;
  /** Why a managed policy keeps it off, if one does. */
  readonly managed: string | undefined;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const [isUpdating, setIsUpdating] = useState(false);
  const enabled = state?.tailscaleDirectEnabled === true && !wslOnly;
  // Only query the desktop Tailscale CLI when direct access is enabled so Mac App Store
  // builds never raise an unsolicited data-access prompt while the switch is off.
  const tailscaleResult = useAtomValue(
    enabled ? desktopTailscaleStatusAtom(0) : noDesktopTailscaleStatusAtom,
  );
  const tailscaleStatus = AsyncResult.isSuccess(tailscaleResult) ? tailscaleResult.value : null;

  const tailnetIpv4Endpoint = advertisedEndpoints.find(
    (endpoint) =>
      endpoint.provider.id === "tailscale" &&
      endpoint.reachability === "private-network" &&
      endpoint.httpBaseUrl.startsWith("http://"),
  );

  const willRestartBackend =
    state !== null && state.mode === "local-only" && state.tailscaleSignInEnabled !== true;

  const handleChange = async (next: boolean) => {
    const bridge = window.desktopBridge;
    if (!bridge) return;
    const confirmed = await requestConfirmDialog(
      next
        ? willRestartBackend
          ? gt(
              "Turn on Tailscale direct access?\n{app} will listen on your Tailscale interface for authenticated devices and linked environments while refusing LAN connections. Remote-access authentication will be enabled, your firewall may ask to allow incoming connections, and {app} will restart.",
              { app: APP_DISPLAY_NAME },
            )
          : gt(
              "Turn on Tailscale direct access?\n{app} will keep accepting authenticated tailnet connections even if Network access or Tailscale sign-in is turned off later.",
              { app: APP_DISPLAY_NAME },
            )
        : willRestartBackend
          ? gt(
              "Turn off Tailscale direct access?\nLinked environments will fall back to your tunnel or HTTPS address. {app} will restart.",
              { app: APP_DISPLAY_NAME },
            )
          : gt("Turn off Tailscale direct access?"),
    );
    if (confirmed !== true) return;
    setIsUpdating(true);
    try {
      await bridge.setTailscaleDirectEnabled(next);
      refreshDesktopNetworkAccessState();
    } catch (error) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Could not change Tailscale direct access"),
          description: error instanceof Error ? error.message : gt("The setting was not saved."),
        }),
      );
    }
    setIsUpdating(false);
  };

  const statusNode = (() => {
    if (!enabled) return null;
    if (tailscaleStatus?.state === "not_installed" || tailscaleStatus?.state === "unreadable") {
      return (
        <span className="block text-warning">
          {gt(
            "Tailscale CLI is unavailable on this machine. Install or enable the Tailscale CLI so linked environments can verify tailnet routes.",
          )}
        </span>
      );
    }
    if (
      tailscaleStatus !== null &&
      tailscaleStatus.state !== "running" &&
      tailscaleStatus.state !== "starting"
    ) {
      return (
        <span className="block text-muted-foreground">
          {gt(
            "Tailscale is not connected right now. Linked environments will fall back to your tunnel or HTTPS address until Tailscale is running.",
          )}
        </span>
      );
    }
    if (tailnetIpv4Endpoint !== undefined) {
      return (
        <span className="block text-muted-foreground">
          <T>
            Listening on <Var>{tailnetIpv4Endpoint.httpBaseUrl.replace(/\/+$/u, "")}</Var>
          </T>
        </span>
      );
    }
    return null;
  })();

  return (
    <SettingsRow
      title={searchableSetting("tailscale-direct").title}
      description={
        wslOnly
          ? gt("Not available while WSL only is on. Turn off WSL only to use it.")
          : enabled
            ? gt(
                "Accepts authenticated connections from your devices and linked environments over Tailscale IPv4 while refusing LAN connections.",
              )
            : gt(
                "Let linked environments and your devices connect directly over Tailscale IPv4 for low latency without exposing this machine to your LAN.",
              )
      }
      status={statusNode}
      control={
        <Switch
          checked={enabled}
          disabled={isUpdating || state === null || wslOnly}
          onCheckedChange={(checked) => void handleChange(checked)}
          aria-label={gt("Enable Tailscale direct access")}
        />
      }
      managed={enabled ? undefined : managed}
    />
  );
}
