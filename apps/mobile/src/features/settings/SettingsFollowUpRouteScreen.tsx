import { msg, T, useGT, useMessages, Var } from "gt-react-native";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  DEFAULT_MOBILE_MENTION_MENU_SETTINGS,
  type MentionCategoryMode,
  type MentionMenuSettings,
  type MentionModelMode,
} from "@t3tools/contracts/settings";

import { AppText as Text } from "../../components/ui/AppText";
import { DEFAULT_FOLLOW_UP_BEHAVIOR, type FollowUpBehavior } from "../../lib/followUpBehavior";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { ListChoiceRow as SettingsChoiceRow } from "../../components/ui/ListChoiceRow";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsScreen } from "./components/SettingsScreen";

const FOLLOW_UP_OPTIONS: ReadonlyArray<{
  readonly behavior: FollowUpBehavior;
  readonly label: string;
  readonly description: string;
}> = [
  {
    behavior: "queue",
    label: msg("Queue", { $context: "verb, follow-up behavior" }),
    description: msg("Your message waits and runs after the current turn finishes."),
  },
  {
    behavior: "steer",
    label: msg("Steer", { $context: "verb, follow-up behavior" }),
    description: msg("Your message reaches the agent right away, changing what it is working on."),
  },
];

const MENTION_CATEGORY_OPTIONS: ReadonlyArray<{
  readonly value: MentionCategoryMode;
  readonly label: string;
}> = [
  { value: "always", label: msg("Always") },
  { value: "search-only", label: msg("Search only") },
  { value: "off", label: msg("Off") },
];

const MENTION_MODEL_OPTIONS: ReadonlyArray<{
  readonly value: MentionModelMode;
  readonly label: string;
}> = [
  { value: "all", label: msg("All") },
  { value: "favorites", label: msg("Favorites") },
  { value: "search-only", label: msg("Search only") },
  { value: "off", label: msg("Off") },
];

export function SettingsFollowUpRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferencesReady = AsyncResult.isSuccess(preferencesResult) && !preferencesResult.waiting;
  const selectedBehavior = AsyncResult.isSuccess(preferencesResult)
    ? (preferencesResult.value.followUpBehavior ?? DEFAULT_FOLLOW_UP_BEHAVIOR)
    : null;
  const mentionMenu: MentionMenuSettings = AsyncResult.isSuccess(preferencesResult)
    ? (preferencesResult.value.mentionMenu ?? DEFAULT_MOBILE_MENTION_MENU_SETTINGS)
    : DEFAULT_MOBILE_MENTION_MENU_SETTINGS;
  const updateMentionMenu = (patch: Partial<MentionMenuSettings>) => {
    if (!preferencesReady) return;
    void savePreferences({ mentionMenu: { ...mentionMenu, ...patch } });
  };
  const categoryOptions = MENTION_CATEGORY_OPTIONS.map((option) => ({
    value: option.value,
    label: m(option.label),
  }));
  const modelOptions = MENTION_MODEL_OPTIONS.map((option) => ({
    value: option.value,
    label: m(option.label),
  }));

  const content = (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      showsVerticalScrollIndicator={false}
      className="flex-1"
      contentContainerClassName="gap-3 px-5 pt-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
    >
      <SettingsSection title={gt("While the agent is running")}>
        {FOLLOW_UP_OPTIONS.map((option, index) => (
          <SettingsChoiceRow
            key={option.behavior}
            label={m(option.label)}
            description={m(option.description)}
            selected={selectedBehavior === option.behavior}
            separated={index > 0}
            disabled={!preferencesReady}
            onPress={() => {
              void savePreferences({ followUpBehavior: option.behavior });
            }}
          />
        ))}
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">
        <T>
          Long-press the send button to use the other option for a single message. With a hardware
          keyboard, hold <Var>{Platform.OS === "android" ? "Ctrl" : "Command"}</Var> while sending.
        </T>
      </Text>

      <SettingsSection title={gt("@ mention menu")}>
        <View className="gap-2 px-4 py-3">
          <View className="gap-0.5">
            <Text className="text-base font-t3-medium text-foreground">{gt("Threads")}</Text>
            <Text className="text-xs text-foreground-muted">
              {gt("Always lists recent active threads when you type @.")}
            </Text>
          </View>
          <SegmentedControl
            size="compact"
            options={categoryOptions}
            selected={mentionMenu.threads}
            onSelect={(value) => updateMentionMenu({ threads: value })}
          />
        </View>
        <View className="gap-2 border-t border-border px-4 py-3">
          <View className="gap-0.5">
            <Text className="text-base font-t3-medium text-foreground">{gt("Machines")}</Text>
            <Text className="text-xs text-foreground-muted">
              {gt("Show paired and linked machines when mentioning with @.")}
            </Text>
          </View>
          <SegmentedControl
            size="compact"
            options={categoryOptions}
            selected={mentionMenu.machines}
            onSelect={(value) => updateMentionMenu({ machines: value })}
          />
        </View>
        <View className="gap-2 border-t border-border px-4 py-3">
          <View className="gap-0.5">
            <Text className="text-base font-t3-medium text-foreground">{gt("Models")}</Text>
            <Text className="text-xs text-foreground-muted">
              {gt(
                "Typing a query always searches all available models with favorites first, unless set to Off.",
              )}
            </Text>
          </View>
          <SegmentedControl
            size="compact"
            options={modelOptions}
            selected={mentionMenu.models}
            onSelect={(value) => updateMentionMenu({ models: value })}
          />
        </View>
        <View className="gap-2 border-t border-border px-4 py-3">
          <View className="gap-0.5">
            <Text className="text-base font-t3-medium text-foreground">
              {gt("Workspace files")}
            </Text>
            <Text className="text-xs text-foreground-muted">
              {gt("Off hides files completely and skips workspace file scans.")}
            </Text>
          </View>
          <SegmentedControl
            size="compact"
            options={categoryOptions}
            selected={mentionMenu.files}
            onSelect={(value) => updateMentionMenu({ files: value })}
          />
        </View>
      </SettingsSection>
    </ScrollView>
  );

  return <SettingsScreen title={gt("Chat")}>{content}</SettingsScreen>;
}
