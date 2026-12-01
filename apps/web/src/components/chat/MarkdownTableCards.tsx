import type { MarkdownTableModel, TableCellModel } from "./markdownTableLayout";

const NARROW_FIELD_MAX_UNITS = 50;

interface CardFieldLayout {
  readonly colIndex: number;
  readonly header: TableCellModel;
  readonly cell: TableCellModel | undefined;
  readonly fullWidth: boolean;
}

function layoutCardFields(
  headers: readonly TableCellModel[],
  row: readonly TableCellModel[],
): readonly CardFieldLayout[] {
  const fields: {
    colIndex: number;
    header: TableCellModel;
    cell: TableCellModel | undefined;
    fullWidth: boolean;
  }[] = [];

  for (let colIndex = 1; colIndex < headers.length; colIndex += 1) {
    const header = headers[colIndex];
    if (!header) continue;
    const cell = row[colIndex];
    const units = cell?.visualUnits ?? 0;
    fields.push({
      colIndex,
      header,
      cell,
      fullWidth: units > NARROW_FIELD_MAX_UNITS,
    });
  }

  // Promote trailing odd narrow items in each run to full width so the 2-col grid never leaves an orphan hole.
  let runCount = 0;
  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i];
    if (!field) continue;
    if (field.fullWidth) {
      if (runCount % 2 === 1 && i > 0) {
        const previous = fields[i - 1];
        if (previous) previous.fullWidth = true;
      }
      runCount = 0;
    } else {
      runCount += 1;
    }
  }
  if (runCount % 2 === 1 && fields.length > 0) {
    const last = fields[fields.length - 1];
    if (last) last.fullWidth = true;
  }

  return fields;
}

/**
 * Reconstructs a detached canonical `<table>` from the rendered Card View DOM so existing
 * Markdown / CSV / HTML / Chat clipboard serializers work identically in both views.
 */
export function buildTableElementFromCards(cardRoot: Element): HTMLTableElement | null {
  const headerEls = cardRoot.querySelectorAll<HTMLElement>("[data-table-card-header-col]");
  const rowEls = cardRoot.querySelectorAll<HTMLElement>("[data-table-card-row]");
  if (headerEls.length === 0 || rowEls.length === 0) return null;

  const doc = cardRoot.ownerDocument;
  const table = doc.createElement("table");
  const thead = doc.createElement("thead");
  const headerTr = doc.createElement("tr");
  for (const headerEl of headerEls) {
    const th = doc.createElement("th");
    for (const child of headerEl.childNodes) {
      th.append(child.cloneNode(true));
    }
    headerTr.append(th);
  }
  thead.append(headerTr);
  table.append(thead);

  const tbody = doc.createElement("tbody");
  for (const rowEl of rowEls) {
    const tr = doc.createElement("tr");
    const cellEls = rowEl.querySelectorAll<HTMLElement>("[data-table-card-col]");
    for (const cellEl of cellEls) {
      const td = doc.createElement("td");
      for (const child of cellEl.childNodes) {
        td.append(child.cloneNode(true));
      }
      tr.append(td);
    }
    tbody.append(tr);
  }
  table.append(tbody);
  return table;
}

export function MarkdownTableCards({
  model,
  expanded = false,
}: {
  model: MarkdownTableModel;
  expanded?: boolean;
}) {
  const { headers, rows } = model;
  const primaryHeader = headers[0];

  return (
    <div
      data-table-card-root="true"
      className={expanded ? "grid grid-cols-1 gap-3 xl:grid-cols-2" : "flex flex-col gap-2.5"}
    >
      {/* Hidden canonical header source for lossless Markdown/CSV/HTML clipboard export from Card View. */}
      <div hidden aria-hidden="true">
        {headers.map((header, index) => (
          <span key={header.key} data-table-card-header-col={index}>
            {header.content}
          </span>
        ))}
      </div>

      {rows.map((row, rowIndex) => {
        const primaryCell = row.cells[0];
        const fields = layoutCardFields(headers, row.cells);
        return (
          <section
            key={row.key}
            data-table-card-row={rowIndex}
            className="overflow-hidden rounded-lg border border-border/70 bg-card/50"
          >
            <header className="flex items-baseline justify-between gap-3 border-b border-border/60 bg-muted/45 px-3.5 py-2">
              <div className="min-w-0 flex items-baseline gap-2">
                {primaryHeader && primaryHeader.text ? (
                  <span className="shrink-0 text-2xs font-medium text-muted-foreground">
                    {primaryHeader.content}
                  </span>
                ) : null}
                <div
                  data-table-card-col={0}
                  className="min-w-0 text-sm font-semibold leading-snug text-foreground"
                >
                  {primaryCell?.content ?? "-"}
                </div>
              </div>
              <span className="shrink-0 font-mono text-2xs tabular-nums text-muted-foreground/75">
                {String(rowIndex + 1).padStart(2, "0")}
              </span>
            </header>

            <div className="grid grid-cols-1 gap-px bg-border/50 sm:grid-cols-2">
              {fields.map((field) => {
                const isPlaceholder = !field.cell || field.cell.isPlaceholder;
                return (
                  <div
                    key={field.header.key}
                    className={
                      field.fullWidth
                        ? "bg-background px-3.5 py-2.5 sm:col-span-2"
                        : "bg-background px-3.5 py-2.5"
                    }
                  >
                    <div className="mb-1 text-2xs font-medium leading-snug text-muted-foreground">
                      {field.header.content}
                    </div>
                    <div
                      data-table-card-col={field.colIndex}
                      className={
                        isPlaceholder
                          ? "text-sm leading-relaxed text-muted-foreground/70"
                          : "text-sm leading-relaxed text-foreground"
                      }
                    >
                      {field.cell?.content ?? "-"}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        );
      })}
    </div>
  );
}
