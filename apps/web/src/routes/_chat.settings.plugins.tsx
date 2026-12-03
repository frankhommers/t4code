import { createFileRoute } from "@tanstack/react-router";

import { PluginCenterPage } from "../components/t4/plugins/PluginCenterPage";

export const Route = createFileRoute("/_chat/settings/plugins")({
  component: () => <PluginCenterPage mode="settings" />,
});
