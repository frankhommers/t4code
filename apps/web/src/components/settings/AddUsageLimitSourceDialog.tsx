import type {
  DetectMagpieGatewayResult,
  EnvironmentId,
  SecretReference,
  UnifiedSettings,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { useId, useState } from "react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Switch } from "../ui/switch";
import { sourceIdFromUrl } from "./AddUsageLimitSourceDialog.logic";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";

const MAGPIE_AUTO_URL = "auto";

/** Send the management key once to server secret storage; settings retain only a redaction marker. */
export function AddUsageLimitSourceDialog({
  open,
  onOpenChange,
  environmentId,
  environmentLabel,
  sources,
  kind = "cliproxy",
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly kind?: "cliproxy" | "http" | "magpie";
  readonly sources: UnifiedSettings["usageLimitSources"];
}) {
  const gt = useGT();
  const formId = useId();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const detectMagpie = useAtomCommand(serverEnvironment.detectMagpieGateway, {
    reportFailure: false,
  });
  const [label, setLabel] = useState("");
  const [url, setUrl] = useState("");
  const [magpieAutoDetect, setMagpieAutoDetect] = useState(true);
  const [detecting, setDetecting] = useState(false);
  const [detection, setDetection] = useState<DetectMagpieGatewayResult | null>(null);
  const secretSources = useSecretSources(environmentId);
  const [keyDraft, setKeyDraft] = useState<string | SecretReference>("");
  const [keyValid, setKeyValid] = useState(true);
  const managementKey = typeof keyDraft === "string" ? keyDraft.trim() : keyDraft;
  const http = kind === "http";
  const magpie = kind === "magpie";
  const trimmedUrl = magpie && magpieAutoDetect ? MAGPIE_AUTO_URL : url.trim();
  const endpoint = URL.parse(trimmedUrl);
  const canSave =
    keyValid &&
    (magpie
      ? magpieAutoDetect ||
        (endpoint !== null &&
          /^https?:$/.test(endpoint.protocol) &&
          !endpoint.username &&
          !endpoint.password)
      : http
        ? endpoint !== null &&
          /^https?:$/.test(endpoint.protocol) &&
          !endpoint.username &&
          !endpoint.password
        : trimmedUrl.length > 0 && managementKey !== "");

  const reset = () => {
    setLabel("");
    setUrl("");
    setMagpieAutoDetect(true);
    setDetecting(false);
    setDetection(null);
    setKeyDraft("");
    setKeyValid(true);
  };

  const handleDetectLocal = async () => {
    setDetecting(true);
    const result = await detectMagpie({ environmentId, input: {} });
    setDetecting(false);
    if (result._tag === "Success") {
      setDetection(result.value);
      if (result.value.found && result.value.url && !magpieAutoDetect) {
        setUrl(result.value.url);
      }
    } else {
      setDetection({ found: false });
    }
  };

  const save = () => {
    if (!canSave) return;
    const id = sourceIdFromUrl(trimmedUrl, sources, kind);
    updateSettings({
      usageLimitSources: {
        [id]: {
          kind,
          ...(label.trim() ? { label: label.trim() } : {}),
          url: trimmedUrl,
          managementKey,
          enabled: true,
        },
      },
    });
    reset();
    onOpenChange(false);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) reset();
        onOpenChange(next);
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {magpie ? (
              <T>Connect Magpie</T>
            ) : http ? (
              <T>Add an HTTP quota source</T>
            ) : (
              <T>Add a CLIProxyAPI hub</T>
            )}
          </DialogTitle>
          <DialogDescription>
            {magpie ? (
              <T>
                Sync live subscription quotas, balances, and history from Magpie on{" "}
                <Var>{environmentLabel}</Var> across all connected devices.
              </T>
            ) : http ? (
              <T>
                Read quotas from an endpoint on <Var>{environmentLabel}</Var>.
              </T>
            ) : (
              <T>
                Show the quota of every account the hub pools, next to the providers on{" "}
                <Var>{environmentLabel}</Var>. The key stays on that server.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              save();
            }}
          >
            {magpie ? (
              <div className="flex flex-col gap-2 rounded-lg border border-border/60 bg-muted/30 p-3">
                <div className="flex items-center justify-between gap-3">
                  <div className="grid gap-0.5">
                    <Label htmlFor="magpie-auto-detect">
                      <T>Auto-detect local Magpie</T>
                    </Label>
                    <p className="text-xs text-muted-foreground">
                      <T>Follows ~/.config/magpie/gateway.json automatically.</T>
                    </p>
                  </div>
                  <Switch
                    id="magpie-auto-detect"
                    checked={magpieAutoDetect}
                    onCheckedChange={(checked) => setMagpieAutoDetect(checked)}
                  />
                </div>
                <div className="flex items-center justify-between gap-2 pt-1">
                  <span className="truncate text-xs text-muted-foreground">
                    {detection === null ? (
                      <T>Check whether Magpie is running on this host.</T>
                    ) : detection.found ? (
                      gt("Found Magpie {version} at {url}", {
                        version: detection.version ? `v${detection.version}` : "",
                        url: detection.url ?? "",
                      })
                    ) : (
                      <T>No local Magpie gateway responded.</T>
                    )}
                  </span>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={detecting}
                    onClick={() => void handleDetectLocal()}
                  >
                    {detecting ? <T>Checking…</T> : <T>Detect</T>}
                  </Button>
                </div>
              </div>
            ) : null}

            {!magpie || !magpieAutoDetect ? (
              <div className="grid gap-1.5">
                <Label htmlFor="usage-source-url">
                  {magpie ? <T>Gateway URL</T> : http ? <T>Endpoint URL</T> : <T>Hub URL</T>}
                </Label>
                <Input
                  id="usage-source-url"
                  placeholder={magpie ? "http://127.0.0.1:3425" : "https://hub.example.ts.net:8318"}
                  value={url}
                  onChange={(event) => setUrl(event.target.value)}
                  autoFocus={!magpie}
                />
              </div>
            ) : null}

            <div className="grid gap-1.5">
              <Label htmlFor="usage-source-key">
                {magpie ? (
                  <T>Gateway key (optional, for remote Magpie)</T>
                ) : http ? (
                  <T>Bearer token (optional)</T>
                ) : (
                  <T>Management key</T>
                )}
              </Label>
              <SecretSourceInput
                id="usage-source-key"
                aria-label={
                  magpie
                    ? gt("Gateway key (optional, for remote Magpie)")
                    : http
                      ? gt("Bearer token (optional)")
                      : gt("Management key")
                }
                value={keyDraft}
                sources={secretSources}
                environmentId={environmentId}
                onChange={(event) => setKeyDraft(event.target.value)}
                onSecretChange={(secret) => setKeyDraft(secret ?? "")}
                onValidityChange={setKeyValid}
              />
            </div>

            <div className="grid gap-1.5">
              <Label htmlFor="usage-source-label">
                <T>Label (optional)</T>
              </Label>
              <Input
                id="usage-source-label"
                placeholder={
                  magpie ? gt("Defaults to Magpie") : gt("Defaults to the hub's host name")
                }
                value={label}
                onChange={(event) => setLabel(event.target.value)}
              />
            </div>
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button
            variant="outline"
            onClick={() => {
              reset();
              onOpenChange(false);
            }}
          >
            <T>Cancel</T>
          </Button>
          <Button type="submit" form={formId} disabled={!canSave}>
            {magpie ? <T>Connect Magpie</T> : http ? <T>Add source</T> : <T>Add hub</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
