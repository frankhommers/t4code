import { createFileRoute } from "@tanstack/react-router";

import { PluginCenterPage } from "../components/t4/plugins/PluginCenterPage";

export const Route = createFileRoute("/_chat/plugins")({
  component: () => <PluginCenterPage mode="standalone" />,
});
