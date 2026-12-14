/**
 * Per-period rollups for the Finance → Payroll periods table.
 *
 * Everything here is derived from data already in Postgres — NO Square calls.
 * The app-side payroll "basis" is only available for LOCKED periods, because
 * the lock route (app/api/payroll/periods/[id]/lock/route.ts) is what snapshots
 * the Square-derived effective hours/tips/bonus into payroll_entries. Open
 * periods carry only adjustment overrides, so their basis is null ("pending
 * lock") rather than a live recompute.
 *
 * Pure computation (computePeriodBasis / pickBaseRate / withinTolerance /
 * deriveSplitStatus) is separated from the DB-orchestrating getPeriodSummaries
 * so the money math is unit-testable without a database.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { PayPeriod, PayPeriodSummary } from "./types";
import { computeOffAccountBonusCents, staffNameKey } from "./offAccountBonus";
import { loadTaproomSalesByPeriod } from "./periodSales";

/** Default drift/reconciliation tolerance: $1. Gusto debit timing and per-entry
 *  cent rounding make sub-dollar variance meaningless. */
export const VARIANCE_TOLERANCE_CENTS = 100;

/** Snapshot fields the basis needs — the effective (post-adjustment) values the
 *  lock route persists. */
export interface BasisEntry {
  hours_worked: number | null;
  paycheck_tips_cents: number | null;
  cash_tips_cents: number | null;
  bonus_cents: number | null;
}

/**
 * App-side payroll basis from a period's snapshot entries.
 * - wages     = Σ round(hours × baseRate) + paycheck tips + bonus   (what Gusto disburses)
 * - totalComp = wages + cash tips                                    (cash tips aren't disbursed by Gusto)
 * Returns null when the period has no snapshot rows (i.e. not locked yet).
 *
 * Base pay is rounded ONCE per entry, on that employee's summed period hours —
 * the canonical model, because Gusto pays on period totals. calculations.ts
 * rounds the same way, so this rollup and the period detail view agree to the
 * cent; see the base-pay note in computePayrollEntries before changing either.
 */
export function computePeriodBasis(
  entries: BasisEntry[],
  baseRateCents: number,
): { totalCompCents: number; wagesCents: number; cashTipsCents: number } | null {
  if (entries.length === 0) return null;
  let basePay = 0;
  let paycheckTips = 0;
  let cashTips = 0;
  let bonus = 0;
  for (const e of entries) {
    basePay += Math.round((e.hours_worked ?? 0) * baseRateCents);
    paycheckTips += e.paycheck_tips_cents ?? 0;
    cashTips += e.cash_tips_cents ?? 0;
    bonus += e.bonus_cents ?? 0;
  }
  const wagesCents = basePay + paycheckTips + bonus;
  return { wagesCents, totalCompCents: wagesCents + cashTips, cashTipsCents: cashTips };
}

/** base_rate from the payroll_config effective at startDate (latest effective_from ≤ startDate);
 *  falls back to the earliest config, then 0. */
export function pickBaseRate(
  configs: { effective_from: string; base_rate_cents: number }[],
  startDate: string,
): number {
  if (configs.length === 0) return 0;
  const sorted = [...configs].sort((a, b) => a.effective_from.localeCompare(b.effective_from));
  let chosen = sorted[0];
  for (const c of sorted) {
    if (c.effective_from <= startDate) chosen = c;
    else break;
  }
  return chosen.base_rate_cents;
}

/** |diff| within tolerance — used to tone the Drift / Reconciliation badges green vs. red. */
export function withinTolerance(diffCents: number, tolCents: number = VARIANCE_TOLERANCE_CENTS): boolean {
  return Math.abs(diffCents) <= tolCents;
}

export type SplitStatus = "split" | "awaiting" | "none";

/** Split status for a period given its matched expense ids and which expense ids carry split rows. */
export function deriveSplitStatus(matchedExpenseIds: string[], expenseIdsWithSplits: Set<string>): SplitStatus {
  if (matchedExpenseIds.length === 0) return "none";
  return matchedExpenseIds.some((id) => expenseIdsWithSplits.has(id)) ? "split" : "awaiting";
}

/**
 * Batch-fetches every per-period rollup in a handful of queries (no Square, no
 * N+1) and composes PayPeriodSummary[] ordered newest-period-first.
 */
export async function getPeriodSummaries(sb: SupabaseClient): Promise<PayPeriodSummary[]> {
  const { data: periodRows, error: pErr } = await sb
    .from("pay_periods")
    .select("*")
    .order("start_date", { ascending: false });
  if (pErr) throw new Error(`Load pay periods failed: ${pErr.message}`);
  const periods = (periodRows ?? []) as PayPeriod[];
  if (periods.length === 0) return [];

  const [
    { data: configRows },
    { data: entryRows },
    { data: settingsRow },
    { data: reportRows },
    { data: matchRows },
    { data: employeeRows },
    { data: mappingRows },
    salesByPeriod,
  ] = await Promise.all([
    sb.from("payroll_config").select("effective_from, base_rate_cents"),
    sb.from("payroll_entries").select("pay_period_id, employee_id, hours_worked, paycheck_tips_cents, cash_tips_cents, bonus_cents"),
    sb.from("payroll_gl_settings").select("payroll_taxes_chart_of_accounts_id, taproom_chart_of_accounts_id").maybeSingle(),
    sb.from("payroll_gl_reports").select("id, pay_period_id, uploaded_at, original_filename").is("superseded_at", null),
    sb.from("payroll_period_expense_matches").select("pay_period_id, expense_id"),
    sb.from("employees").select("id, first_name, last_name"),
    sb.from("payroll_department_gl_mappings").select("department_name, chart_of_accounts_id"),
    loadTaproomSalesByPeriod(sb, periods),
  ]);

  const configs = (configRows ?? []) as { effective_from: string; base_rate_cents: number }[];
  const settings = settingsRow as
    | { payroll_taxes_chart_of_accounts_id: string; taproom_chart_of_accounts_id: string | null }
    | null;
  const taxesAccountId = settings?.payroll_taxes_chart_of_accounts_id ?? null;
  const taproomAccountId = settings?.taproom_chart_of_accounts_id ?? null;

  const staffKeyById = new Map(
    ((employeeRows ?? []) as { id: string; first_name: string; last_name: string }[]).map((e) => [
      e.id,
      staffNameKey(e.first_name, e.last_name),
    ]),
  );
  const departmentAccounts = new Map(
    ((mappingRows ?? []) as { department_name: string; chart_of_accounts_id: string }[]).map((m) => [
      m.department_name.trim(),
      m.chart_of_accounts_id,
    ]),
  );

  // entries grouped by period
  type EntryRow = { pay_period_id: string; employee_id: string } & BasisEntry;
  const entriesByPeriod = new Map<string, EntryRow[]>();
  for (const e of (entryRows ?? []) as EntryRow[]) {
    const arr = entriesByPeriod.get(e.pay_period_id) ?? [];
    arr.push(e);
    entriesByPeriod.set(e.pay_period_id, arr);
  }

  // active report per period (latest upload wins if more than one is non-superseded)
  const reports = (reportRows ?? []) as { id: string; pay_period_id: string; uploaded_at: string; original_filename: string }[];
  const reportByPeriod = new Map<string, (typeof reports)[number]>();
  for (const r of reports) {
    const cur = reportByPeriod.get(r.pay_period_id);
    if (!cur || r.uploaded_at > cur.uploaded_at) reportByPeriod.set(r.pay_period_id, r);
  }

  // report GL totals and per-employee rows for the active reports
  const activeReportIds = [...reportByPeriod.values()].map((r) => r.id);
  type ReportEmployee = { report_id: string; first_name: string; last_name: string; department: string; bonus_cents: number | null };
  const employeesByReport = new Map<string, ReportEmployee[]>();
  const totalsByReport = new Map<string, { chart_of_accounts_id: string; amount_cents: number; bucket_kind: string | null }[]>();
  if (activeReportIds.length > 0) {
    const { data: totalRows } = await sb
      .from("payroll_gl_report_totals")
      .select("report_id, chart_of_accounts_id, amount_cents, bucket_kind")
      .in("report_id", activeReportIds);
    for (const t of (totalRows ?? []) as { report_id: string; chart_of_accounts_id: string; amount_cents: number; bucket_kind: string | null }[]) {
      const arr = totalsByReport.get(t.report_id) ?? [];
      arr.push({ chart_of_accounts_id: t.chart_of_accounts_id, amount_cents: t.amount_cents, bucket_kind: t.bucket_kind });
      totalsByReport.set(t.report_id, arr);
    }
    const { data: reportEmployeeRows } = await sb
      .from("payroll_gl_report_employees")
      .select("report_id, first_name, last_name, department, bonus_cents")
      .in("report_id", activeReportIds);
    for (const e of (reportEmployeeRows ?? []) as ReportEmployee[]) {
      const arr = employeesByReport.get(e.report_id) ?? [];
      arr.push(e);
      employeesByReport.set(e.report_id, arr);
    }
  }

  // matches grouped by period + matched expense amounts + split presence
  const matchedByPeriod = new Map<string, string[]>();
  for (const m of (matchRows ?? []) as { pay_period_id: string; expense_id: string }[]) {
    const arr = matchedByPeriod.get(m.pay_period_id) ?? [];
    arr.push(m.expense_id);
    matchedByPeriod.set(m.pay_period_id, arr);
  }
  const allMatchedIds = [...new Set([...matchedByPeriod.values()].flat())];

  const amountByExpense = new Map<string, number>();
  const expenseIdsWithSplits = new Set<string>();
  if (allMatchedIds.length > 0) {
    const [{ data: expRows }, { data: splitRows }] = await Promise.all([
      sb.from("expenses").select("id, amount_cents").in("id", allMatchedIds),
      sb.from("expense_gl_splits").select("expense_id").in("expense_id", allMatchedIds),
    ]);
    for (const e of (expRows ?? []) as { id: string; amount_cents: number | null }[]) {
      amountByExpense.set(e.id, Math.abs(e.amount_cents ?? 0));
    }
    for (const s of (splitRows ?? []) as { expense_id: string }[]) expenseIdsWithSplits.add(s.expense_id);
  }

  return periods.map((p) => {
    const entries = entriesByPeriod.get(p.id) ?? [];
    const basis = computePeriodBasis(entries, pickBaseRate(configs, p.start_date));

    const report = reportByPeriod.get(p.id) ?? null;
    const totals = report ? (totalsByReport.get(report.id) ?? []) : [];
    const sum = (rows: typeof totals) => rows.reduce((s, t) => s + t.amount_cents, 0);
    const gustoTotalCents = report ? sum(totals) : null;

    // The report partitions into tips / employer tax / wages, three disjoint
    // slices that add back to gustoTotalCents — which is what lets the table
    // show its arithmetic instead of asking the reader to trust it.
    //
    // Tips are matched on bucket_kind and taxes on chart_of_accounts_id, never
    // the reverse: migration 20260824 added bucket_kind with DEFAULT 'wages',
    // so a row predating it reads 'wages' whatever it really is. The tips
    // bucket has only ever been written by computeGlBucketTotals (which always
    // sets the kind), while the taxes account has been declared in settings
    // from the start — so each side is matched on the field it can trust.
    const tipsTotals = totals.filter((t) => t.bucket_kind === "tips");
    const taxTotals = taxesAccountId
      ? totals.filter((t) => t.chart_of_accounts_id === taxesAccountId && t.bucket_kind !== "tips")
      : [];
    const wageTotals = totals.filter((t) => !tipsTotals.includes(t) && !taxTotals.includes(t));

    const gustoTipsCents = report ? sum(tipsTotals) : null;
    const employerTaxCents = report && taxesAccountId ? sum(taxTotals) : null;

    // Wages split into the slice the app can check against Square shift data
    // and the slice it can only display. With no taproom account configured
    // nothing is checkable, so it all reads as salaried — better an honest
    // "not configured" than a variance against a basis that doesn't cover it.
    const gustoTaproomWagesCents =
      report && taproomAccountId
        ? sum(wageTotals.filter((t) => t.chart_of_accounts_id === taproomAccountId))
        : null;
    const gustoSalariedWagesCents = report
      ? sum(wageTotals.filter((t) => t.chart_of_accounts_id !== taproomAccountId))
      : null;

    const matchedIds = matchedByPeriod.get(p.id) ?? [];
    const matchedSumCents = matchedIds.reduce((s, id) => s + (amountByExpense.get(id) ?? 0), 0);

    // Tips sit on BOTH sides of the taproom check: Gusto disburses them through
    // the paycheck and the app's tip pool produces its own expectation for
    // them, so a gap is a real finding rather than a definitional artifact.
    // The whole tips bucket belongs to the taproom side — tipped staff are
    // exactly the staff the app has shifts for.
    // A bartender-table employee's bonus that Gusto booked under a non-taproom
    // department sits in the salaried slice above, where the taproom filter
    // can't see it. The app still expects it — see lib/payroll/offAccountBonus.ts.
    const appStaffKeys = new Set(entries.flatMap((e) => staffKeyById.get(e.employee_id) ?? []));
    const gustoOffAccountBonusCents = report
      ? computeOffAccountBonusCents(employeesByReport.get(report.id) ?? [], appStaffKeys, departmentAccounts, taproomAccountId)
      : null;
    const gustoTaproomTotalCents =
      gustoTaproomWagesCents !== null && gustoTipsCents !== null
        ? gustoTaproomWagesCents + gustoTipsCents + (gustoOffAccountBonusCents ?? 0)
        : null;
    const taproomVarianceCents =
      basis && gustoTaproomTotalCents !== null ? basis.wagesCents - gustoTaproomTotalCents : null;
    const reconciliationCents =
      gustoTotalCents !== null && matchedIds.length > 0 ? matchedSumCents - gustoTotalCents : null;

    return {
      ...p,
      entryCount: entries.length,
      appBasisCents: basis?.totalCompCents ?? null,
      appWagesCents: basis?.wagesCents ?? null,
      appCashTipsCents: basis?.cashTipsCents ?? null,
      gustoTotalCents,
      gustoTaproomWagesCents,
      gustoSalariedWagesCents,
      gustoTipsCents,
      gustoOffAccountBonusCents,
      gustoEmployerTaxCents: employerTaxCents,
      reportUploadedAt: report?.uploaded_at ?? null,
      reportFilename: report?.original_filename ?? null,
      taproomVarianceCents,
      matchedCount: matchedIds.length,
      matchedSumCents,
      reconciliationCents,
      splitStatus: deriveSplitStatus(matchedIds, expenseIdsWithSplits),
      appHours: basis ? entries.reduce((s, e) => s + Number(e.hours_worked ?? 0), 0) : null,
      appTipsCents: basis
        ? entries.reduce((s, e) => s + (e.paycheck_tips_cents ?? 0) + (e.cash_tips_cents ?? 0), 0)
        : null,
      appStaffCount: basis ? entries.filter((e) => Number(e.hours_worked ?? 0) > 0).length : null,
      taproomSalesCents: salesByPeriod.get(p.id) ?? null,
    };
  });
}
