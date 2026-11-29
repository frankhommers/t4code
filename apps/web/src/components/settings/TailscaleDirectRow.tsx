import { useAtomValue } from "@effect/atom-react";
import type { DesktopServerExposureState } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react";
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
 * Independent desktop toggle that runs the dedicated certificate-pinned TLS listener for
 * authenticated linked environments over Tailscale IPv4 without exposing the local app to LAN.
 */
export function TailscaleDirectRow({
  state,
  wslOnly,
  managed,
  listenerActive,
}: {
  readonly state: DesktopServerExposureState | null;
  readonly wslOnly: boolean;
  /** Why a managed policy keeps it off, if one does. */
  readonly managed: string | undefined;
  /** Whether the local backend's pinned-TLS tailnet peer listener is actually bound. */
  readonly listenerActive?: boolean | undefined;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const [isUpdating, setIsUpdating] = useState(false);
  const [tailscaleRefreshKey, setTailscaleRefreshKey] = useState(0);
  const enabled = state?.tailscaleDirectEnabled === true && !wslOnly;
  const networkAccessOn = state?.mode === "network-accessible";
  const signInOn = state?.tailscaleSignInEnabled === true;
  // Only query the desktop Tailscale CLI when direct access is enabled so Mac App Store
  // builds never raise an unsolicited data-access prompt while the switch is off.
  const tailscaleResult = useAtomValue(
    enabled ? desktopTailscaleStatusAtom(tailscaleRefreshKey) : noDesktopTailscaleStatusAtom,
  );
  const tailscaleStatus = AsyncResult.isSuccess(tailscaleResult) ? tailscaleResult.value : null;

  const willRestartBackend = state !== null && !networkAccessOn && !signInOn;

  const confirmMessageFor = (next: boolean) => {
    if (next) {
      return willRestartBackend
        ? gt(
            "Turn on Tailscale direct access?\n{app} will start a certificate-pinned TLS listener for Tailscale connections from linked environments while keeping the local app off your LAN. Your firewall may ask to allow incoming connections, and {app} will restart.",
            { app: APP_DISPLAY_NAME },
          )
        : gt(
            "Turn on Tailscale direct access?\n{app} will keep its certificate-pinned Tailscale direct listener running for linked environments even if Network access or Tailscale sign-in is turned off later.",
            { app: APP_DISPLAY_NAME },
          );
    }
    if (willRestartBackend) {
      return gt(
        "Turn off Tailscale direct access?\nLinked environments will fall back to your tunnel or HTTPS address, and {app} will restart.",
        { app: APP_DISPLAY_NAME },
      );
    }
    if (networkAccessOn && signInOn) {
      return gt(
        "Turn off Tailscale direct access?\nNetwork access and Tailscale sign-in are still on, so linked environments can keep using Tailscale direct until both are turned off.",
      );
    }
    if (networkAccessOn) {
      return gt(
        "Turn off Tailscale direct access?\nNetwork access is still on, so linked environments can keep using Tailscale direct until Network access is turned off.",
      );
    }
    return gt(
      "Turn off Tailscale direct access?\nTailscale sign-in is still on, so linked environments can keep using Tailscale direct until Tailscale sign-in is turned off.",
    );
  };

  const handleChange = async (next: boolean) => {
    const bridge = window.desktopBridge;
    if (!bridge) return;
    const confirmed = await requestConfirmDialog(confirmMessageFor(next));
    if (confirmed !== true) return;
    setIsUpdating(true);
    try {
      await bridge.setTailscaleDirectEnabled(next);
      refreshDesktopNetworkAccessState();
      if (next) {
        setTailscaleRefreshKey((value) => value + 1);
      }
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
    if (listenerActive === false) {
      return (
        <span className="block text-warning">
          {gt("Tailscale direct listener failed to start on this machine. Check the server log.")}
        </span>
      );
    }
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
    if (listenerActive === true && tailscaleStatus?.state === "running") {
      return (
        <span className="block text-muted-foreground">
          {gt("Listening for certificate-pinned Tailscale direct peer links.")}
        </span>
      );
    }
    return null;
  })();

  const description = (() => {
    if (wslOnly) {
      return gt("Not available while WSL only is on. Turn off WSL only to use it.");
    }
    if (enabled) {
      return networkAccessOn
        ? gt(
            "Accepts certificate-pinned TLS connections from linked environments over Tailscale IPv4 alongside Network access.",
          )
        : gt(
            "Accepts certificate-pinned TLS connections from linked environments over Tailscale IPv4 while keeping the local app off your LAN.",
          );
    }
    return networkAccessOn || signInOn
      ? gt(
          "Keep certificate-pinned Tailscale IPv4 connections open for linked environments even if Network access or Tailscale sign-in is turned off.",
        )
      : gt(
          "Let linked environments connect directly over Tailscale IPv4 using certificate-pinned TLS without exposing this machine to your LAN.",
        );
  })();

  return (
    <SettingsRow
      title={searchableSetting("tailscale-direct").title}
      description={description}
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
