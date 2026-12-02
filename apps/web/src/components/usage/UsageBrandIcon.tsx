import type { ProviderDriverKind, UsageProviderKind } from "@t3tools/contracts";
import {
  PROVIDER_BRAND_ICONS,
  resolveProviderBrandIcon,
  type ProviderBrandIconId,
} from "@t3tools/shared/providerBrandIcons";
import { sanitizeUsageAccountLabel } from "@t3tools/shared/usageLimitsDisplay";

import { cn } from "../../lib/utils";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { PROVIDER_PRESENTATION } from "./usageProviders";

export function UsageModelVendorIcon({
  brandIconId,
  provider,
  className = "size-4",
}: {
  readonly brandIconId: ProviderBrandIconId | null;
  readonly provider: UsageProviderKind;
  readonly className?: string | undefined;
}) {
  if (brandIconId !== null) {
    const asset = PROVIDER_BRAND_ICONS[brandIconId];
    return (
      <img
        src={asset.dataUri}
        alt=""
        aria-hidden="true"
        className={cn("shrink-0 object-contain", asset.monochrome && "dark:invert", className)}
      />
    );
  }

  const presentation = PROVIDER_PRESENTATION[provider];
  return (
    <ProviderInstanceIcon
      driverKind={presentation.driverKind}
      displayName={presentation.label}
      iconClassName={className}
    />
  );
}

export function UsageBrandIcon({
  driver,
  label,
  providerHint,
  size = "sm",
  className,
}: {
  readonly driver?: ProviderDriverKind | undefined;
  readonly label: string;
  readonly providerHint?: string | undefined;
  readonly size?: "sm" | "md" | undefined;
  readonly className?: string | undefined;
}) {
  const containerClass = size === "md" ? "size-5" : "size-4.5";
  const imgClass = size === "md" ? "size-4" : "size-3.5";

  if (driver !== undefined) {
    return (
      <ProviderInstanceIcon
        driverKind={driver}
        displayName={label}
        indicatorBackground="var(--background)"
        className={cn(containerClass, "shrink-0", className)}
        iconClassName={cn(imgClass, "text-foreground/80")}
      />
    );
  }

  const asset =
    (providerHint ? resolveProviderBrandIcon(providerHint) : null) ??
    resolveProviderBrandIcon(label);

  if (asset) {
    return (
      <span
        className={cn(
          containerClass,
          "inline-flex shrink-0 items-center justify-center rounded-md bg-muted/70",
          className,
        )}
        aria-hidden="true"
      >
        <img
          src={asset.dataUri}
          alt=""
          className={cn(imgClass, "object-contain", asset.monochrome && "dark:invert")}
        />
      </span>
    );
  }

  const initial = sanitizeUsageAccountLabel(label).slice(0, 1).toUpperCase() || "?";
  return (
    <span
      className={cn(
        containerClass,
        "inline-flex shrink-0 items-center justify-center rounded-md bg-muted text-3xs font-semibold text-muted-foreground",
        className,
      )}
      aria-hidden="true"
    >
      {initial}
    </span>
  );
}
