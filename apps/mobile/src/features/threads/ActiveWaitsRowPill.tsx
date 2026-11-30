import { formatActiveWaitBadge } from "@t3tools/client-runtime/t4/active-waits";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useMessages } from "gt-react-native";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { parseActiveWaitsBadgeKey, useThreadActiveWaitsBadgeKey } from "../../state/activeWaits";
import { selectedThreadRowColors } from "./thread-list-v2-row-appearance";

/** Subscribes to its own primitive badge key so the list row never re-renders for other threads. */
export function ActiveWaitsRowPill(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly selected: boolean;
}) {
  const m = useMessages();
  const badgeKey = useThreadActiveWaitsBadgeKey(props.environmentId, props.threadId);
  if (badgeKey === null) return null;
  const summary = parseActiveWaitsBadgeKey(badgeKey);
  return (
    <View className="shrink-0 flex-row items-center gap-1">
      <SymbolView
        name={summary.needsAttention ? "exclamationmark.triangle" : "clock"}
        size={12}
        tintColorClassName={
          props.selected
            ? selectedThreadRowColors.iconTintClassName
            : summary.needsAttention
              ? "accent-adaptive-amber-700-300"
              : "accent-adaptive-sky-600-400"
        }
        type="monochrome"
        weight="semibold"
      />
      <Text
        className={cn(
          "text-xs font-t3-bold",
          props.selected
            ? selectedThreadRowColors.foregroundClassName
            : summary.needsAttention
              ? "text-adaptive-amber-700-300"
              : "text-adaptive-sky-600-400",
        )}
        numberOfLines={1}
      >
        {formatActiveWaitBadge(summary, m)}
      </Text>
    </View>
  );
}
