/**
 * Fills Gusto's "timesheet" CSV template (Run payroll → upload hours) from the
 * app's payroll figures.
 *
 * The controller downloads the template from Gusto, drops it on the Gusto
 * Summary tab, and gets the same file back with the app's numbers written in.
 * The template is the roster: it carries every employee Gusto will pay, their
 * `worker_code`, and — for salaried staff — the standing hours Gusto prefills.
 * So the app stores no worker codes, no standard hours and no pay rates; it
 * only writes the four things it computes (hours, bonus, paycheck tips,
 * reported cash tips) onto the rows it has an entry for.
 *
 * Rules:
 *  - Every column and every row of the template is passed through verbatim
 *    unless named below. Unknown columns survive; row order is Gusto's.
 *  - A row whose template `regular_hours` is already > 0 has a standing Gusto
 *    default (salaried). Its hours are KEPT — the app's shift hours never
 *    replace them — but tips and bonus are still written.
 *  - Money cells are left blank rather than "0.00", matching the template.
 *  - An app entry with anything to pay that has no template row is reported,
 *    never silently dropped.
 */

const REQUIRED_COLUMNS = [
  "last_name",
  "first_name",
  "regular_hours",
  "bonus",
  "paycheck_tips",
  "cash_tips",
] as const;

export interface TimesheetTemplate {
  header: string[];
  rows: string[][];
}

/** The app's figures for one employee, already adjusted (effective_*). */
export interface TimesheetAppEntry {
  firstName: string;
  lastName: string;
  hours: number;
  bonusCents: number;
  paycheckTipsCents: number;
  reportedCashTipsCents: number;
}

export type TimesheetRowSource =
  /** Hours and money written from the app. */
  | "app"
  /** Gusto's standing hours kept; any tips/bonus still written from the app. */
  | "gusto_default"
  /** No app entry — row passed through untouched. */
  | "untouched";

export interface FilledTimesheetRow {
  cells: string[];
  source: TimesheetRowSource;
  /** Shift hours the app has for a row whose Gusto default was kept (> 0 only). */
  appHoursNotWritten: number | null;
}

export interface FilledTimesheet {
  header: string[];
  rows: FilledTimesheetRow[];
  /** App entries with hours or money that matched no template row. */
  missingFromTemplate: TimesheetAppEntry[];
  csv: string;
}

function parseCsvRows(text: string): string[][] {
  const src = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
    else field += ch;
  }
  if (field !== "" || row.length > 0) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

function csvCell(value: string): string {
  return /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

const nameKey = (first: string, last: string) =>
  `${last.trim().toLowerCase()}|${first.trim().toLowerCase()}`;

/** Parses the template; throws with a plain-language message if it isn't one. */
export function parseTimesheetTemplate(csvText: string): TimesheetTemplate {
  const all = parseCsvRows(csvText);
  if (all.length === 0) throw new Error("The file is empty.");
  const header = all[0].map((h) => h.trim());
  const missing = REQUIRED_COLUMNS.filter((c) => !header.includes(c));
  if (missing.length > 0) {
    throw new Error(
      `This doesn't look like Gusto's timesheet template — missing column${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}.`,
    );
  }
  // Pad short rows so every row has a cell for every column.
  const rows = all.slice(1).map((r) => header.map((_, i) => r[i] ?? ""));
  if (rows.length === 0) throw new Error("The template has no employees in it.");
  return { header, rows };
}

const money = (cents: number) => (cents > 0 ? (cents / 100).toFixed(2) : "");

export function fillTimesheet(
  template: TimesheetTemplate,
  entries: TimesheetAppEntry[],
): FilledTimesheet {
  const col = (name: string) => template.header.indexOf(name);
  const iLast = col("last_name"), iFirst = col("first_name"), iHours = col("regular_hours");
  const iBonus = col("bonus"), iPTips = col("paycheck_tips"), iCTips = col("cash_tips");

  const byName = new Map(entries.map((e) => [nameKey(e.firstName, e.lastName), e]));
  const matched = new Set<string>();

  const rows: FilledTimesheetRow[] = template.rows.map((original) => {
    const key = nameKey(original[iFirst], original[iLast]);
    const entry = byName.get(key);
    if (!entry) return { cells: original, source: "untouched", appHoursNotWritten: null };
    matched.add(key);

    const cells = [...original];
    const templateHours = Number(original[iHours]);
    const keepDefault = Number.isFinite(templateHours) && templateHours > 0;
    if (!keepDefault) cells[iHours] = entry.hours.toFixed(2);
    cells[iBonus] = money(entry.bonusCents);
    cells[iPTips] = money(entry.paycheckTipsCents);
    cells[iCTips] = money(entry.reportedCashTipsCents);
    return {
      cells,
      source: keepDefault ? "gusto_default" : "app",
      appHoursNotWritten: keepDefault && entry.hours > 0 ? entry.hours : null,
    };
  });

  const missingFromTemplate = entries.filter(
    (e) =>
      !matched.has(nameKey(e.firstName, e.lastName)) &&
      (e.hours > 0 || e.bonusCents > 0 || e.paycheckTipsCents > 0 || e.reportedCashTipsCents > 0),
  );

  const csv =
    [template.header, ...rows.map((r) => r.cells)]
      .map((r) => r.map(csvCell).join(","))
      .join("\n") + "\n";

  return { header: template.header, rows, missingFromTemplate, csv };
}
