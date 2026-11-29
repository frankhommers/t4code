import { msg, useGT, useMessages } from "gt-react-native";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import * as Dialog from "../../components/ui/Dialog";
import { useAtomValue } from "@effect/atom-react";
import {
  connectionCatalogDisplayUrl,
  pullRequestRoutingConnectionKey,
  pullRequestRoutingPermissionFor,
  type PullRequestRoutingPermission,
} from "@t3tools/client-runtime/connection";
import { resolveEnvironmentLabel, resolveEnvironmentMachineKind } from "@t3tools/contracts";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { ListDivider } from "../../components/ui/ListDivider";
import { SettingsIconTile } from "../../components/ui/SettingsIconTile";
import { environmentCatalog } from "../../connection/catalog";
import { environmentServerConfigsAtom } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "../settings/components/SettingsSection";

const options: ReadonlyArray<{
  value: PullRequestRoutingPermission;
  label: string;
  description: string;
}> = [
  {
    value: "off",
    label: msg("Off", { $context: "pull request routing permission" }),
    description: msg("Keep source control requests on this environment."),
  },
  {
    value: "read",
    label: msg("Read PRs"),
    description: msg("Share PR data with other enabled environments."),
  },
  {
    value: "read-write",
    label: msg("Read and act"),
    description: msg(
      "Actions may use broader source control permissions than the original environment.",
    ),
  },
];

export function PullRequestRoutingSettings() {
  const gt = useGT();
  const m = useMessages();
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const permissions = useAtomValue(environmentCatalog.pullRequestRoutingPermissionsValueAtom);
  const update = useAtomCommand(environmentCatalog.setPullRequestRoutingPermission);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  if (catalog.entries.size === 0) return null;

  return (
    <SettingsSection
      title={gt("Pull request routing")}
      footer={gt(
        "Choose environments you trust to share PR data and use each other's source control access. Enable both environments. This applies only to this client.",
      )}
    >
      {[...catalog.entries.values()].map((entry, index) => {
        const environmentId = entry.target.environmentId;
        const serverConfig = serverConfigs.get(environmentId) ?? null;
        const label = resolveEnvironmentLabel(serverConfig, entry.target.label);
        const selected = pullRequestRoutingPermissionFor(entry, permissions);
        const disabled =
          !catalog.isReady || saving || pullRequestRoutingConnectionKey(entry) === null;
        return (
          <View key={environmentId}>
            {index > 0 ? <ListDivider inset="tile" /> : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt("{environment} pull request routing", {
                environment: label,
              })}
              accessibilityState={{ expanded: expanded === environmentId }}
              className="min-h-[56px] flex-row items-center gap-3.5 px-4 py-3 active:opacity-70"
              onPress={() => setExpanded(expanded === environmentId ? null : environmentId)}
            >
              <SettingsIconTile tone="neutral">
                <EnvironmentMachineSymbol
                  kind={resolveEnvironmentMachineKind(serverConfig)}
                  size={15}
                  tintColorClassName="accent-icon"
                />
              </SettingsIconTile>
              <View className="min-w-0 flex-1 gap-0.5">
                <Text textRole="body" className="font-t3-medium text-foreground" numberOfLines={1}>
                  {label}
                </Text>
                <Text textRole="footnote" className="text-foreground-muted" numberOfLines={1}>
                  {connectionCatalogDisplayUrl(entry) ?? "T4 Connect"}
                </Text>
              </View>
              <Text className="text-sm text-foreground-muted">
                {m(options.find((option) => option.value === selected)?.label ?? "")}
              </Text>
              <SymbolView
                name={expanded === environmentId ? "chevron.up" : "chevron.down"}
                size={12}
                tintColorClassName="accent-chevron"
                type="monochrome"
                weight="semibold"
              />
            </Pressable>
            {expanded === environmentId
              ? options.map((option) => (
                  <View key={option.value}>
                    <ListDivider inset="text" />
                    <ListChoiceRow
                      label={m(option.label)}
                      description={m(option.description)}
                      selected={selected === option.value}
                      disabled={disabled}
                      onPress={() => {
                        setSaving(true);
                        void update({ environmentId, permission: option.value }).then((result) => {
                          setSaving(false);
                          if (result._tag === "Failure")
                            Dialog.alert(
                              gt("Could not save pull request routing permission"),
                              gt("Try again before leaving this screen."),
                            );
                        });
                      }}
                    />
                  </View>
                ))
              : null}
          </View>
        );
      })}
    </SettingsSection>
  );
}
