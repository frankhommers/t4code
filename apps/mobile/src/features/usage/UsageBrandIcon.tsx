import type { UsageProviderKind } from "@t3tools/contracts";
import {
  PROVIDER_BRAND_ICONS,
  resolveProviderBrandIcon,
  type ProviderBrandIconId,
} from "@t3tools/shared/providerBrandIcons";
import { sanitizeUsageAccountLabel } from "@t3tools/shared/usageLimitsDisplay";
import { View } from "react-native";
import { SvgXml } from "react-native-svg";
import { useResolveClassNames } from "uniwind";

import { ProviderIcon } from "../../components/ProviderIcon";
import { AppText as Text } from "../../components/ui/AppText";

function usageProviderDriverKind(provider: UsageProviderKind): string {
  return provider === "claude" ? "claudeAgent" : provider;
}

export function UsageModelVendorIcon({
  brandIconId,
  provider,
  size = 20,
}: {
  readonly brandIconId: ProviderBrandIconId | null;
  readonly provider: UsageProviderKind;
  readonly size?: number | undefined;
}) {
  const foregroundStyle = useResolveClassNames("text-foreground");
  const tintColor = typeof foregroundStyle.color === "string" ? foregroundStyle.color : undefined;

  if (brandIconId !== null) {
    const asset = PROVIDER_BRAND_ICONS[brandIconId];
    return (
      <SvgXml
        xml={asset.svg}
        width={size}
        height={size}
        color={asset.monochrome ? tintColor : undefined}
      />
    );
  }

  return <ProviderIcon provider={usageProviderDriverKind(provider)} size={size} />;
}

export function UsageBrandIcon({
  driver,
  label,
  providerHint,
  size = 16,
}: {
  readonly driver?: string | undefined;
  readonly label: string;
  readonly providerHint?: string | undefined;
  readonly size?: number | undefined;
}) {
  const foregroundStyle = useResolveClassNames("text-foreground");
  const tintColor = typeof foregroundStyle.color === "string" ? foregroundStyle.color : undefined;

  if (driver !== undefined) {
    return <ProviderIcon provider={driver} size={size} />;
  }

  const asset =
    (providerHint ? resolveProviderBrandIcon(providerHint) : null) ??
    resolveProviderBrandIcon(label);

  const boxSize = size + 4;
  if (asset) {
    return (
      <View
        className="items-center justify-center rounded-md bg-subtle"
        style={{ width: boxSize, height: boxSize }}
      >
        <SvgXml
          xml={asset.svg}
          width={size - 2}
          height={size - 2}
          color={asset.monochrome ? tintColor : undefined}
        />
      </View>
    );
  }

  const initial = sanitizeUsageAccountLabel(label).slice(0, 1).toUpperCase() || "?";
  return (
    <View
      className="items-center justify-center rounded-md bg-subtle"
      style={{ width: boxSize, height: boxSize }}
    >
      <Text className="text-[10px] font-t3-semibold text-foreground-muted">{initial}</Text>
    </View>
  );
}
