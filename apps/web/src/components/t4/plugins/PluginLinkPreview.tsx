import { isBareExternalLinkText, type EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { CopyIcon, ExternalLinkIcon, RefreshCwIcon } from "lucide-react";
import {
  cloneElement,
  useState,
  type ComponentPropsWithoutRef,
  type ReactElement,
  type ReactNode,
} from "react";

import { RelativeTime } from "~/components/RelativeTime";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { PreviewCard, PreviewCardPopup, PreviewCardTrigger } from "~/components/ui/preview-card";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { usePluginLinkPresentation } from "~/state/plugins";
import { MarkdownExternalLinkContent } from "~/components/chat/MarkdownExternalLink";

type AnchorElement = ReactElement<ComponentPropsWithoutRef<"a">>;

const BADGE_VARIANT_BY_TONE = {
  default: "secondary",
  info: "info",
  warning: "warning",
  danger: "error",
  success: "success",
} as const;

export function PluginExternalLink({
  link,
  href,
  host,
  plainText,
  linkChildren,
  explicitCopy,
  environmentId,
  isStreaming,
}: {
  link: AnchorElement;
  href: string;
  host: string;
  plainText: string | null;
  linkChildren: ReactNode;
  explicitCopy: string | undefined;
  environmentId: EnvironmentId | null;
  isStreaming: boolean;
}) {
  const gt = useGT();
  const [refreshing, setRefreshing] = useState(false);
  const { matched, resolved, iconDataUri, isLoading, refresh } = usePluginLinkPresentation(
    environmentId,
    href,
    { enabled: !isStreaming },
  );

  if (!matched) {
    const defaultLink = cloneElement(
      link,
      {},
      <MarkdownExternalLinkContent host={host} plainText={plainText}>
        {linkChildren}
      </MarkdownExternalLinkContent>,
    );
    return <SharedTooltipTrigger render={defaultLink} label={href} />;
  }

  const isBare = isBareExternalLinkText(plainText, href);
  const resolvedTitle =
    isBare && resolved?.status === "ok" && resolved.title ? resolved.title : null;
  const copyValue = explicitCopy ?? (isBare ? href : undefined);

  const enrichedLink = cloneElement(
    link,
    {
      "data-markdown-copy": copyValue,
    } as ComponentPropsWithoutRef<"a">,
    <MarkdownExternalLinkContent
      host={host}
      plainText={plainText}
      iconSrc={iconDataUri}
      overrideText={resolvedTitle}
    >
      {linkChildren}
    </MarkdownExternalLinkContent>,
  );

  const kindLabel = (resolved?.kind || matched.match.kind).toUpperCase();
  const statusNotice =
    resolved?.status === "forbidden"
      ? gt`No permission to view this document title.`
      : resolved?.status === "not_found"
        ? gt`Document not found or deleted.`
        : resolved?.status === "unsupported"
          ? gt`Document metadata is not supported for this link type.`
          : resolved?.status === "error"
            ? (resolved.errorMessage ?? gt`Unable to load document title.`)
            : null;

  const handleRefresh = () => {
    if (refreshing) return;
    setRefreshing(true);
    void refresh().finally(() => setRefreshing(false));
  };

  return (
    <PreviewCard>
      <PreviewCardTrigger delay={350} closeDelay={120} render={enrichedLink} />
      <PreviewCardPopup className="w-80">
        <div className="flex flex-col gap-2 p-3 text-xs">
          <div className="flex items-start gap-2">
            {iconDataUri ? (
              <img
                src={iconDataUri}
                alt=""
                aria-hidden
                draggable={false}
                className="mt-0.5 size-4 shrink-0 rounded-sm"
              />
            ) : null}
            <div className="min-w-0 flex-1">
              <div className="font-medium text-foreground leading-snug break-words">
                {resolved?.status === "ok" && resolved.title
                  ? resolved.title
                  : isLoading
                    ? gt`Loading document title…`
                    : matched.plugin.name}
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
                <Badge size="sm" variant="outline">
                  {kindLabel}
                </Badge>
                {resolved?.badges.map((badge) => (
                  <Badge
                    key={`${badge.label}:${badge.tone ?? "default"}`}
                    size="sm"
                    variant={BADGE_VARIANT_BY_TONE[badge.tone ?? "default"]}
                  >
                    {badge.label}
                  </Badge>
                ))}
                {resolved?.modifiedAt ? (
                  <span>
                    {gt`Updated`} <RelativeTime timestamp={resolved.modifiedAt} />
                  </span>
                ) : null}
              </div>
            </div>
          </div>

          {statusNotice ? (
            <div className="rounded-md bg-muted/60 px-2 py-1.5 text-2xs text-muted-foreground">
              {statusNotice}
            </div>
          ) : null}

          <div className="truncate font-mono text-2xs text-muted-foreground/85">{href}</div>

          <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-2">
            <span className="truncate text-2xs text-muted-foreground">{matched.plugin.name}</span>
            <div className="flex items-center gap-1">
              <Button
                size="xs"
                variant="ghost"
                onClick={() => {
                  void writeTextToClipboard(href, {
                    target: "link",
                    unavailableMessage: gt`Clipboard API is unavailable while copying link.`,
                    failureMessage: gt`Failed to copy link to the clipboard.`,
                  });
                }}
              >
                <CopyIcon className="size-3" />
                {gt`Copy`}
              </Button>
              {matched.match.resolve ? (
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={refreshing || isLoading}
                  onClick={handleRefresh}
                >
                  <RefreshCwIcon className="size-3" />
                  {refreshing ? gt`Refreshing…` : gt`Refresh`}
                </Button>
              ) : null}
              <a
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex h-6 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <ExternalLinkIcon className="size-3" />
                {gt`Open`}
              </a>
            </div>
          </div>
        </div>
      </PreviewCardPopup>
    </PreviewCard>
  );
}
