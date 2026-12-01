import { T, useGT } from "gt-react";
import { CheckIcon, CopyIcon, LayoutGridIcon, Maximize2Icon, Table2Icon } from "lucide-react";
import { useRef, useState, type ComponentProps, type CSSProperties, type RefObject } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import {
  serializeTableElementForChat,
  serializeTableElementToCsv,
  serializeTableElementToHtml,
  serializeTableElementToMarkdown,
} from "../../markdown-clipboard";
import { Button } from "../ui/button";
import { Dialog, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { ScrollArea } from "../ui/scroll-area";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { reportMarkdownActionFailure, type TableCopyFormat } from "./markdownActionFailure";
import { buildTableElementFromCards, MarkdownTableCards } from "./MarkdownTableCards";
import { analyzeMarkdownTable, type MarkdownTableAnalysis } from "./markdownTableLayout";

type TableTextFormat = Exclude<TableCopyFormat, "png" | "chat">;
type TableViewMode = "table" | "cards";

const TABLE_COPY_SERIALIZERS: Record<TableTextFormat, (table: Element) => string> = {
  markdown: serializeTableElementToMarkdown,
  csv: serializeTableElementToCsv,
  html: serializeTableElementToHtml,
};

const CARD_PNG_EXPORT_WIDTH_PX = 760;

// Loaded on first use; the clipboard write still starts inside the click.
const renderTablePng = (table: HTMLTableElement) =>
  import("./tablePng").then((module) => module.renderTablePng(table));

const renderMarkdownTableExportPng = (
  container: HTMLElement,
  target: HTMLElement,
  exportWidthPx: number | undefined,
) =>
  import("./tablePng").then((module) =>
    module.renderMarkdownTableExportPng(container, target, { exportWidthPx }),
  );

function resolveSerializableTable(container: HTMLDivElement | null): Element | null {
  if (!container) return null;
  const table = container.querySelector("table");
  if (table) return table;
  const cardRoot = container.querySelector("[data-table-card-root]");
  return cardRoot ? buildTableElementFromCards(cardRoot) : null;
}

function TableCopyMenu({
  containerRef,
  analysis,
  activeView,
  canCopyPng,
  copied,
  copyLabel,
  onCopyText,
  onCopyForChat,
  onCopyPng,
}: {
  containerRef: RefObject<HTMLDivElement | null>;
  analysis: MarkdownTableAnalysis;
  activeView: TableViewMode;
  canCopyPng: boolean;
  copied: boolean;
  copyLabel: string;
  onCopyText: (container: HTMLDivElement | null, format: TableTextFormat) => void;
  onCopyForChat: (container: HTMLDivElement | null) => void;
  onCopyPng: (
    container: HTMLDivElement | null,
    analysis: MarkdownTableAnalysis,
    activeView: TableViewMode,
  ) => void;
}) {
  return (
    <Menu>
      <Tooltip>
        <TooltipTrigger
          render={
            <MenuTrigger
              render={
                <Button type="button" variant="ghost-muted" size="icon-xs" aria-label={copyLabel} />
              }
            />
          }
        >
          {copied ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
        </TooltipTrigger>
        <TooltipPopup side="top">{copyLabel}</TooltipPopup>
      </Tooltip>
      <MenuPopup align="end">
        <MenuItem onClick={() => onCopyText(containerRef.current, "markdown")}>
          <T>Copy as Markdown</T>
        </MenuItem>
        <MenuItem onClick={() => onCopyText(containerRef.current, "csv")}>
          <T>Copy as CSV</T>
        </MenuItem>
        <MenuItem onClick={() => onCopyText(containerRef.current, "html")}>
          <T>Copy as HTML</T>
        </MenuItem>
        <MenuItem onClick={() => onCopyForChat(containerRef.current)}>
          <T>Copy for chat apps</T>
        </MenuItem>
        {canCopyPng ? (
          <MenuItem onClick={() => onCopyPng(containerRef.current, analysis, activeView)}>
            <T>Copy as PNG</T>
          </MenuItem>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}

export function MarkdownTable({ children, style, ...props }: ComponentProps<"table">) {
  const gt = useGT();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const dialogContainerRef = useRef<HTMLDivElement | null>(null);
  const [viewMode, setViewMode] = useState<TableViewMode>("table");
  const [expanded, setExpanded] = useState(false);

  const {
    copyToClipboard,
    copyPngToClipboard,
    isCopied: copied,
  } = useCopyToClipboard<TableCopyFormat>({
    timeout: 1200,
    onError: (cause, format) =>
      reportMarkdownActionFailure({ operation: "copy-table", format }, cause),
  });

  const analysis = analyzeMarkdownTable(children);
  const activeView: TableViewMode = analysis.canUseCardView ? viewMode : "table";

  const copyLabel = copied ? gt("Copied") : gt("Copy table");
  const toggleViewLabel = activeView === "table" ? gt("Card view") : gt("Table view");
  const expandLabel = gt("Expand table");
  const dialogTitle = gt("Table");

  // Insecure origins (plain http over a LAN or tailnet) have no async clipboard for images.
  const canCopyPng =
    typeof ClipboardItem !== "undefined" && typeof navigator.clipboard?.write === "function";

  const handleCopyText = (container: HTMLDivElement | null, format: TableTextFormat) => {
    const table = resolveSerializableTable(container);
    if (!table) return;
    const text = TABLE_COPY_SERIALIZERS[format](table);
    // Plain-text targets get the markup; rich targets (mail, docs, wikis) paste a real table.
    copyToClipboard(
      text,
      format,
      format === "html" ? { "text/html": `<meta charset="utf-8">${text}` } : undefined,
      { requireHtml: format === "html" },
    );
  };

  const handleCopyForChat = (container: HTMLDivElement | null) => {
    const table = resolveSerializableTable(container);
    if (!table) return;
    const { text, html } = serializeTableElementForChat(table);
    copyToClipboard(text, "chat", { "text/html": html });
  };

  const handleCopyPng = (
    container: HTMLDivElement | null,
    currentAnalysis: MarkdownTableAnalysis,
    currentView: TableViewMode,
  ) => {
    if (!container) return;
    const target =
      currentView === "cards"
        ? container.querySelector<HTMLElement>("[data-table-card-root]")
        : container.querySelector<HTMLTableElement>("table");
    if (!target) return;
    if (
      currentView === "table" &&
      target instanceof HTMLTableElement &&
      currentAnalysis.pngExportWidthPx === undefined &&
      !currentAnalysis.stickyFirstColumn
    ) {
      copyPngToClipboard(() => renderTablePng(target), "png");
      return;
    }
    const exportWidthPx =
      currentView === "cards" ? CARD_PNG_EXPORT_WIDTH_PX : currentAnalysis.pngExportWidthPx;
    copyPngToClipboard(() => renderMarkdownTableExportPng(container, target, exportWidthPx), "png");
  };

  const inlineTableStyle: CSSProperties | undefined =
    analysis.tableMinWidthPx !== undefined
      ? { ...style, minWidth: `${analysis.tableMinWidthPx}px` }
      : style;

  const colgroup =
    analysis.columns.length > 0 ? (
      <colgroup>
        {analysis.columns.map((column) => (
          <col key={column.key} style={{ width: `${column.widthPercent}%` }} />
        ))}
      </colgroup>
    ) : null;

  const viewToggleButton = analysis.canUseCardView ? (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost-muted"
            size="icon-xs"
            aria-label={toggleViewLabel}
            aria-pressed={activeView === "cards"}
            onClick={() => setViewMode((mode) => (mode === "table" ? "cards" : "table"))}
          />
        }
      >
        {activeView === "table" ? (
          <LayoutGridIcon className="size-3" />
        ) : (
          <Table2Icon className="size-3" />
        )}
      </TooltipTrigger>
      <TooltipPopup side="top">{toggleViewLabel}</TooltipPopup>
    </Tooltip>
  ) : null;

  return (
    <div ref={containerRef} className="chat-markdown-table-container">
      {activeView === "cards" ? (
        <MarkdownTableCards model={analysis.model} />
      ) : (
        <ScrollArea radius="none" chainVerticalScroll scrollFade className="w-full max-w-full">
          <table
            {...props}
            style={inlineTableStyle}
            data-smart-layout={analysis.columns.length > 0 ? "true" : undefined}
            data-sticky-first-col={analysis.stickyFirstColumn ? "true" : undefined}
          >
            {colgroup}
            {children}
          </table>
        </ScrollArea>
      )}
      {/* Stays within the row's px-1: the chat lane clips sideways overflow. */}
      <div className="mt-0.5 -mx-1 flex items-center justify-end gap-0.5 select-none">
        {viewToggleButton}
        {analysis.canExpand ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost-muted"
                  size="icon-xs"
                  aria-label={expandLabel}
                  onClick={() => setExpanded(true)}
                />
              }
            >
              <Maximize2Icon className="size-3" />
            </TooltipTrigger>
            <TooltipPopup side="top">{expandLabel}</TooltipPopup>
          </Tooltip>
        ) : null}
        <TableCopyMenu
          containerRef={containerRef}
          analysis={analysis}
          activeView={activeView}
          canCopyPng={canCopyPng}
          copied={copied}
          copyLabel={copyLabel}
          onCopyText={handleCopyText}
          onCopyForChat={handleCopyForChat}
          onCopyPng={handleCopyPng}
        />
      </div>

      {analysis.canExpand ? (
        <Dialog open={expanded} onOpenChange={setExpanded}>
          <DialogPopup className="max-h-[88dvh] max-w-[min(94vw,80rem)]">
            <DialogHeader>
              <div className="flex items-center justify-between gap-3 pr-8">
                <div className="flex min-w-0 items-baseline gap-2.5">
                  <DialogTitle>{dialogTitle}</DialogTitle>
                  {analysis.model.rows.length > 0 && analysis.model.columnCount > 0 ? (
                    <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                      {analysis.model.rows.length} × {analysis.model.columnCount}
                    </span>
                  ) : null}
                </div>
                <div className="flex shrink-0 items-center gap-0.5">
                  {viewToggleButton}
                  <TableCopyMenu
                    containerRef={dialogContainerRef}
                    analysis={analysis}
                    activeView={activeView}
                    canCopyPng={canCopyPng}
                    copied={copied}
                    copyLabel={copyLabel}
                    onCopyText={handleCopyText}
                    onCopyForChat={handleCopyForChat}
                    onCopyPng={handleCopyPng}
                  />
                </div>
              </div>
            </DialogHeader>
            <DialogPanel>
              <div ref={dialogContainerRef} className="chat-markdown">
                {activeView === "cards" ? (
                  <MarkdownTableCards model={analysis.model} expanded />
                ) : (
                  <ScrollArea
                    radius="none"
                    chainVerticalScroll
                    scrollFade
                    className="w-full max-w-full"
                  >
                    <table
                      {...props}
                      style={inlineTableStyle}
                      data-smart-layout={analysis.columns.length > 0 ? "true" : undefined}
                      data-expanded-table="true"
                    >
                      {colgroup}
                      {children}
                    </table>
                  </ScrollArea>
                )}
              </div>
            </DialogPanel>
          </DialogPopup>
        </Dialog>
      ) : null}
    </div>
  );
}
