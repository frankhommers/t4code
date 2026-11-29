import { StyleSheet, View } from "react-native";

import { cn } from "../../lib/cn";

export type ListDividerInset = "none" | "text" | "icon" | "tile";

const INSET_CLASS: Record<ListDividerInset, string> = {
  none: "",
  text: "mx-4",
  icon: "ml-[52px] mr-4",
  tile: "ml-[60px] mr-4",
};

export function ListDivider(props: {
  readonly inset?: ListDividerInset;
  readonly className?: string;
}) {
  return (
    <View
      className={cn("bg-separator", INSET_CLASS[props.inset ?? "text"], props.className)}
      style={{ height: StyleSheet.hairlineWidth }}
    />
  );
}
