import { Children, Fragment, isValidElement, type CSSProperties, type ReactNode } from "react";

export type TableCellAlign = "left" | "center" | "right";

export interface TableCellModel {
  readonly key: string;
  readonly content: ReactNode;
  readonly text: string;
  readonly visualUnits: number;
  readonly hasCode: boolean;
  readonly isPlaceholder: boolean;
  readonly align: TableCellAlign | undefined;
}

export interface TableRowModel {
  readonly key: string;
  readonly cells: readonly TableCellModel[];
}

export interface MarkdownTableModel {
  readonly headers: readonly TableCellModel[];
  readonly rows: readonly TableRowModel[];
  readonly columnCount: number;
  readonly isSimpleMatrix: boolean;
}

export interface MarkdownColumnLayout {
  readonly key: string;
  readonly minPx: number;
  readonly preferredPx: number;
  readonly widthPercent: number;
}

export interface MarkdownTableAnalysis {
  readonly model: MarkdownTableModel;
  readonly columns: readonly MarkdownColumnLayout[];
  readonly totalPreferredPx: number;
  /** Applied as table min-width when the table needs more room than a standard chat lane. */
  readonly tableMinWidthPx: number | undefined;
  /** Target width used when exporting the table to a standalone PNG. */
  readonly pngExportWidthPx: number | undefined;
  readonly stickyFirstColumn: boolean;
  readonly canUseCardView: boolean;
  readonly canExpand: boolean;
}

// East Asian wide characters and emoji take ~2 Latin columns in proportional UI fonts.
const WIDE_CHAR_RE =
  /[\u1100-\u115f\u2e80-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/;

const PLACEHOLDER_RE = /^(?:|-|—|–|--|n\/a|none|null|无|暂无)$/i;

const CHAT_LANE_COMFORT_PX = 740;
const MAX_TABLE_NATURAL_PX = 1120;
const MAX_PNG_EXPORT_PX = 1200;
const MIN_PNG_EXPORT_WIDE_PX = 820;

export function measureVisualUnits(text: string): number {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return 0;
  let units = 0;
  for (const ch of normalized) {
    units += WIDE_CHAR_RE.test(ch) ? 2 : 1;
  }
  return units;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function percentile(values: readonly number[], ratio: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].toSorted((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * ratio));
  return sorted[index] ?? 0;
}

interface TextScanResult {
  text: string;
  hasCode: boolean;
  hasNestedTable: boolean;
}

function scanReactNode(node: ReactNode, out: TextScanResult): void {
  if (node === null || node === undefined || typeof node === "boolean") return;
  if (typeof node === "string" || typeof node === "number") {
    out.text += String(node);
    return;
  }
  if (Array.isArray(node)) {
    for (const child of node) scanReactNode(child, out);
    return;
  }
  if (!isValidElement<{ children?: ReactNode }>(node)) return;
  if (node.type === "table") {
    out.hasNestedTable = true;
  }
  if (node.type === "code") {
    out.hasCode = true;
  }
  if (node.type === "br") {
    out.text += " ";
    return;
  }
  scanReactNode(node.props.children, out);
}

function flattenElements(children: ReactNode): React.ReactElement<Record<string, unknown>>[] {
  const result: React.ReactElement<Record<string, unknown>>[] = [];
  Children.forEach(children, (child) => {
    if (!isValidElement(child)) return;
    if (child.type === Fragment) {
      result.push(...flattenElements((child.props as { children?: ReactNode }).children));
      return;
    }
    result.push(child as React.ReactElement<Record<string, unknown>>);
  });
  return result;
}

function readAlign(props: Record<string, unknown>): TableCellAlign | undefined {
  const style = props.style as CSSProperties | undefined;
  const raw = style?.textAlign ?? props.align;
  if (raw === "left" || raw === "start") return "left";
  if (raw === "center") return "center";
  if (raw === "right" || raw === "end") return "right";
  return undefined;
}

function hasMultiSpan(props: Record<string, unknown>): boolean {
  const colSpan = Number(props.colSpan ?? 1);
  const rowSpan = Number(props.rowSpan ?? 1);
  return (Number.isFinite(colSpan) && colSpan > 1) || (Number.isFinite(rowSpan) && rowSpan > 1);
}

function extractRowCells(
  rowElement: React.ReactElement<Record<string, unknown>>,
  rowPrefix: string,
): { cells: TableCellModel[]; irregular: boolean } {
  const cellElements = flattenElements(rowElement.props.children as ReactNode).filter(
    (el) => el.type === "th" || el.type === "td",
  );
  const cells: TableCellModel[] = [];
  let irregular = false;
  for (const [colIndex, cellEl] of cellElements.entries()) {
    if (hasMultiSpan(cellEl.props)) irregular = true;
    const scan: TextScanResult = { text: "", hasCode: false, hasNestedTable: false };
    scanReactNode(cellEl.props.children as ReactNode, scan);
    if (scan.hasNestedTable) irregular = true;
    const trimmed = scan.text.replace(/\s+/g, " ").trim();
    cells.push({
      key: `${rowPrefix}-c${colIndex}-${trimmed.slice(0, 24)}`,
      content: cellEl.props.children as ReactNode,
      text: trimmed,
      visualUnits: measureVisualUnits(trimmed),
      hasCode: scan.hasCode,
      isPlaceholder: PLACEHOLDER_RE.test(trimmed),
      align: readAlign(cellEl.props),
    });
  }
  return { cells, irregular };
}

export function extractMarkdownTableModel(children: ReactNode): MarkdownTableModel {
  const topElements = flattenElements(children);
  const headerRows: TableCellModel[][] = [];
  const bodyRows: TableRowModel[] = [];
  let irregular = false;

  for (const el of topElements) {
    if (el.type === "thead") {
      for (const rowEl of flattenElements(el.props.children as ReactNode)) {
        if (rowEl.type !== "tr") continue;
        const parsed = extractRowCells(rowEl, `h${headerRows.length}`);
        if (parsed.irregular) irregular = true;
        if (parsed.cells.length > 0) headerRows.push(parsed.cells);
      }
    } else if (el.type === "tbody" || el.type === "tfoot") {
      if (el.type === "tfoot") irregular = true;
      for (const rowEl of flattenElements(el.props.children as ReactNode)) {
        if (rowEl.type !== "tr") continue;
        const rowIndex = bodyRows.length;
        const parsed = extractRowCells(rowEl, `r${rowIndex}`);
        if (parsed.irregular) irregular = true;
        if (parsed.cells.length > 0) {
          bodyRows.push({
            key: `r${rowIndex}-${parsed.cells[0]?.text.slice(0, 24) ?? ""}`,
            cells: parsed.cells,
          });
        }
      }
    } else if (el.type === "tr") {
      const rowIndex = bodyRows.length;
      const parsed = extractRowCells(el, `r${rowIndex}`);
      if (parsed.irregular) irregular = true;
      if (parsed.cells.length > 0) {
        bodyRows.push({
          key: `r${rowIndex}-${parsed.cells[0]?.text.slice(0, 24) ?? ""}`,
          cells: parsed.cells,
        });
      }
    }
  }

  const headers = headerRows[0] ?? [];
  const columnCount = Math.max(headers.length, ...bodyRows.map((row) => row.cells.length), 0);

  const isSimpleMatrix =
    !irregular &&
    headerRows.length === 1 &&
    headers.length >= 2 &&
    bodyRows.length >= 1 &&
    bodyRows.every((row) => row.cells.length <= headers.length);

  return {
    headers,
    rows: bodyRows,
    columnCount,
    isSimpleMatrix,
  };
}

export function analyzeMarkdownTable(children: ReactNode): MarkdownTableAnalysis {
  const model = extractMarkdownTableModel(children);
  const { headers, rows, columnCount, isSimpleMatrix } = model;

  if (!isSimpleMatrix || columnCount < 2) {
    return {
      model,
      columns: [],
      totalPreferredPx: 0,
      tableMinWidthPx: undefined,
      pngExportWidthPx: undefined,
      stickyFirstColumn: false,
      canUseCardView: false,
      canExpand: columnCount >= 4,
    };
  }

  const rawColumns: { minPx: number; preferredPx: number }[] = [];

  for (let col = 0; col < columnCount; col += 1) {
    const headerUnits = headers[col]?.visualUnits ?? 0;
    const bodyUnits = rows
      .map((row) => row.cells[col]?.visualUnits ?? 0)
      .filter((units) => units > 0);
    const p75Units = percentile(bodyUnits, 0.75);
    const maxUnits = bodyUnits.length > 0 ? Math.max(...bodyUnits) : 0;

    // Effective length blends typical and peak density, then compresses via sqrt so
    // a 150-unit prose column gets more room without starving adjacent short columns.
    const effectiveUnits = Math.max(headerUnits * 0.75, p75Units * 0.7 + maxUnits * 0.3, 4);
    const isShortColumn = maxUnits <= 22 && headerUnits <= 22;

    let minPx: number;
    let preferredPx: number;

    if (col === 0 && isShortColumn) {
      // Keep Chinese/short label columns from shattering into 2-char stacked lines.
      const labelUnits = Math.max(headerUnits, Math.min(maxUnits, 15));
      minPx = clamp(Math.ceil(labelUnits * 7.6 + 24), 88, 144);
      preferredPx = clamp(Math.ceil(Math.max(headerUnits, maxUnits) * 7.6 + 28), minPx, 168);
    } else if (maxUnits <= 10 && headerUnits <= 12) {
      // Compact badge, status, or numeric column.
      const units = Math.max(headerUnits, maxUnits, 4);
      minPx = clamp(Math.ceil(units * 7.8 + 24), 68, 112);
      preferredPx = clamp(Math.ceil(units * 8.2 + 28), minPx, 136);
    } else if (isShortColumn) {
      const units = Math.max(headerUnits, p75Units, maxUnits * 0.8);
      minPx = clamp(Math.ceil(Math.min(units, 18) * 7.5 + 24), 104, 164);
      preferredPx = clamp(Math.ceil(units * 7.8 + 28), minPx, 200);
    } else {
      minPx = clamp(
        Math.ceil(Math.min(Math.max(p75Units, headerUnits * 0.8), 22) * 7.5 + 24),
        120,
        196,
      );
      preferredPx = clamp(Math.ceil(Math.sqrt(effectiveUnits) * 32 + 44), minPx, 380);
    }

    rawColumns.push({ minPx, preferredPx });
  }

  const rawTotalPreferred = rawColumns.reduce((sum, col) => sum + col.preferredPx, 0);
  const scale =
    rawTotalPreferred > MAX_TABLE_NATURAL_PX ? MAX_TABLE_NATURAL_PX / rawTotalPreferred : 1;

  const scaledPreferred = rawColumns.map((col) =>
    Math.max(col.minPx, Math.round(col.preferredPx * scale)),
  );
  const totalPreferredPx = scaledPreferred.reduce((sum, width) => sum + width, 0);

  const columns: MarkdownColumnLayout[] = rawColumns.map((col, index) => {
    const preferredPx = scaledPreferred[index] ?? col.preferredPx;
    return {
      key: headers[index]?.key ?? `col-${index}`,
      minPx: col.minPx,
      preferredPx,
      widthPercent:
        totalPreferredPx > 0
          ? Math.round((preferredPx / totalPreferredPx) * 1000) / 10
          : Math.round((100 / columnCount) * 10) / 10,
    };
  });

  // Trigger comfortable horizontal scroll only when the natural balanced layout exceeds the lane.
  const needsHorizontalRoom = totalPreferredPx > CHAT_LANE_COMFORT_PX;
  const tableMinWidthPx = needsHorizontalRoom ? totalPreferredPx : undefined;

  // Only reflow multi-column or overflowing tables to a standalone wide export width;
  // compact 1-2 column tables keep their natural live size.
  const pngExportWidthPx =
    columnCount >= 3 || needsHorizontalRoom
      ? clamp(
          Math.max(totalPreferredPx, MIN_PNG_EXPORT_WIDE_PX),
          MIN_PNG_EXPORT_WIDE_PX,
          MAX_PNG_EXPORT_PX,
        )
      : undefined;

  const firstColWidth = columns[0]?.preferredPx ?? 0;
  const stickyFirstColumn =
    needsHorizontalRoom && columnCount >= 4 && firstColWidth > 0 && firstColWidth <= 200;

  return {
    model,
    columns,
    totalPreferredPx,
    tableMinWidthPx,
    pngExportWidthPx,
    stickyFirstColumn,
    canUseCardView: columnCount >= 3 && rows.length >= 1,
    canExpand: columnCount >= 3 || needsHorizontalRoom,
  };
}
