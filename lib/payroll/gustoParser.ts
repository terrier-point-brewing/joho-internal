/**
 * Parser for Gusto's "Payroll Journal Report" CSV export.
 *
 * The export is not a flat table: a metadata preamble (company info,
 * "Payroll period"/"Pay day" rows) precedes a header row ("Last Name",
 * "First Name", ...), followed by one block per employee. Each employee's
 * own row (non-blank Last Name) carries their Regular/Salary `Amount` and
 * pre-summed `Employer Taxes`. It may be followed by blank-Last-Name
 * sub-rows carrying additional pay-type breakdowns — Bonus, Commission and
 * Additional Earnings (all real wage expense, must be added to gross),
 * Paycheck Tips (a balance-sheet pass-through — captured separately, never
 * folded into gross wages), Cash Tips (never moves company money, so it is
 * discarded entirely), and a "Gross" subtotal (sum of the above, would
 * double-count if included). Those seven labels — Regular on the employee's
 * own row plus those six sub-row labels — are the complete set observed
 * across every export in the payroll-gl-reports bucket as of 2026-08-03; an
 * unrecognised label is dropped, so a new Gusto pay type has to be added
 * here deliberately.
 *
 * ── Two layouts, both read BY HEADER NAME ───────────────────────────────────
 * Gusto ships this report in two shapes and gives no warning which one a
 * given download is:
 *   long  one row per employee plus blank-Last-Name sub-rows, the pay type in
 *         a "Pay Type" column and its money in "Amount" (described above).
 *   wide  one row per employee and nothing else, each pay type its own column
 *         — "Regular (Amount)", "Bonus", "Cash Tips", "Paycheck Tips" — closed
 *         by a "Gross Earnings" column.
 * Columns are located by their header text, never by position: the two
 * layouts put "Employee Taxes", "Check Amount" and the rest at different
 * indexes, and a positional read of the wide layout once booked the period's
 * Cash Tips as the entire payroll. A file whose header matches neither layout,
 * or that lacks a column this parser needs, is REJECTED — a wrong total that
 * looks like a number is worse than an upload that fails.
 *
 * A "Payroll Totals" row (and everything after it) is the file's own
 * grand-total/by-job-title trailer, not employee data, and is excluded.
 *
 * ── Two different questions this file answers ────────────────────────────────
 * computeGlBucketTotals answers "what did payroll COST" (gross wages by
 * department, employer tax, tips) — that drives the GL. computeExpectedDebits
 * answers "what will LEAVE THE BANK" (disbursements, tax remittance) — that is
 * the only figure a bank charge can be matched against, because it is the shape
 * Gusto actually pulls the money in. The two are not the same number and are
 * not meant to be; see ExpectedDebits for why.
 */

// ── Columns, by header name ────────────────────────────────────────────────

/** Needed whichever layout the file is in. */
const COMMON_COLUMNS = [
  "Last Name",
  "First Name",
  "Department",
  "Employee Taxes",
  "Employer Taxes",
  "Reimbursements",
  "Check Amount",
] as const;

/** The wide layout's closing earnings column — its presence IS the layout. */
const WIDE_GROSS_COLUMN = "Gross Earnings";

/** Wide-layout columns left of "Gross Earnings" that describe the employee
 *  rather than pay. Everything else in that span is an earnings column. */
const WIDE_IDENTITY_COLUMNS = new Set([
  "Last Name",
  "First Name",
  "Department",
  "Work Address",
  "Employee Type",
  "Payment",
  "Job",
]);

/** Compensation Gusto reports outside Regular pay. All three are already
 *  inside Check Amount / Employee Taxes / Employer Taxes — so they belong in
 *  gross wages, and folding them in changes no expected debit. */
const EXTRA_WAGE_LABELS = new Set(["Bonus", "Commission", "Additional Earnings"]);

export interface ParsedGustoEmployee {
  lastName: string;
  firstName: string;
  department: string;
  job: string | null;
  payType: string | null;
  grossAmountCents: number;
  employerTaxCents: number;
  /** Sum of this employee's "Paycheck Tips" sub-rows, in cents. 0 when the
   *  employee has no Paycheck Tips sub-row. Never folded into grossAmountCents —
   *  tips are a balance-sheet pass-through, not wage expense. */
  paycheckTipsCents: number;
  /** Sum of this employee's "Bonus" sub-rows, in cents. ALSO folded into
   *  grossAmountCents (a bonus is wage expense); kept separately so the taproom
   *  check can see a bonus Gusto booked under a non-taproom department. */
  bonusCents: number;
  // ── Cash-movement columns ────────────────────────────────────────────────
  // The fields above describe what payroll COST (they drive the GL buckets).
  // These describe what LEAVES THE BANK, which is a different number and the
  // only thing a bank debit can be matched against. See computeExpectedDebits.
  /** "Employee Taxes" — withheld from the employee, remitted by the company. */
  employeeTaxCents: number;
  /** "Check Amount" — net pay + reimbursements − donations, i.e. the actual
   *  disbursement to this employee. Preferred over the "Net Pay" column
   *  because reimbursements really do leave the bank. */
  checkAmountCents: number;
  /** "Reimbursements" — money out, but NOT wage expense, so it appears in the
   *  disbursement and in no GL bucket. Carried separately so a report whose
   *  debits exceed its GL total can say why instead of reading as a variance. */
  reimbursementsCents: number;
}

/**
 * What Gusto will actually debit the bank for this payroll, as two separate
 * ACH pulls — which is how Gusto moves the money and therefore how the bank
 * feed reports it.
 *
 * This is deliberately NOT the GL bucket total. Gross wages + employer tax
 * (what payroll COST) and disbursement + tax remittance (what MOVED) differ by
 * employee withholding on one side and reimbursements on the other; they only
 * coincide when withholding nets out and nobody was reimbursed. Matching bank
 * charges against the cost figure is what forced the old nearest-date rule,
 * because the cost figure matches no single debit.
 */
export interface ExpectedDebits {
  /** Σ Check Amount — the direct-deposit pull. */
  netPayCents: number;
  /** Σ Employee Taxes + Σ Employer Taxes — the tax-remittance pull. */
  taxCents: number;
  /** Σ Reimbursements. Included in netPayCents; surfaced so the gap between
   *  these debits and the report's GL total is explainable rather than a
   *  mystery variance. */
  reimbursementsCents: number;
}

/** Sums the per-employee cash columns into the two debits Gusto will pull. */
export function computeExpectedDebits(parsed: ParsedGustoReport): ExpectedDebits {
  let netPayCents = 0;
  let taxCents = 0;
  let reimbursementsCents = 0;
  for (const e of parsed.employees) {
    netPayCents += e.checkAmountCents;
    taxCents += e.employeeTaxCents + e.employerTaxCents;
    reimbursementsCents += e.reimbursementsCents;
  }
  return { netPayCents, taxCents, reimbursementsCents };
}

export interface ParsedGustoReport {
  payPeriodStart: string | null; // "YYYY-MM-DD", parsed from "Payroll period" row if present
  payPeriodEnd: string | null;
  payDay: string | null;
  employees: ParsedGustoEmployee[];
  /** departments seen with no entry in payrollDepartmentGlMappings — surfaced, never silently dropped */
  unmappedDepartments: string[];
  /**
   * Every blank-Last-Name sub-row label folded into gross wages, with its
   * company-wide total. Itemises WHICH pay types make up the part of gross that
   * does not come from the employee row's own Regular `Amount`.
   *
   * This exists so a consumer comparing a fresh parse against previously stored
   * totals can attribute a difference to a specific pay type instead of reading
   * it as unexplained drift — see the backfill screen's write gate, which blocks
   * on any wage movement it cannot itemise.
   */
  wageSubRowTotals: WageSubRowTotal[];
}

/** One sub-row pay-type label and the gross wages it contributed, company-wide. */
export interface WageSubRowTotal {
  label: string;
  amountCents: number;
}

// ── CSV row splitting ──────────────────────────────────────────────────────

function parseCsvRows(text: string): string[][] {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const rows: string[][] = [];

  for (const line of normalized.split("\n")) {
    if (line.length === 0) continue; // blank spacer lines in the metadata preamble
    const row: string[] = [];
    let current = "";
    let inQuotes = false;

    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === "," && !inQuotes) {
        row.push(current);
        current = "";
      } else {
        current += ch;
      }
    }
    row.push(current);
    rows.push(row);
  }

  return rows;
}

function cell(row: string[], index: number): string {
  return (row[index] ?? "").trim();
}

function parseAmountCents(raw: string): number {
  if (!raw) return 0;
  const value = Number.parseFloat(raw);
  if (Number.isNaN(value)) return 0;
  return Math.round(value * 100);
}

function toIsoDate(mmddyyyy: string): string | null {
  const match = mmddyyyy.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!match) return null;
  const [, mm, dd, yyyy] = match;
  return `${yyyy}-${mm.padStart(2, "0")}-${dd.padStart(2, "0")}`;
}

interface ParsedRows {
  employees: ParsedGustoEmployee[];
  wageSubRowCents: Map<string, number>;
}

/** Long layout: an employee row carrying Regular pay, then blank-Last-Name
 *  sub-rows labelled in "Pay Type". */
function parseLongRows(
  rows: string[][],
  columnIndex: Map<string, number>,
  col: (name: string) => number,
): ParsedRows {
  const employees: ParsedGustoEmployee[] = [];
  const wageSubRowCents = new Map<string, number>();
  const jobCol = columnIndex.get("Job");

  for (const row of rows) {
    const lastName = cell(row, col("Last Name"));
    if (lastName === "Payroll Totals") break; // grand-total row + trailer that follows

    if (lastName) {
      employees.push({
        lastName,
        firstName: cell(row, col("First Name")),
        department: cell(row, col("Department")),
        job: (jobCol === undefined ? "" : cell(row, jobCol)) || null,
        payType: cell(row, col("Pay Type")) || null,
        grossAmountCents: parseAmountCents(cell(row, col("Amount"))),
        employerTaxCents: parseAmountCents(cell(row, col("Employer Taxes"))),
        paycheckTipsCents: 0,
        bonusCents: 0,
        // Cash columns live ONLY on the employee's own row — the blank-Last-Name
        // sub-rows leave every one of them empty (verified against the real
        // export), so they are read here and never accumulated below. That also
        // means tips need no special handling: Gusto computes Check Amount on
        // the employee's total earnings, tips included.
        employeeTaxCents: parseAmountCents(cell(row, col("Employee Taxes"))),
        checkAmountCents: parseAmountCents(cell(row, col("Check Amount"))),
        reimbursementsCents: parseAmountCents(cell(row, col("Reimbursements"))),
      });
      continue;
    }

    // Blank-Last-Name sub-row belonging to the most recently started employee.
    const current = employees[employees.length - 1];
    if (!current) continue; // stray sub-row before any employee block — ignore

    const label = cell(row, col("Pay Type"));
    if (EXTRA_WAGE_LABELS.has(label)) {
      const amountCents = parseAmountCents(cell(row, col("Amount")));
      current.grossAmountCents += amountCents;
      if (label === "Bonus") current.bonusCents += amountCents;
      wageSubRowCents.set(label, (wageSubRowCents.get(label) ?? 0) + amountCents);
    } else if (label === "Paycheck Tips") {
      current.paycheckTipsCents += parseAmountCents(cell(row, col("Amount")));
    }
    // Cash Tips (never moves company money) and Gross (would double-count) — excluded.
  }

  return { employees, wageSubRowCents };
}

/** Wide layout: one row per employee, each pay type its own column.
 *
 *  Every column between the identity columns and "Gross Earnings" is an
 *  earnings column, named either "<Label> (Amount)" — alongside "(Hours)" and
 *  "(Rate)" companions, which carry no money — or just "<Label>". The label is
 *  the same vocabulary the long layout puts in "Pay Type", and is routed the
 *  same way. Two guards keep a new Gusto pay type from being mis-booked:
 *  a label this parser does not know that carries money is rejected by name,
 *  and each employee's routed earnings must add back to their own
 *  "Gross Earnings". */
function parseWideRows(rows: string[][], header: string[], col: (name: string) => number): ParsedRows {
  const grossCol = col(WIDE_GROSS_COLUMN);
  const earningsCols: { label: string; index: number }[] = [];
  for (let index = 0; index < grossCol; index++) {
    const name = header[index];
    if (!name || WIDE_IDENTITY_COLUMNS.has(name)) continue;
    const suffixed = name.match(/^(.*) \((Hours|Rate|Amount)\)$/);
    if (suffixed && suffixed[2] !== "Amount") continue; // hours and rates are not money
    earningsCols.push({ label: suffixed ? suffixed[1].trim() : name, index });
  }

  const employees: ParsedGustoEmployee[] = [];
  const wageSubRowCents = new Map<string, number>();
  const unknownLabels = new Set<string>();

  for (const row of rows) {
    const lastName = cell(row, col("Last Name"));
    if (lastName === "Payroll Totals") break;
    if (!lastName) continue; // the wide layout has no sub-rows

    let grossAmountCents = 0;
    let paycheckTipsCents = 0;
    let cashTipsCents = 0;
    let bonusCents = 0;
    for (const { label, index } of earningsCols) {
      const raw = cell(row, index);
      const amountCents = parseAmountCents(raw);
      if (label === "Regular") {
        grossAmountCents += amountCents;
      } else if (EXTRA_WAGE_LABELS.has(label)) {
        grossAmountCents += amountCents;
        if (label === "Bonus") bonusCents += amountCents;
        if (raw) wageSubRowCents.set(label, (wageSubRowCents.get(label) ?? 0) + amountCents);
      } else if (label === "Paycheck Tips") {
        paycheckTipsCents += amountCents;
      } else if (label === "Cash Tips") {
        cashTipsCents += amountCents; // never moves company money — only used for the tie-back below
      } else if (amountCents !== 0) {
        unknownLabels.add(label);
      }
    }

    const reportedGrossCents = parseAmountCents(cell(row, grossCol));
    const routedCents = grossAmountCents + paycheckTipsCents + cashTipsCents;
    if (unknownLabels.size === 0 && Math.abs(routedCents - reportedGrossCents) > 1) {
      throw new Error(
        `Gusto payroll journal CSV does not add up for ${cell(row, col("First Name"))} ${lastName}: earnings columns total ${(routedCents / 100).toFixed(2)} but "${WIDE_GROSS_COLUMN}" is ${(reportedGrossCents / 100).toFixed(2)}`,
      );
    }

    employees.push({
      lastName,
      firstName: cell(row, col("First Name")),
      department: cell(row, col("Department")),
      job: null, // the wide layout has no Job column
      payType: grossAmountCents !== 0 || paycheckTipsCents !== 0 ? "Regular" : null,
      grossAmountCents,
      employerTaxCents: parseAmountCents(cell(row, col("Employer Taxes"))),
      paycheckTipsCents,
      bonusCents,
      employeeTaxCents: parseAmountCents(cell(row, col("Employee Taxes"))),
      checkAmountCents: parseAmountCents(cell(row, col("Check Amount"))),
      reimbursementsCents: parseAmountCents(cell(row, col("Reimbursements"))),
    });
  }

  if (unknownLabels.size > 0) {
    throw new Error(
      `Gusto payroll journal CSV has earnings column(s) this parser does not know how to book: ${[...unknownLabels].join(", ")}`,
    );
  }

  return { employees, wageSubRowCents };
}

export function parseGustoPayrollJournal(csvText: string): ParsedGustoReport {
  if (!csvText || !csvText.trim()) {
    throw new Error("Gusto payroll journal CSV is empty");
  }

  const rows = parseCsvRows(csvText);

  let payPeriodStart: string | null = null;
  let payPeriodEnd: string | null = null;
  let payDay: string | null = null;
  let headerIdx = -1;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const first = cell(row, 0);
    if ((first === "Payroll period" || first === "Pay period") && row[1]) {
      const [start, end] = row[1].split(" - ").map((s) => s.trim());
      payPeriodStart = start ? toIsoDate(start) : null;
      payPeriodEnd = end ? toIsoDate(end) : null;
    } else if (first === "Pay day" && row[1]) {
      payDay = toIsoDate(row[1]);
    } else if (first === "Last Name") {
      headerIdx = i;
      break;
    }
  }

  if (headerIdx === -1) {
    throw new Error('Could not find the employee header row ("Last Name") in Gusto payroll journal CSV');
  }

  const header = rows[headerIdx].map((h) => h.trim());
  const columnIndex = new Map<string, number>();
  header.forEach((name, idx) => {
    if (name && !columnIndex.has(name)) columnIndex.set(name, idx);
  });
  const isWide = columnIndex.has(WIDE_GROSS_COLUMN);
  const isLong = columnIndex.has("Pay Type") && columnIndex.has("Amount");
  if (!isWide && !isLong) {
    throw new Error(
      `Unrecognised Gusto payroll journal layout: expected either "Pay Type" and "Amount" columns or a "${WIDE_GROSS_COLUMN}" column. Columns found: ${header.filter(Boolean).join(", ")}`,
    );
  }
  const missing = COMMON_COLUMNS.filter((name) => !columnIndex.has(name));
  if (missing.length > 0) {
    throw new Error(`Gusto payroll journal CSV is missing required column(s): ${missing.join(", ")}`);
  }
  const col = (name: string) => columnIndex.get(name)!;

  const dataRows = rows.slice(headerIdx + 1);
  const { employees, wageSubRowCents } = isWide
    ? parseWideRows(dataRows, header, col)
    : parseLongRows(dataRows, columnIndex, col);

  if (employees.length === 0) {
    throw new Error("No employee rows found in Gusto payroll journal CSV");
  }

  return {
    payPeriodStart,
    payPeriodEnd,
    payDay,
    employees,
    unmappedDepartments: [],
    wageSubRowTotals: Array.from(wageSubRowCents.entries()).map(([label, amountCents]) => ({ label, amountCents })),
  };
}

export type GlBucketKind = "wages" | "employer_tax" | "tips";

export interface GlBucketTotal {
  chartOfAccountsId: string;
  amountCents: number;
  kind: GlBucketKind;
}

/**
 * Buckets parsed.employees by department via departmentMap, sums employer
 * tax across ALL employees into payrollTaxesAccountId, and sums Paycheck
 * Tips across ALL employees into tipsAccountId — both are company-wide
 * liability buckets, independent of department mapping. Employees whose
 * department isn't in departmentMap contribute to parsed.unmappedDepartments
 * (already populated by parseGustoPayrollJournal) and are excluded from the
 * wage buckets (but still contribute to taxes/tips). The tips bucket is
 * omitted entirely when the summed amount is 0 — never a $0 row.
 */
export function computeGlBucketTotals(
  parsed: ParsedGustoReport,
  departmentMap: Map<string, string>,
  payrollTaxesAccountId: string,
  tipsAccountId: string,
): GlBucketTotal[] {
  const grossByAccount = new Map<string, number>();
  let totalEmployerTaxCents = 0;
  let totalPaycheckTipsCents = 0;

  for (const employee of parsed.employees) {
    // Employer payroll taxes and Paycheck Tips are each a single
    // company-wide GL bucket — accrued regardless of whether the employee's
    // department resolves to a mapping.
    totalEmployerTaxCents += employee.employerTaxCents;
    totalPaycheckTipsCents += employee.paycheckTipsCents;

    const department = employee.department.trim();
    const chartOfAccountsId = department ? departmentMap.get(department) : undefined;
    if (!chartOfAccountsId) {
      if (!parsed.unmappedDepartments.includes(department)) {
        parsed.unmappedDepartments.push(department);
      }
      continue;
    }

    grossByAccount.set(chartOfAccountsId, (grossByAccount.get(chartOfAccountsId) ?? 0) + employee.grossAmountCents);
  }

  const totals: GlBucketTotal[] = Array.from(grossByAccount.entries()).map(
    ([chartOfAccountsId, amountCents]) => ({ chartOfAccountsId, amountCents, kind: "wages" as const }),
  );

  totals.push({ chartOfAccountsId: payrollTaxesAccountId, amountCents: totalEmployerTaxCents, kind: "employer_tax" });

  if (totalPaycheckTipsCents > 0) {
    totals.push({ chartOfAccountsId: tipsAccountId, amountCents: totalPaycheckTipsCents, kind: "tips" });
  }

  return totals;
}
