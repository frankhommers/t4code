import { useGT, useMessages } from "gt-react-native";

import { AppBar } from "../../components/ui/AppBar";
import type { AppBarAction, AppBarMenu, AppBarMenuItem } from "../../components/ui/AppBar.types";
import { useDeviceType } from "../../native/native-layout-metrics";
import {
  useAdaptiveWorkspaceLayout,
  useWorkspacePaneState,
} from "../layout/AdaptiveWorkspaceLayout";
import type { ThreadInspectorMode } from "./thread-inspector-navigation";
import { useWorkspaceBackNavigation } from "../layout/workspace/useAndroidWorkspaceNavigation";
import {
  threadTerminalMenu,
  useThreadGitMenuDefinition,
  type ThreadGitControlsProps,
} from "./ThreadGitControls";

function menuIconName(icon: AppBarMenu["icon"]): string {
  return typeof icon === "string" ? icon : icon.ios;
}

export function ThreadHeader(props: {
  readonly title: string;
  readonly subtitle: string;
  readonly gitControls: ThreadGitControlsProps;
  readonly onReturnToThread?: () => void;
  readonly draft?: boolean;
  readonly hasThreadCwd: boolean;
  readonly inspectorMode: ThreadInspectorMode | null;
  readonly onOpenFilesInspector: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const deviceType = useDeviceType();
  const goBack = useWorkspaceBackNavigation();
  const { toggleAuxiliaryPane, startNewTask } = useAdaptiveWorkspaceLayout();
  const { panes } = useWorkspacePaneState();
  const gitMenu = useThreadGitMenuDefinition(props.gitControls);
  const terminalMenu = threadTerminalMenu(props.gitControls, m);
  const filesVisible = props.inspectorMode === "files" && panes.auxiliaryPaneVisible;
  const compactToolsMenu = deviceType !== "pad";
  const filesAction: AppBarAction | null = props.hasThreadCwd
    ? {
        accessibilityLabel: filesVisible ? gt("Close files") : gt("Open files"),
        icon: "folder",
        selected: filesVisible,
        disabled: !props.gitControls.canOpenFiles,
        separateBackground: false,
        onPress: filesVisible ? toggleAuxiliaryPane : props.onOpenFilesInspector,
      }
    : null;

  let actions: AppBarAction[];
  let menus: AppBarMenu[];
  if (compactToolsMenu) {
    const unifiedItems: AppBarMenuItem[] = [
      ...(filesAction
        ? [
            {
              id: "workspace-files",
              title: filesAction.accessibilityLabel,
              icon: "folder",
              selected: filesAction.selected,
              disabled: filesAction.disabled,
              onPress: filesAction.onPress,
            },
          ]
        : []),
      ...(terminalMenu
        ? [
            {
              id: "workspace-terminal",
              title: terminalMenu.items.length > 1 ? terminalMenu.title : undefined,
              icon: menuIconName(terminalMenu.icon),
              inline: terminalMenu.items.length <= 3,
              items: terminalMenu.items,
            },
          ]
        : []),
      ...(gitMenu
        ? [
            {
              id: "workspace-git",
              title: gitMenu.status ?? gitMenu.title,
              icon: menuIconName(gitMenu.icon),
              inline: true,
              items: gitMenu.items,
            },
          ]
        : []),
    ];
    actions = [];
    menus =
      unifiedItems.length > 0
        ? [
            {
              title: gt("Workspace"),
              icon: "square.grid.2x2",
              separateBackground: true,
              items: unifiedItems,
            },
          ]
        : [];
  } else {
    actions = filesAction ? [filesAction] : [];
    menus = [gitMenu, terminalMenu].filter((menu): menu is AppBarMenu => menu !== null);
  }

  return (
    <AppBar
      title={props.title}
      subtitle={props.subtitle}
      onBackToList={goBack}
      onCompose={props.draft ? undefined : startNewTask}
      backInSplitView={
        props.onReturnToThread
          ? {
              accessibilityLabel: gt("Return to chat"),
              icon: "chevron.left",
              onPress: props.onReturnToThread,
            }
          : undefined
      }
      actions={actions}
      menus={menus}
      hideBottomBorder
    />
  );
}
