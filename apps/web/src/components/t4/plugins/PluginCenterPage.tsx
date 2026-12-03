import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  T4InstalledPluginSummary,
  T4PluginConfigProperty,
  T4PluginConfigValue,
  T4PluginInspectLocalResult,
  T4PluginPermissions,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  ActivityIcon,
  AlertTriangleIcon,
  ChevronDownIcon,
  DatabaseIcon,
  FolderPlusIcon,
  PuzzleIcon,
  RefreshCwIcon,
  ScrollTextIcon,
  Settings2Icon,
  ShieldAlertIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";

import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "~/components/WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "~/components/ui/menu";
import { SidebarInset } from "~/components/ui/sidebar";
import { Switch } from "~/components/ui/switch";
import { Textarea } from "~/components/ui/textarea";
import { toastManager } from "~/components/ui/toast";
import { isElectron } from "~/env";
import { useEnvironments } from "~/state/environments";
import {
  runT4PluginCommand,
  useCanMaintainPlugins,
  usePluginRegistrySnapshot,
} from "~/state/plugins";
import { localEnvironmentIdAtom } from "~/state/primaryEnvironment";

function statusBadgeMeta(
  status: T4InstalledPluginSummary["status"],
  gt: ReturnType<typeof useGT>,
): { readonly label: string; readonly variant: "success" | "secondary" | "warning" | "error" } {
  switch (status) {
    case "enabled":
      return { label: gt`Active`, variant: "success" };
    case "disabled":
      return { label: gt`Disabled`, variant: "secondary" };
    case "degraded":
      return { label: gt`Degraded`, variant: "warning" };
    case "error":
      return { label: gt`Paused`, variant: "error" };
  }
}

function PermissionChips({ permissions }: { readonly permissions: T4PluginPermissions }) {
  const gt = useGT();
  const items: Array<{ readonly key: string; readonly label: string }> = [];
  for (const bin of permissions.exec ?? []) {
    items.push({ key: `exec:${bin}`, label: `${gt`Exec`}: ${bin}` });
  }
  for (const net of permissions.network ?? []) {
    items.push({ key: `net:${net}`, label: `${gt`Network`}: ${net}` });
  }
  for (const storage of permissions.storage ?? []) {
    items.push({ key: `storage:${storage}`, label: `${gt`Storage`}: ${storage}` });
  }
  if (items.length === 0) {
    return (
      <Badge size="sm" variant="outline">
        {gt`No elevated permissions`}
      </Badge>
    );
  }
  return (
    <div className="flex flex-wrap gap-1.5">
      {items.map((item) => (
        <Badge key={item.key} size="sm" variant="outline">
          {item.label}
        </Badge>
      ))}
    </div>
  );
}

type DetailTab = "config" | "health" | "logs" | "storage";

function PluginCard({
  environmentId,
  plugin,
  canMaintain,
  pluginsDisabledByEnv,
}: {
  readonly environmentId: EnvironmentId;
  readonly plugin: T4InstalledPluginSummary;
  readonly canMaintain: boolean;
  readonly pluginsDisabledByEnv: boolean;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const [detailTab, setDetailTab] = useState<DetailTab>("config");
  const [busy, setBusy] = useState(false);
  const [draftConfig, setDraftConfig] = useState<Record<string, T4PluginConfigValue>>(() => ({
    ...plugin.config,
  }));
  const [draftArrayTexts, setDraftArrayTexts] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {};
    for (const [key, val] of Object.entries(plugin.config)) {
      if (Array.isArray(val)) initial[key] = val.join("\n");
    }
    return initial;
  });
  const [draftSecrets, setDraftSecrets] = useState<Record<string, string>>({});
  const [clearedSecrets, setClearedSecrets] = useState<Record<string, boolean>>({});
  const [logLines, setLogLines] = useState<ReadonlyArray<string> | null>(null);
  const [uninstallOpen, setUninstallOpen] = useState(false);

  const badge = statusBadgeMeta(plugin.status, gt);
  const iconPreview = Object.values(plugin.icons)[0] ?? null;
  const schemaEntries = Object.entries(plugin.configSchema?.properties ?? {});

  const handleToggle = async (checked: boolean) => {
    setBusy(true);
    try {
      const outcome = await runT4PluginCommand(environmentId, {
        kind: "setEnabled",
        pluginId: plugin.id,
        enabled: checked,
      });
      if (!outcome.ok) {
        toastManager.add({
          type: "error",
          title: gt`Failed to update plugin`,
          description: outcome.message,
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleSaveConfig = async () => {
    setBusy(true);
    try {
      const secretUpdates: Record<string, string | null> = {};
      for (const [key, val] of Object.entries(draftSecrets)) {
        if (val.trim().length > 0) secretUpdates[key] = val.trim();
      }
      for (const [key, cleared] of Object.entries(clearedSecrets)) {
        if (cleared) secretUpdates[key] = null;
      }
      const mergedValues: Record<string, T4PluginConfigValue> = { ...draftConfig };
      for (const [key, rawText] of Object.entries(draftArrayTexts)) {
        if (plugin.configSchema?.properties[key]?.type === "array") {
          mergedValues[key] = rawText
            .split(/\r?\n/u)
            .map((line) => line.trim())
            .filter((line) => line.length > 0);
        }
      }
      const outcome = await runT4PluginCommand(environmentId, {
        kind: "updateConfig",
        pluginId: plugin.id,
        values: mergedValues,
        ...(Object.keys(secretUpdates).length > 0 ? { secretUpdates } : {}),
      });
      if (outcome.ok) {
        setDraftSecrets({});
        setClearedSecrets({});
        toastManager.add({ type: "success", title: gt`Plugin configuration saved` });
      } else {
        toastManager.add({
          type: "error",
          title: gt`Failed to save configuration`,
          description: outcome.message,
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleHealthCheck = async (verify: boolean) => {
    setBusy(true);
    try {
      const outcome = await runT4PluginCommand(environmentId, {
        kind: "checkHealth",
        pluginId: plugin.id,
        verify,
      });
      if (!outcome.ok) {
        toastManager.add({
          type: "error",
          title: gt`Health check failed`,
          description: outcome.message,
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleLoadLogs = async () => {
    setBusy(true);
    try {
      const outcome = await runT4PluginCommand(environmentId, {
        kind: "readLogs",
        pluginId: plugin.id,
        tailLines: 150,
      });
      if (outcome.ok && outcome.result.kind === "logs") {
        setLogLines(outcome.result.logs.lines);
      } else if (!outcome.ok) {
        toastManager.add({
          type: "error",
          title: gt`Failed to read logs`,
          description: outcome.message,
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleClearCache = async () => {
    setBusy(true);
    try {
      const outcome = await runT4PluginCommand(environmentId, {
        kind: "clearCache",
        pluginId: plugin.id,
      });
      if (outcome.ok) {
        toastManager.add({ type: "success", title: gt`Plugin cache cleared` });
      } else {
        toastManager.add({
          type: "error",
          title: gt`Failed to clear cache`,
          description: outcome.message,
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleResetBreaker = async () => {
    setBusy(true);
    try {
      const outcome = await runT4PluginCommand(environmentId, {
        kind: "resetCircuitBreaker",
        pluginId: plugin.id,
      });
      if (!outcome.ok) {
        toastManager.add({
          type: "error",
          title: gt`Failed to reset plugin`,
          description: outcome.message,
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleUninstall = async () => {
    setBusy(true);
    try {
      const outcome = await runT4PluginCommand(environmentId, {
        kind: "uninstall",
        pluginId: plugin.id,
      });
      if (outcome.ok) {
        setUninstallOpen(false);
        toastManager.add({ type: "success", title: gt`Plugin uninstalled` });
      } else {
        toastManager.add({
          type: "error",
          title: gt`Failed to uninstall plugin`,
          description: outcome.message,
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const renderConfigField = (key: string, prop: T4PluginConfigProperty) => {
    const label = prop.title ?? key;
    if (prop["x-t4-secret"]) {
      const isConfigured = plugin.configuredSecretKeys.includes(key) && !clearedSecrets[key];
      return (
        <div key={key} className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <label className="text-xs font-medium text-foreground">{label}</label>
            {isConfigured ? (
              <Button
                size="xs"
                variant="ghost"
                disabled={!canMaintain || busy}
                onClick={() => {
                  setClearedSecrets((prev) => ({ ...prev, [key]: true }));
                  setDraftSecrets((prev) => ({ ...prev, [key]: "" }));
                }}
              >
                {gt`Clear saved secret`}
              </Button>
            ) : null}
          </div>
          {prop.description ? (
            <p className="text-xs text-muted-foreground">{prop.description}</p>
          ) : null}
          <Input
            type="password"
            size="sm"
            disabled={!canMaintain || busy}
            placeholder={isConfigured ? gt`Saved (enter new value to replace)` : gt`Enter secret`}
            value={draftSecrets[key] ?? ""}
            onChange={(event) => {
              setClearedSecrets((prev) => ({ ...prev, [key]: false }));
              setDraftSecrets((prev) => ({ ...prev, [key]: event.target.value }));
            }}
          />
        </div>
      );
    }

    if (prop.type === "boolean") {
      const value = Boolean(draftConfig[key] ?? prop.default ?? false);
      return (
        <div
          key={key}
          className="flex items-center justify-between gap-3 rounded-lg border border-border/60 px-3 py-2"
        >
          <div className="min-w-0">
            <div className="text-xs font-medium text-foreground">{label}</div>
            {prop.description ? (
              <div className="text-xs text-muted-foreground">{prop.description}</div>
            ) : null}
          </div>
          <Switch
            size="sm"
            checked={value}
            disabled={!canMaintain || busy}
            onCheckedChange={(checked) => setDraftConfig((prev) => ({ ...prev, [key]: checked }))}
          />
        </div>
      );
    }

    if (prop.type === "array") {
      const rawArray = draftConfig[key];
      const textValue =
        draftArrayTexts[key] ?? (Array.isArray(rawArray) ? rawArray.join("\n") : "");
      return (
        <div key={key} className="flex flex-col gap-1.5">
          <label className="text-xs font-medium text-foreground">{label}</label>
          {prop.description ? (
            <p className="text-xs text-muted-foreground">{prop.description}</p>
          ) : null}
          <Textarea
            rows={3}
            disabled={!canMaintain || busy}
            placeholder={gt`One host per line`}
            value={textValue}
            onChange={(event) => {
              setDraftArrayTexts((prev) => ({ ...prev, [key]: event.target.value }));
            }}
          />
        </div>
      );
    }

    if (prop.type === "integer") {
      const rawNum = draftConfig[key];
      return (
        <div key={key} className="flex flex-col gap-1.5">
          <label className="text-xs font-medium text-foreground">{label}</label>
          {prop.description ? (
            <p className="text-xs text-muted-foreground">{prop.description}</p>
          ) : null}
          <Input
            type="number"
            size="sm"
            disabled={!canMaintain || busy}
            value={typeof rawNum === "number" ? String(rawNum) : ""}
            onChange={(event) => {
              const parsed = Number.parseInt(event.target.value, 10);
              if (Number.isInteger(parsed)) {
                setDraftConfig((prev) => ({ ...prev, [key]: parsed }));
              }
            }}
          />
        </div>
      );
    }

    const strValue = typeof draftConfig[key] === "string" ? draftConfig[key] : "";
    return (
      <div key={key} className="flex flex-col gap-1.5">
        <label className="text-xs font-medium text-foreground">{label}</label>
        {prop.description ? (
          <p className="text-xs text-muted-foreground">{prop.description}</p>
        ) : null}
        <Input
          size="sm"
          disabled={!canMaintain || busy}
          value={strValue}
          onChange={(event) => setDraftConfig((prev) => ({ ...prev, [key]: event.target.value }))}
        />
      </div>
    );
  };

  return (
    <div className="rounded-xl border border-border/80 bg-card p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          {iconPreview ? (
            <img
              src={iconPreview}
              alt=""
              aria-hidden
              className="mt-0.5 size-8 shrink-0 rounded-lg border border-border/50"
            />
          ) : (
            <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/50 bg-muted/50 text-muted-foreground">
              <PuzzleIcon className="size-4" />
            </div>
          )}
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-semibold text-foreground">{plugin.name}</h3>
              <span className="font-mono text-xs text-muted-foreground">v{plugin.version}</span>
              <Badge size="sm" variant={badge.variant}>
                {badge.label}
              </Badge>
              <Badge size="sm" variant="outline">
                {plugin.source === "builtin" ? gt`Built-in` : gt`Local`}
              </Badge>
            </div>
            <p className="mt-1 text-xs text-muted-foreground">{plugin.description}</p>
            <div className="mt-2">
              <PermissionChips permissions={plugin.permissions} />
            </div>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Switch
            checked={plugin.enabled}
            disabled={!canMaintain || busy}
            onCheckedChange={(checked) => {
              void handleToggle(checked);
            }}
          />
        </div>
      </div>

      {plugin.lastError ? (
        <div className="mt-3 flex items-center justify-between gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning-foreground">
          <div className="flex min-w-0 items-center gap-2">
            <AlertTriangleIcon className="size-3.5 shrink-0" />
            <span className="truncate">{plugin.lastError}</span>
          </div>
          {plugin.circuitBrokenUntil && canMaintain ? (
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => void handleResetBreaker()}
            >
              {gt`Retry now`}
            </Button>
          ) : null}
        </div>
      ) : null}

      <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-3">
        <Button
          size="xs"
          variant={expanded && detailTab === "config" ? "secondary" : "ghost"}
          onClick={() => {
            if (expanded && detailTab === "config") {
              setExpanded(false);
            } else {
              setDraftConfig({ ...plugin.config });
              const nextArrayTexts: Record<string, string> = {};
              for (const [key, val] of Object.entries(plugin.config)) {
                if (Array.isArray(val)) nextArrayTexts[key] = val.join("\n");
              }
              setDraftArrayTexts(nextArrayTexts);
              setDetailTab("config");
              setExpanded(true);
            }
          }}
        >
          <Settings2Icon className="size-3.5" />
          {gt`Configure`}
        </Button>
        <Button
          size="xs"
          variant={expanded && detailTab === "health" ? "secondary" : "ghost"}
          onClick={() => {
            if (expanded && detailTab === "health") {
              setExpanded(false);
            } else {
              setDetailTab("health");
              setExpanded(true);
            }
          }}
        >
          <ActivityIcon className="size-3.5" />
          {gt`Health`}
        </Button>
        <Button
          size="xs"
          variant={expanded && detailTab === "logs" ? "secondary" : "ghost"}
          onClick={() => {
            if (expanded && detailTab === "logs") {
              setExpanded(false);
            } else {
              setDetailTab("logs");
              setExpanded(true);
              if (canMaintain) void handleLoadLogs();
            }
          }}
        >
          <ScrollTextIcon className="size-3.5" />
          {gt`Logs`}
        </Button>
        <Button
          size="xs"
          variant={expanded && detailTab === "storage" ? "secondary" : "ghost"}
          onClick={() => {
            if (expanded && detailTab === "storage") {
              setExpanded(false);
            } else {
              setDetailTab("storage");
              setExpanded(true);
            }
          }}
        >
          <DatabaseIcon className="size-3.5" />
          {gt`Cache`} ({plugin.cacheEntries})
        </Button>
        <div className="flex-1" />
        {canMaintain ? (
          <Button size="xs" variant="ghost" disabled={busy} onClick={() => setUninstallOpen(true)}>
            <Trash2Icon className="size-3.5" />
            {gt`Uninstall`}
          </Button>
        ) : null}
      </div>

      {expanded ? (
        <div className="mt-3 rounded-lg border border-border/60 bg-background/60 p-3">
          {detailTab === "config" ? (
            schemaEntries.length === 0 ? (
              <p className="text-xs text-muted-foreground">{gt`This plugin has no configurable options.`}</p>
            ) : (
              <div className="flex flex-col gap-3">
                {schemaEntries.map(([key, prop]) => renderConfigField(key, prop))}
                {canMaintain ? (
                  <div className="flex justify-end pt-1">
                    <Button size="sm" disabled={busy} onClick={() => void handleSaveConfig()}>
                      {gt`Save configuration`}
                    </Button>
                  </div>
                ) : null}
              </div>
            )
          ) : null}

          {detailTab === "health" ? (
            <div className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!canMaintain || !plugin.enabled || pluginsDisabledByEnv || busy}
                  onClick={() => void handleHealthCheck(false)}
                >
                  <RefreshCwIcon className="size-3" />
                  {gt`Check status`}
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!canMaintain || !plugin.enabled || pluginsDisabledByEnv || busy}
                  onClick={() => void handleHealthCheck(true)}
                >
                  {gt`Verify remote auth`}
                </Button>
              </div>
              {plugin.lastHealth ? (
                <div className="rounded-md border border-border/60 bg-card p-2.5 text-xs">
                  <div className="flex items-center gap-2 font-medium text-foreground">
                    <Badge
                      size="sm"
                      variant={
                        plugin.lastHealth.status === "ok"
                          ? "success"
                          : plugin.lastHealth.status === "degraded"
                            ? "warning"
                            : "error"
                      }
                    >
                      {plugin.lastHealth.status}
                    </Badge>
                    <span>{plugin.lastHealth.summary}</span>
                  </div>
                  {plugin.lastHealth.details && plugin.lastHealth.details.length > 0 ? (
                    <ul className="mt-2 space-y-0.5 font-mono text-2xs text-muted-foreground">
                      {plugin.lastHealth.details.map((line) => (
                        <li key={line}>{line}</li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">
                  {gt`Run a health check to verify CLI availability and authentication.`}
                </p>
              )}
            </div>
          ) : null}

          {detailTab === "logs" ? (
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-foreground">{gt`Recent plugin logs`}</span>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!canMaintain || busy}
                  onClick={() => void handleLoadLogs()}
                >
                  <RefreshCwIcon className="size-3" />
                  {gt`Refresh`}
                </Button>
              </div>
              {logLines === null || logLines.length === 0 ? (
                <p className="text-xs text-muted-foreground">{gt`No log entries yet.`}</p>
              ) : (
                <pre className="max-h-56 overflow-auto rounded-md bg-muted/50 p-2.5 font-mono text-2xs text-muted-foreground whitespace-pre-wrap break-all">
                  {logLines.join("\n")}
                </pre>
              )}
            </div>
          ) : null}

          {detailTab === "storage" ? (
            <div className="flex flex-col gap-2.5 text-xs">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="font-medium text-foreground">
                    {gt`Cached entries`}: {plugin.cacheEntries}
                  </div>
                  <div className="text-muted-foreground">
                    {gt`Stored in an isolated per-plugin SQLite database under userdata/plugins.`}
                  </div>
                </div>
                {canMaintain ? (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void handleClearCache()}
                  >
                    {gt`Clear cache`}
                  </Button>
                ) : null}
              </div>
              <div className="font-mono text-2xs text-muted-foreground">
                {gt`Package hash`}: {plugin.packageHash.slice(0, 16)}
              </div>
              {plugin.sourcePath ? (
                <div className="font-mono text-2xs text-muted-foreground break-all">
                  {gt`Source`}: {plugin.sourcePath}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      <Dialog open={uninstallOpen} onOpenChange={setUninstallOpen}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{gt`Uninstall plugin?`}</DialogTitle>
            <DialogDescription>
              {gt`Uninstalling removes the plugin package, saved configuration, isolated cache database, logs, and plugin secrets from this environment. External side effects created by the plugin are not reversed.`}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setUninstallOpen(false)}>
              {gt`Cancel`}
            </Button>
            <Button variant="destructive" disabled={busy} onClick={() => void handleUninstall()}>
              {gt`Uninstall`}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </div>
  );
}

export function PluginCenterPage({
  mode = "standalone",
}: {
  readonly mode?: "standalone" | "settings";
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const [selectedEnvId, setSelectedEnvId] = useState<EnvironmentId | null>(null);
  const [activeTab, setActiveTab] = useState<"installed" | "catalog">("installed");
  const [installOpen, setInstallOpen] = useState(false);
  const [localPathInput, setLocalPathInput] = useState("");
  const [inspection, setInspection] = useState<T4PluginInspectLocalResult | null>(null);
  const [installBusy, setInstallBusy] = useState(false);

  const capableEnvironments = environments.filter(
    (env) => env.serverConfig?.environment.capabilities.plugins === true,
  );
  const activeEnvironmentId =
    selectedEnvId && capableEnvironments.some((env) => env.environmentId === selectedEnvId)
      ? selectedEnvId
      : localEnvironmentId &&
          capableEnvironments.some((env) => env.environmentId === localEnvironmentId)
        ? localEnvironmentId
        : (capableEnvironments[0]?.environmentId ?? null);
  const activeEnvironment = capableEnvironments.find(
    (env) => env.environmentId === activeEnvironmentId,
  );

  const snapshot = usePluginRegistrySnapshot(activeEnvironmentId);
  const canMaintain = useCanMaintainPlugins(activeEnvironmentId);

  const handleInspectLocal = async () => {
    if (!activeEnvironmentId || !localPathInput.trim()) return;
    setInstallBusy(true);
    try {
      const outcome = await runT4PluginCommand(activeEnvironmentId, {
        kind: "inspectLocal",
        sourcePath: localPathInput.trim(),
      });
      if (outcome.ok && outcome.result.kind === "inspectLocal") {
        setInspection(outcome.result.inspection);
      } else if (!outcome.ok) {
        setInspection(null);
        toastManager.add({
          type: "error",
          title: gt`Invalid plugin directory`,
          description: outcome.message,
        });
      }
    } finally {
      setInstallBusy(false);
    }
  };

  const handleApproveInstallLocal = async () => {
    if (!activeEnvironmentId || !inspection) return;
    setInstallBusy(true);
    try {
      const outcome = await runT4PluginCommand(activeEnvironmentId, {
        kind: "installLocal",
        sourcePath: inspection.sourcePath,
        expectedPackageHash: inspection.packageHash,
        approvePermissions: true,
      });
      if (outcome.ok) {
        setInstallOpen(false);
        setLocalPathInput("");
        setInspection(null);
        toastManager.add({ type: "success", title: gt`Plugin installed` });
      } else {
        toastManager.add({
          type: "error",
          title: gt`Installation failed`,
          description: outcome.message,
        });
      }
    } finally {
      setInstallBusy(false);
    }
  };

  const handleInstallBuiltin = async (pluginId: T4InstalledPluginSummary["id"]) => {
    if (!activeEnvironmentId) return;
    setInstallBusy(true);
    try {
      const outcome = await runT4PluginCommand(activeEnvironmentId, {
        kind: "installBuiltin",
        pluginId,
        approvePermissions: true,
      });
      if (outcome.ok) {
        toastManager.add({ type: "success", title: gt`Built-in plugin installed` });
        setActiveTab("installed");
      } else {
        toastManager.add({
          type: "error",
          title: gt`Installation failed`,
          description: outcome.message,
        });
      }
    } finally {
      setInstallBusy(false);
    }
  };

  const content = (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-5 px-5 py-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold text-foreground">{gt`Plugin Center`}</h1>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {gt`Manage isolated T4 Code plugins, link resolvers, permissions, and per-plugin caches.`}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {capableEnvironments.length > 1 && activeEnvironment ? (
            <Menu>
              <MenuTrigger
                render={
                  <Button size="sm" variant="outline">
                    {activeEnvironment.label}
                    <ChevronDownIcon className="size-3.5" />
                  </Button>
                }
              />
              <MenuPopup align="end">
                <MenuRadioGroup
                  value={activeEnvironment.environmentId}
                  onValueChange={(value) => setSelectedEnvId(value as EnvironmentId)}
                >
                  {capableEnvironments.map((env) => (
                    <MenuRadioItem key={env.environmentId} value={env.environmentId}>
                      {env.label}
                    </MenuRadioItem>
                  ))}
                </MenuRadioGroup>
              </MenuPopup>
            </Menu>
          ) : null}
          {activeEnvironmentId && canMaintain ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setInspection(null);
                setInstallOpen(true);
              }}
            >
              <FolderPlusIcon className="size-3.5" />
              {gt`Install local…`}
            </Button>
          ) : null}
        </div>
      </div>

      {!activeEnvironmentId ? (
        <div className="rounded-xl border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
          {gt`No connected environment supports T4 Code plugins yet.`}
        </div>
      ) : (
        <>
          {snapshot?.pluginsDisabledByEnv ? (
            <div className="flex items-center gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3.5 py-2.5 text-xs text-warning-foreground">
              <ShieldAlertIcon className="size-4 shrink-0" />
              <span>
                {gt`Plugins are globally paused because T4_PLUGINS_DISABLED=1 is set on this server.`}
              </span>
            </div>
          ) : null}

          <div className="flex items-center gap-2 border-b border-border/70 pb-2">
            <Button
              size="sm"
              variant={
                activeTab === "installed" || (snapshot?.catalog.length ?? 0) === 0
                  ? "secondary"
                  : "ghost"
              }
              onClick={() => setActiveTab("installed")}
            >
              {gt`Installed`} ({snapshot?.plugins.length ?? 0})
            </Button>
            {(snapshot?.catalog.length ?? 0) > 0 ? (
              <Button
                size="sm"
                variant={activeTab === "catalog" ? "secondary" : "ghost"}
                onClick={() => setActiveTab("catalog")}
              >
                {gt`Built-in catalog`} ({snapshot?.catalog.length ?? 0})
              </Button>
            ) : null}
          </div>

          {activeTab === "installed" || (snapshot?.catalog.length ?? 0) === 0 ? (
            snapshot && snapshot.plugins.length > 0 ? (
              <div className="flex flex-col gap-3">
                {snapshot.plugins.map((plugin) => (
                  <PluginCard
                    key={plugin.id}
                    environmentId={activeEnvironmentId}
                    plugin={plugin}
                    canMaintain={canMaintain}
                    pluginsDisabledByEnv={snapshot.pluginsDisabledByEnv}
                  />
                ))}
              </div>
            ) : (
              <div className="rounded-xl border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
                {gt`No plugins installed on this environment.`}
              </div>
            )
          ) : (
            <div className="flex flex-col gap-3">
              {(snapshot?.catalog ?? []).map((item) => (
                <div
                  key={item.id}
                  className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-border/80 bg-card p-4"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-sm font-semibold text-foreground">{item.name}</h3>
                      <span className="font-mono text-xs text-muted-foreground">
                        v{item.version}
                      </span>
                      {item.installed ? (
                        <Badge size="sm" variant={item.enabled ? "success" : "secondary"}>
                          {item.enabled ? gt`Installed & Active` : gt`Installed`}
                        </Badge>
                      ) : null}
                    </div>
                    <p className="mt-1 text-xs text-muted-foreground">{item.description}</p>
                    <div className="mt-2">
                      <PermissionChips permissions={item.permissions} />
                    </div>
                  </div>
                  {canMaintain && !item.installed ? (
                    <Button
                      size="sm"
                      disabled={installBusy}
                      onClick={() => void handleInstallBuiltin(item.id)}
                    >
                      {gt`Install`}
                    </Button>
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </>
      )}

      <Dialog open={installOpen} onOpenChange={setInstallOpen}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{gt`Install local plugin`}</DialogTitle>
            <DialogDescription>
              {gt`Enter the path to a folder containing a valid t4-plugin.json manifest.`}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-3">
              <div className="flex gap-2">
                <Input
                  size="sm"
                  placeholder="/path/to/my-plugin"
                  value={localPathInput}
                  onChange={(event) => {
                    setLocalPathInput(event.target.value);
                    setInspection(null);
                  }}
                />
                <Button
                  size="sm"
                  variant="outline"
                  disabled={installBusy || !localPathInput.trim()}
                  onClick={() => void handleInspectLocal()}
                >
                  {gt`Inspect`}
                </Button>
              </div>

              {inspection ? (
                <div className="flex flex-col gap-2.5 rounded-lg border border-border bg-muted/30 p-3 text-xs">
                  <div className="flex items-center gap-2">
                    <span className="font-semibold text-foreground">
                      {inspection.manifest.name}
                    </span>
                    <span className="font-mono text-muted-foreground">
                      v{inspection.manifest.version}
                    </span>
                    <Badge size="sm" variant="outline">
                      {inspection.manifest.execution}
                    </Badge>
                  </div>
                  <p className="text-muted-foreground">{inspection.manifest.description}</p>
                  <PermissionChips permissions={inspection.manifest.permissions} />
                  <div className="rounded-md border border-warning/30 bg-warning/10 p-2 text-2xs text-warning-foreground">
                    {gt`Trust notice: Executable plugins run as local subprocesses with your OS user permissions. Subprocess isolation protects stability, not host security. Only install plugins you trust.`}
                  </div>
                </div>
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button variant="outline" onClick={() => setInstallOpen(false)}>
              {gt`Cancel`}
            </Button>
            <Button
              disabled={installBusy || inspection === null}
              onClick={() => void handleApproveInstallLocal()}
            >
              {gt`Approve & Install`}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </div>
  );

  if (mode === "settings") {
    return content;
  }

  return (
    <SidebarInset className="flex h-dvh min-w-0 flex-1 flex-col overflow-hidden">
      <WorkspacePageHeader electron={isElectron} className="relative bg-background">
        <WorkspaceBreadcrumb ariaLabel={gt`Plugin Center breadcrumb`}>
          <WorkspaceBreadcrumbItem current>{gt`Plugin Center`}</WorkspaceBreadcrumbItem>
        </WorkspaceBreadcrumb>
      </WorkspacePageHeader>
      <div className="min-h-0 flex-1 overflow-y-auto">{content}</div>
    </SidebarInset>
  );
}
