// Raw Supabase fetch for the consolidated financials view. Reads ONLY
// persisted tables (no live Square), mirroring the data access + statement-
// mode semantics of app/api/finance/statements/route.ts (P&L MoM / cumulative
// BS / cash view) and app/api/finance/transactions/route.ts (POS
// account-mapping prefill), reshaped into the plain arrays aggregateRows
// (lib/finance/financials/aggregateRows.ts) consumes.
//
// Kept as its own function, isolated from aggregateRows/buildKpis/
// buildDataQuality, so buildFinancials.ts can mock this one function in
// tests instead of a live Supabase client — see buildFinancials.test.ts.

import type { SupabaseClient } from "@supabase/supabase-js";
import { currentBreweryMonth, dayStartUtc, localDateString } from "@/lib/utils/datetime";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { fetchDepreciationState, type ScheduleState } from "@/lib/finance/depreciation/state";
import { fetchInventoryValueSeries, firstTrackedMonth, type InventoryValueSeries } from "@/lib/finance/inventoryRelief";
import { fetchCostOfBeerSoldByMonth, type CostOfBeerSoldByMonth } from "@/lib/finance/costOfBeerSold";
import { fetchSquareFeeSeries, type SquareFeeSeries } from "@/lib/finance/squareFees";
import { fetchGiftCardDiscountSeries, type GiftCardDiscountSeries } from "@/lib/finance/giftCardCosts";
import { fetchExciseExpenseByMonth } from "@/lib/finance/exciseExpense";
import { fetchAllRows, PAGE_CONCURRENCY, PAGE_SIZE } from "@/lib/supabase/paginate";
import { isMissingFunction } from "@/lib/supabase/missingFunction";
import { chunk } from "@/lib/utils/chunk";
import { buildInvoiceSalesReport } from "@/lib/finance/invoiceSalesReport";
import { applyExpenseStatementFilters } from "./expenseFilters";
import { fetchServicePeriodsByExpenseId } from "@/lib/finance/servicePeriod.server";
import { loadBankLedgerInclusion, INCLUSION_COLUMNS } from "@/lib/finance/bankLedgerInclusion";
import type { InclusionFacts } from "@/lib/finance/bankLedgerInclusion";
import type { StatementKind, Channel } from "./types";
import type {
  PosLineRecord,
  InvoiceLineRecord,
  ExpenseRecord,
  BankLedgerRecord,
  RefundRecord,
  CoaRecord,
} from "./aggregateRows";
import type { ManualNetSalesEntryRecord } from "./manualNetSales";

// balance_sheet no longer reads through this module (see buildFinancials.ts's
// balance_sheet branch, which reads lib/finance/balances/snapshot.ts's
// fetchBalances + the provider registry instead) -- this fetch layer is now
// pl/cash_flow only. Its balance-sheet-only pieces (the single-canonical-
// month collapse, open-invoice A/R, tip/tax accrual derivation) moved to
// lib/finance/balances/providers/{accruals,retainedEarnings}.ts in an earlier
// task and are deleted here, not duplicated.
export interface FinancialsSourcesResult {
  pos: PosLineRecord[];
  invoiceLines: InvoiceLineRecord[];
  expenses: ExpenseRecord[];
  refunds: RefundRecord[];
  bank: BankLedgerRecord[];
  coa: CoaRecord[];
  /**
   * manual_entries rows (entry_kind = 'flow'), unbounded by date range
   * (proration happens per-month in buildFinancials.ts's
   * injectManualNetSales, mirroring the deleted app/api/finance/sales/
   * taproom/route.ts).
   */
  manualNetSalesEntries: ManualNetSalesEntryRecord[];
  /** The trailing (up to) 12 real calendar months, ascending "YYYY-MM". */
  months: string[];
  exciseCoverage: { shipmentsMissingExcise: number };
  /**
   * The two DERIVED P&L inputs — depreciation schedules with their additions,
   * and the inventory value series behind the relief rows. Fetched for the
   * "pl" statement only and empty otherwise: both are non-cash, so the
   * cash-flow statement must never see them, and fetching what a statement
   * cannot use is a query for nothing. Injection happens in buildFinancials.
   */
  depreciationStates: ScheduleState[];
  inventoryValueSeries: InventoryValueSeries[];
  /** Cost of the beer that left each month, P&L only — see derivedStatementRows.injectInventoryCostRows. */
  costOfBeerSold: CostOfBeerSoldByMonth;
  /**
   * Square processing fees, for BOTH pl and cash_flow — unlike the two above,
   * a fee is real cash withheld at source, so leaving it off the cash-flow
   * statement would overstate operating cash by the same amount the P&L was
   * overstating profit. Null while no fee account is configured.
   */
  squareFeeSeries: SquareFeeSeries | null;
  /** Gift card value given away. P&L only (non-cash); null on the cash-flow statement or when no account is named. */
  giftCardDiscountSeries?: GiftCardDiscountSeries | null;
  /**
   * Excise accrued per month from the shipment record, "YYYY-MM" → POSITIVE
   * cents. NON-CASH like depreciation (payments post to the liability
   * accounts), so fetched for "pl" only and empty otherwise.
   */
  exciseExpenseByMonth: Record<string, number>;
}

const VOLUME_CATEGORIES = new Set(["distribution_keg", "distribution_can"]);
const EXPORT_CHANNELS = new Set(["distribution", "contract_brewing", "wholesale"]);

// ── pagination helper ───────────────────────────────────────────────────────

// `fetchAllRows` now lives in the shared `lib/supabase/paginate` module so any
// feature (not just financials) can page past PostgREST's silent row cap. It's
// imported above for the per-source fetches here; re-exported for the existing
// `./fetchSources` import sites + parity tests.
export { fetchAllRows };

// ── date range helpers ──────────────────────────────────────────────────────

// Exported so lib/finance/balances/providers/retainedEarnings.ts can build its
// own cumulative-through-periodEnd DateRange for fetchPos/fetchBank/fetchRefunds.
export interface DateRange {
  /** Inclusive lower bound, "YYYY-MM-DD" (invoices/expenses/bank) or ISO timestamp (pos/refunds). Null = from inception. */
  startDateStr: string | null;
  start: string | null;
  /** Inclusive upper bound, "YYYY-MM-DD". */
  endDateStr: string;
  /** Exclusive upper bound, ISO timestamp (first instant of the month after endDateStr's month). */
  end: string;
  /**
   * The same two bounds at the brewery's own midnight rather than UTC's, for
   * records dated by a clock time: Square orders and refunds. Null = from
   * inception.
   *
   * A sale rung up at 9pm Eastern on the 31st is stamped the 1st in UTC. Square
   * pays out, and charges its fee, by the Eastern day, so cutting sales at UTC
   * midnight put that sale's revenue in one month and its money in the month
   * before ($348.17 of July 2026's balancing difference).
   */
  saleStart: string | null;
  saleEnd: string;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** Last real calendar month to include: the current month (at the brewery) if `year` is the current year, else December. */
function periodEndYearMonth(year: number, now: Date): { y: number; m: number } {
  const [nowY, nowM] = currentBreweryMonth(now).split("-").map(Number);
  return year === nowY ? { y: year, m: nowM } : { y: year, m: 12 };
}

/** Trailing (up to) 12 real calendar months ending at `year`'s period end, ascending "YYYY-MM". Explicitly capped at 12. */
export function trailingMonths(year: number, now: Date = new Date()): string[] {
  const { y: endY, m: endM } = periodEndYearMonth(year, now);
  const months: string[] = [];
  let y = endY, m = endM;
  for (let i = 0; i < 12; i++) {
    months.unshift(`${y}-${pad(m)}`);
    m -= 1;
    if (m === 0) { m = 12; y -= 1; }
  }
  return months.slice(-12);
}

function rangeFromMonths(months: string[]): DateRange {
  const [firstY, firstM] = months[0].split("-").map(Number);
  const [lastY, lastM] = months[months.length - 1].split("-").map(Number);
  const nextY = lastM === 12 ? lastY + 1 : lastY;
  const nextM = lastM === 12 ? 1 : lastM + 1;
  return {
    startDateStr: `${firstY}-${pad(firstM)}-01`,
    start: `${firstY}-${pad(firstM)}-01T00:00:00Z`,
    endDateStr: `${lastY}-${pad(lastM)}-${pad(new Date(lastY, lastM, 0).getDate())}`,
    end: `${nextY}-${pad(nextM)}-01T00:00:00Z`,
    saleStart: dayStartUtc(`${firstY}-${pad(firstM)}-01`),
    saleEnd: dayStartUtc(`${nextY}-${pad(nextM)}-01`),
  };
}

// ── per-source fetches ──────────────────────────────────────────────────────

// Exported (alongside fetchInvoiceLines/fetchExpenses) so
// lib/finance/balances/providers/retainedEarnings.ts can reuse these exact
// per-source fetches for its own cumulative-through-periodEnd range, rather
// than re-deriving the pos/bank fetch + catalog prefill logic and risking
// drift from the P&L.
export async function fetchCoa(supabase: SupabaseClient): Promise<CoaRecord[]> {
  const data = await fetchAllRows<{
    id: string;
    parent_id: string | null;
    account_name: string;
    account_number: string | null;
    account_type: string;
    statement_section: string | null;
    excluded: boolean;
  }>(() =>
    supabase
      .from("chart_of_accounts")
      .select("id, parent_id, account_name, account_number, account_type, statement_section, excluded")
      .order("id", { ascending: true }),
  );
  return data.map((r) => ({
    id: r.id,
    parentId: r.parent_id,
    accountName: r.account_name,
    accountNumber: r.account_number,
    accountType: r.account_type,
    statementSection: r.statement_section ?? null,
    excluded: r.excluded,
  }));
}

/**
 * Whether a POS line's revenue is already carried by an invoice.
 *
 * An order linked to an invoice is recognised from its `invoice_line_items`,
 * always. The sync normally writes such an order ONLY there, but an order that
 * was synced as a plain sale before its invoice was linked keeps its
 * `pos_line_items`, and the P&L then counted the same sale from both tables.
 * This is a rule, not a heuristic: there is no case where both are revenue,
 * and it has no start date: a sale is counted once in the month it happened,
 * never corrected in a later one. (Invoice 000049, August 2026, was once
 * spared by a cutoff and reversed by manual entries dated 2026-10-01 instead;
 * those entries are now redundant and must go.)
 *
 * Pure, and exported for its test.
 */
export function isInvoiceBackedPosLine(order: { transaction_date: string; invoice_id: string | null }): boolean {
  return order.invoice_id !== null;
}

interface PosStatementRow {
  id: string;
  net_sales_cents: number | null;
  quantity: number | null;
  variation_name: string | null;
  chart_of_accounts_id: string | null;
  gl_manually_set: boolean | null;
  square_variation_id: string | null;
  square_orders: { transaction_date: string; invoice_id: string | null };
}

/**
 * Every sales line in the range, in one query (migration 20270108090000).
 * Paging re-joins and discards everything before each page, and the pages of a
 * from-inception read were enough to stall the whole database. Pages
 * only while the function is not there yet.
 */
async function fetchPosRows(supabase: SupabaseClient, range: DateRange): Promise<PosStatementRow[]> {
  const { data, error } = await supabase.rpc("pos_lines_for_statement", { p_end: range.saleEnd, p_start: range.saleStart });
  if (!error) return (data ?? []) as PosStatementRow[];
  if (!isMissingFunction(error)) throw new Error(error.message);

  return fetchAllRows<PosStatementRow>(() => {
    let q = supabase
      .from("pos_line_items")
      .select(`
        id, net_sales_cents, quantity, variation_name, chart_of_accounts_id, gl_manually_set, square_variation_id,
        square_orders!inner ( transaction_date, invoice_id )
      `)
      .lt("square_orders.transaction_date", range.saleEnd)
      .order("id", { ascending: true });
    if (range.saleStart) q = q.gte("square_orders.transaction_date", range.saleStart);
    return q;
  }, PAGE_SIZE, PAGE_CONCURRENCY);
}

export async function fetchPos(supabase: SupabaseClient, range: DateRange): Promise<PosLineRecord[]> {
  const fetched = await fetchPosRows(supabase, range);

  // Filtered here rather than in the query so the rule is one tested predicate.
  const rows = fetched.filter((r) => !isInvoiceBackedPosLine(r.square_orders));

  // Account-mapping prefill + category id, joined via square_catalog_variations
  // -> square_catalog_items (mirrors app/api/finance/transactions/route.ts).
  const variationIds = [...new Set(rows.map((r) => r.square_variation_id).filter((v): v is string => !!v))];
  const catalogLookup: Record<string, { chartOfAccountsId: string | null; categoryId: string | null; itemName: string | null }> = {};
  if (variationIds.length > 0) {
    const variations = await fetchAllRows<{
      square_variation_id: string;
      chart_of_accounts_id: string | null;
      square_catalog_items: { category_id: string | null; item_name: string | null } | { category_id: string | null; item_name: string | null }[] | null;
    }>(() =>
      supabase
        .from("square_catalog_variations")
        .select("square_variation_id, chart_of_accounts_id, square_catalog_items ( category_id, item_name )")
        .in("square_variation_id", variationIds)
        .order("square_variation_id", { ascending: true }),
    );
    for (const v of variations) {
      const item = Array.isArray(v.square_catalog_items) ? v.square_catalog_items[0] : v.square_catalog_items;
      catalogLookup[v.square_variation_id] = {
        chartOfAccountsId: v.chart_of_accounts_id,
        categoryId: item?.category_id ?? null,
        itemName: item?.item_name ?? null,
      };
    }
  }

  // Post-migration (20260625) pos_line_items excludes invoice-backed rows, and
  // isInvoiceBackedPosLine drops any that slip through, so invoiceId is always
  // null here; the lookup is kept so a surviving row would still resolve its
  // channel the same way invoice lines resolve theirs.
  const invoiceIds = [...new Set(rows.map((r) => r.square_orders.invoice_id).filter((v): v is string => !!v))];
  const exportChannelByInvoice: Record<string, string | null> = {};
  if (invoiceIds.length > 0) {
    const exportRows = await fetchAllRows<{ invoice_id: string | null; channel: string }>(() =>
      supabase
        .from("export_transactions")
        .select("invoice_id, channel")
        .in("invoice_id", invoiceIds)
        .order("id", { ascending: true }),
    );
    for (const e of exportRows) {
      if (e.invoice_id) exportChannelByInvoice[e.invoice_id] = e.channel;
    }
  }

  return rows.map((r) => {
    const catalog = r.square_variation_id ? catalogLookup[r.square_variation_id] : undefined;
    const itemName = catalog?.itemName ?? r.variation_name ?? "";
    const invoiceId = r.square_orders.invoice_id;
    return {
      id: r.id,
      netSalesCents: r.net_sales_cents ?? 0,
      // The brewery's calendar day, so the month a sale lands in is the month
      // it was rung up in (see DateRange.saleEnd).
      transactionDate: localDateString(r.square_orders.transaction_date),
      chartOfAccountsId: r.chart_of_accounts_id,
      glManuallySet: r.gl_manually_set ?? false,
      prefillChartOfAccountsId: catalog?.chartOfAccountsId ?? null,
      invoiceId,
      isEventPour: itemName.toLowerCase().includes("event pour"),
      exportChannel: invoiceId ? exportChannelByInvoice[invoiceId] ?? null : null,
      categoryId: catalog?.categoryId ?? null,
      variationName: r.variation_name,
      quantity: r.quantity ?? 0,
    };
  });
}

export async function fetchInvoiceLines(supabase: SupabaseClient, range: DateRange, cashOnly: boolean): Promise<InvoiceLineRecord[]> {
  const rows = await fetchAllRows<{
    id: string;
    total_cents: number | null;
    category: string | null;
    chart_of_accounts_id: string | null;
    invoices: {
      id: string;
      invoice_date: string;
      status: string;
      export_transactions: { channel: string; volume_bbl: number | null }[] | null;
      allocation_id: string | null;
      batch_allocations: { channel: string } | null;
    };
  }>(() => {
    let q = supabase
      .from("invoice_line_items")
      .select(`
        id, total_cents, category, chart_of_accounts_id,
        invoices!invoice_line_items_invoice_id_fkey!inner ( id, invoice_date, status, export_transactions ( channel, volume_bbl ), allocation_id, batch_allocations!invoices_allocation_id_fkey ( channel ) )
      `)
      .neq("invoices.status", "voided")
      .lte("invoices.invoice_date", range.endDateStr)
      .order("id", { ascending: true });
    if (range.startDateStr) q = q.gte("invoices.invoice_date", range.startDateStr);
    if (cashOnly) q = q.eq("invoices.status", "paid");
    return q;
  });

  // export_transactions links at the invoice level, not per line item, so an
  // invoice's total volume must be attributed exactly ONCE across that
  // invoice's lines -- otherwise a multi-volume-line invoice (e.g. a keg line
  // + a can line) has its BBL replicated onto every volume-bearing line,
  // overstating bblByMonth once aggregateRows sums across lines. Volume is
  // per-shipment, not per-GL-line, so there's no correct way to split it at
  // the fine account grain; instead we concentrate the invoice's full volume
  // onto a single representative volume-bearing line (the first one
  // encountered) and record 0 on the rest. Channel/month BBL totals are
  // still correct since channel is invoice-level and all of an invoice's
  // volume shares one channel -- only the per-account-row grain is coarser.
  const volumeAssignedInvoiceIds = new Set<string>();

  return rows.map((r) => {
    const exports = r.invoices.export_transactions ?? [];
    // Known limitation: when an invoice has multiple export_transactions of
    // different channels ("ambiguous"), this can't resolve a single channel
    // per line. Flag for validation once real data is available (see task
    // report).
    const channelSet = new Set(exports.map((e) => e.channel).filter((c) => EXPORT_CHANNELS.has(c)));
    let exportChannel = channelSet.size === 1 ? [...channelSet][0] : null;
    // Deposit invoices (and any other allocation-linked invoice with no
    // shipment record yet) have zero export_transactions rows -- fall back to
    // the channel of the invoice's linked batch_allocations, since that's the
    // only channel signal available for them. Gated on exports.length === 0
    // (not just exportChannel === null) so a genuinely ambiguous multi-channel
    // export invoice still surfaces as "unknown" rather than being silently
    // overwritten by the allocation's channel.
    if (exports.length === 0) {
      const allocationChannel = r.invoices.batch_allocations?.channel ?? null;
      if (allocationChannel && EXPORT_CHANNELS.has(allocationChannel)) exportChannel = allocationChannel;
    }
    const totalVolumeBbl = exports.reduce((s, e) => s + (e.volume_bbl ?? 0), 0);

    let volumeBbl: number | null = null;
    if (r.category && VOLUME_CATEGORIES.has(r.category)) {
      if (volumeAssignedInvoiceIds.has(r.invoices.id)) {
        volumeBbl = 0;
      } else {
        volumeBbl = totalVolumeBbl;
        volumeAssignedInvoiceIds.add(r.invoices.id);
      }
    }

    return {
      id: r.id,
      totalCents: r.total_cents ?? 0,
      category: r.category,
      invoiceDate: r.invoices.invoice_date,
      chartOfAccountsId: r.chart_of_accounts_id,
      exportChannel,
      volumeBbl,
    };
  });
}

/**
 * A PostgREST `.in()` filter travels in the request URL, and a uuid list of a
 * few hundred ids pushes it past Node's default ~16KB header limit -- undici
 * then rejects the whole request with a bare "fetch failed" before it leaves
 * the process (the P&L broke at ~400 expenses). Cap each request at this many
 * ids (~8KB of URL) and join the pages in JS.
 */
const IN_FILTER_CHUNK = 200;

/**
 * Batch-fetches expense_gl_splits for a set of expense ids (one .in() query
 * per IN_FILTER_CHUNK ids, not one per expense) and groups them by expense_id
 * for attachment onto ExpenseRecord.splitLines. Empty map -- no query at all
 * -- when ids is empty.
 */
async function fetchExpenseGlSplitsByExpenseId(
  supabase: SupabaseClient,
  expenseIds: string[],
): Promise<Map<string, NonNullable<ExpenseRecord["splitLines"]>>> {
  const byExpenseId = new Map<string, NonNullable<ExpenseRecord["splitLines"]>>();
  if (expenseIds.length === 0) return byExpenseId;

  const pages = await Promise.all(
    chunk(expenseIds, IN_FILTER_CHUNK).map((ids) =>
      fetchAllRows<{
        expense_id: string;
        chart_of_accounts_id: string;
        amount_cents: number;
        split_source: "payroll_auto" | "manual";
      }>(() =>
        supabase
          .from("expense_gl_splits")
          .select("expense_id, chart_of_accounts_id, amount_cents, split_source")
          .in("expense_id", ids)
          .order("id", { ascending: true }),
      ),
    ),
  );
  const rows = pages.flat();

  for (const r of rows) {
    const list = byExpenseId.get(r.expense_id) ?? [];
    list.push({ chartOfAccountsId: r.chart_of_accounts_id, amountCents: r.amount_cents, splitSource: r.split_source });
    byExpenseId.set(r.expense_id, list);
  }
  return byExpenseId;
}

/**
 * Batch-fetches each expense's matched pay period date range (via
 * payroll_period_expense_matches -> pay_periods), for attachment onto
 * ExpenseRecord.payrollPeriod. Two flat batched .in() queries joined in JS
 * (not a nested embed -- this codebase has been bitten before by FK-embed
 * joins breaking on non-canonical constraint names). Empty map when
 * expenseIds is empty or no expense in the set has a match.
 */
async function fetchPayrollPeriodsByExpenseId(
  supabase: SupabaseClient,
  expenseIds: string[],
): Promise<Map<string, { start: string; end: string }>> {
  const byExpenseId = new Map<string, { start: string; end: string }>();
  if (expenseIds.length === 0) return byExpenseId;

  const matchPages = await Promise.all(
    chunk(expenseIds, IN_FILTER_CHUNK).map((ids) =>
      fetchAllRows<{ expense_id: string; pay_period_id: string }>(() =>
        supabase
          .from("payroll_period_expense_matches")
          .select("expense_id, pay_period_id")
          .in("expense_id", ids)
          .order("expense_id", { ascending: true }),
      ),
    ),
  );
  const matchRows = matchPages.flat();
  if (matchRows.length === 0) return byExpenseId;

  const payPeriodIds = Array.from(new Set(matchRows.map((r) => r.pay_period_id)));
  const periodRows = await fetchAllRows<{ id: string; start_date: string; end_date: string }>(() =>
    supabase
      .from("pay_periods")
      .select("id, start_date, end_date")
      .in("id", payPeriodIds)
      .order("id", { ascending: true }),
  );
  const periodById = new Map(periodRows.map((p) => [p.id, { start: p.start_date, end: p.end_date }]));

  for (const m of matchRows) {
    const period = periodById.get(m.pay_period_id);
    if (period) byExpenseId.set(m.expense_id, period);
  }
  return byExpenseId;
}

/**
 * The day a cash-basis expense left the business.
 *
 * A card swipe or bank debit is CLEARED on its `accounting_date`. A Ramp bill
 * or reimbursement claim is not: it is incurred on `accounting_date` and paid
 * later, on `settled_at` -- so the cash-flow statement counts it in the month
 * it was PAID. The UTC day, the same boundary accruals.ts's open-bill A/P
 * uses, so a bill leaves A/P and reaches the cash-flow statement in one month.
 */
function cashDateOf(r: { accounting_date: string; settled_at: string | null }): string {
  return r.settled_at ? r.settled_at.slice(0, 10) : r.accounting_date;
}

interface ExpenseStatementRow {
  id: string;
  chart_of_accounts_id: string | null;
  amount_cents: number | null;
  accounting_date: string;
  settled_at: string | null;
  mapping_source: string | null;
  state: string | null;
}

const EXPENSE_STATEMENT_COLUMNS = "id, chart_of_accounts_id, amount_cents, accounting_date, settled_at, mapping_source, state";

export async function fetchExpenses(supabase: SupabaseClient, range: DateRange, cashOnly: boolean): Promise<ExpenseRecord[]> {
  const [windowed, servicePeriods] = await Promise.all([
    fetchAllRows<ExpenseStatementRow>(() => {
      let q = supabase
        .from("expenses")
        .select(EXPENSE_STATEMENT_COLUMNS)
        .order("id", { ascending: true });
      if (cashOnly) {
        // Windowed on the cash date (see cashDateOf): a bill issued in July and
        // paid in August belongs to August, and one issued before the window
        // but paid inside it must still be fetched.
        const incurred = ["settled_at.is.null", `accounting_date.lte.${range.endDateStr}`];
        const paid = [`settled_at.lt.${range.end}`];
        if (range.startDateStr) incurred.push(`accounting_date.gte.${range.startDateStr}`);
        if (range.start) paid.push(`settled_at.gte.${range.start}`);
        q = q.or(`and(${incurred.join(",")}),and(${paid.join(",")})`);
      } else {
        q = q.lte("accounting_date", range.endDateStr);
        if (range.startDateStr) q = q.gte("accounting_date", range.startDateStr);
      }
      return applyExpenseStatementFilters(q, cashOnly);
    }),
    fetchServicePeriodsByExpenseId(supabase),
  ]);

  // A bill dated BEFORE the window whose service period runs into it: an
  // annual premium paid last November is still being recognised this March,
  // and a fetch windowed on accounting_date would never see it. Accrual
  // statements only -- on the cash-flow statement a bill belongs to the one
  // month it was paid, which the window above already decides. A from-inception
  // range (retained earnings) has no lower bound and so nothing to carry in.
  let data = windowed;
  const windowStart = range.startDateStr;
  if (!cashOnly && windowStart) {
    const have = new Set(windowed.map((r) => r.id));
    const carriedIds = [...servicePeriods.entries()]
      .filter(([id, period]) => period.end >= windowStart && !have.has(id))
      .map(([id]) => id);
    if (carriedIds.length > 0) {
      const pages = await Promise.all(
        chunk(carriedIds, IN_FILTER_CHUNK).map((ids) =>
          fetchAllRows<ExpenseStatementRow>(() =>
            applyExpenseStatementFilters(
              supabase
                .from("expenses")
                .select(EXPENSE_STATEMENT_COLUMNS)
                .in("id", ids)
                .lt("accounting_date", windowStart)
                .order("id", { ascending: true }),
              false,
            ),
          ),
        ),
      );
      data = [...windowed, ...pages.flat()];
    }
  }

  const expenseIds = data.map((r) => r.id);
  const [splitsByExpenseId, payrollPeriodByExpenseId] = await Promise.all([
    fetchExpenseGlSplitsByExpenseId(supabase, expenseIds),
    fetchPayrollPeriodsByExpenseId(supabase, expenseIds),
  ]);

  return data.map((r) => {
    const servicePeriod = servicePeriods.get(r.id);
    return {
      id: r.id,
      chartOfAccountsId: r.chart_of_accounts_id,
      amountCents: r.amount_cents ?? 0,
      accountingDate: cashOnly ? cashDateOf(r) : r.accounting_date,
      mappingSource: (r.mapping_source ?? "unmapped") as ExpenseRecord["mappingSource"],
      splitLines: splitsByExpenseId.get(r.id),
      payrollPeriod: payrollPeriodByExpenseId.get(r.id) ?? null,
      // Spread over the months covered on the accrual statements; on the
      // cash-flow statement the money left in one go, so it stays in the month
      // it was paid -- on its own row either way (see ExpenseRecord).
      servicePeriod: servicePeriod ? { ...servicePeriod, recognise: cashOnly ? ("whenPaid" as const) : ("spread" as const) } : null,
    };
  });
}

export async function fetchBank(supabase: SupabaseClient, range: DateRange, statement: StatementKind): Promise<BankLedgerRecord[]> {
  // The standing rules an operator made about whole feeds and individual
  // counterparties. Read once per fetch rather than threaded in as an argument,
  // so no caller of this long-standing signature has to change. While the rule
  // table is empty -- and it is, until someone uses the GL Mapping screen -- the
  // pair below reduces to exactly the predicate that was here before.
  const inclusion = await loadBankLedgerInclusion(supabase);

  const data = await fetchAllRows<{
    id: string;
    chart_of_accounts_id: string | null;
    amount_cents: number | null;
    transaction_date: string;
    mapping_source: string | null;
  } & InclusionFacts>(() => {
    // bank_ledger rows are settled bank-account movement by definition --
    // there is no separate "cleared" concept to filter on for cash_flow mode.
    //
    // include_in_gl separates an accounting fact from a bank line that was
    // merely imported. The table carries more than one source now: Plaid's Chase
    // rows exist so a Square transfer can be recognised from the receiving side,
    // and they are written false. Ramp's rows default true and are unaffected,
    // so this predicate changes nothing that was reported before it existed.
    // inclusion.applyTo widens it to a feed an operator has since switched on.
    let q = inclusion.applyTo(
      supabase
        .from("bank_ledger")
        .select(`id, chart_of_accounts_id, amount_cents, transaction_date, mapping_source, ${INCLUSION_COLUMNS}`)
        .lte("transaction_date", range.endDateStr)
        .order("id", { ascending: true }),
    );
    if (range.startDateStr) q = q.gte("transaction_date", range.startDateStr);

    // bank_ledger mixes true P&L movement (interest_income) with rows that
    // never belong on the P&L/cash-flow statement -- internal_transfer,
    // bill_settlement, card_settlement, deposit, unclassified (20260725
    // migration's affects_pl flag). Including those in pl/cash_flow
    // double-counts the expense they settle and pollutes income with
    // transfers (C2, Task 15 final review). balance_sheet's cumulative cash
    // balance legitimately needs every row that moved the bank balance,
    // transfers/settlements included -- deliberately left unfiltered here;
    // that BS bank treatment is a separate open item, not addressed by this fix.
    if (statement === "pl" || statement === "cash_flow") {
      q = q.eq("affects_pl", true);
    }
    return q;
  });
  // The counterparty half of the rules -- "leave the transfers between our own
  // accounts out" -- is applied here rather than in the query, because a
  // counterparty name is prose and PostgREST filter syntax is not.
  return data.filter((r) => inclusion.allows(r)).map((r) => ({
    id: r.id,
    chartOfAccountsId: r.chart_of_accounts_id,
    amountCents: r.amount_cents ?? 0,
    transactionDate: r.transaction_date,
    mappingSource: (r.mapping_source ?? "unmapped") as BankLedgerRecord["mappingSource"],
  }));
}

/** A refund's line detail, when the app issued it and knows what came off what. */
interface RefundLineJoin {
  id: string;
  amount_cents: number | null;
  invoice_line_items: { chart_of_accounts_id: string | null } | null;
}

/**
 * Refunds, exploded to their line detail where it exists.
 *
 * A refund with no `refund_lines` posts as one row against the single
 * contra-revenue account `syncRefunds` pinned on it. That is right for a $6
 * taproom refund and for any refund someone issued in the Square dashboard,
 * because Square hands back a bare dollar amount with no line attribution.
 *
 * A refund the app issued DOES know, and posting it as one lump would be wrong:
 * an invoice credit spanning packaging fees, excise and materials would show
 * revenue leaving three accounts and returning to a fourth. Excise especially —
 * that is a pass-through liability, and netting it against revenue misstates
 * both. So those explode to one row per credited line, each carrying the
 * account already mapped on the ORIGINAL invoice line. No new mapping rules, and
 * a later remap of the invoice line carries its credits with it.
 *
 * The exploded rows' ids are `refund_lines` ids, not `square_refunds` ids.
 */
export async function fetchRefunds(supabase: SupabaseClient, range: DateRange): Promise<RefundRecord[]> {
  const data = await fetchAllRows<{
    id: string;
    chart_of_accounts_id: string | null;
    amount_cents: number | null;
    refunded_at: string;
    refund_lines: RefundLineJoin[] | null;
  }>(() => {
    let q = supabase
      .from("square_refunds")
      .select(
        "id, chart_of_accounts_id, amount_cents, refunded_at, refund_lines(id, amount_cents, invoice_line_items(chart_of_accounts_id))",
      )
      .eq("status", "COMPLETED")
      .lt("refunded_at", range.saleEnd)
      .order("id", { ascending: true });
    if (range.saleStart) q = q.gte("refunded_at", range.saleStart);
    return q;
  });

  const out: RefundRecord[] = [];
  for (const r of data) {
    const lines = r.refund_lines ?? [];
    if (lines.length === 0) {
      out.push({
        id: r.id,
        chartOfAccountsId: r.chart_of_accounts_id,
        amountCents: r.amount_cents ?? 0,
        refundedAt: localDateString(r.refunded_at),
      });
      continue;
    }
    for (const line of lines) {
      out.push({
        id: line.id,
        // Falls back to the refund's contra account only when the invoice line
        // it came off is itself unmapped — the credit is then unmapped for the
        // same reason the sale was, which is the honest reading.
        chartOfAccountsId: line.invoice_line_items?.chart_of_accounts_id ?? r.chart_of_accounts_id,
        amountCents: line.amount_cents ?? 0,
        refundedAt: localDateString(r.refunded_at),
      });
    }
  }
  return out;
}

/**
 * manual_entries rows filtered to entry_kind = 'flow' (the taproom net-sales
 * plugs), unbounded (proration against the window happens downstream,
 * per-month, in buildFinancials.ts's injectManualNetSales -- this is a small,
 * hand-maintained table, not worth a range filter). entry_kind = 'as_of'
 * (balance-sheet) rows are deliberately excluded here -- see manual_entries'
 * schema (Task 1 migration) for the entry_kind split.
 */
const CHANNELS: ReadonlySet<string> = new Set(["taproom", "events", "contract_brewing", "distribution", "wholesale"]);
function isChannel(v: string | null): v is Exclude<Channel, "unknown"> {
  return v != null && CHANNELS.has(v);
}

export async function fetchManualNetSalesEntries(supabase: SupabaseClient): Promise<ManualNetSalesEntryRecord[]> {
  const rows = await fetchAllRows<{
    id: string;
    start_date: string;
    end_date: string;
    amount_cents: number | null;
    chart_of_accounts_id: string;
    channel: string | null;
  }>(() =>
    supabase
      .from("manual_entries")
      .select("id, start_date, end_date, amount_cents, chart_of_accounts_id, channel")
      .eq("entry_kind", "flow")
      .order("id", { ascending: true }),
  );
  return rows.map((r) => ({
    id: r.id,
    startDate: r.start_date,
    endDate: r.end_date,
    amountCents: r.amount_cents ?? 0,
    chartOfAccountsId: r.chart_of_accounts_id,
    channel: isChannel(r.channel) ? r.channel : null,
  }));
}

/**
 * Reuses lib/finance/invoiceSalesReport.ts's exciseCoverage rather than
 * reinventing the TPB-liable-shipments-missing-excise computation. Exported
 * so buildFinancials.ts's balance_sheet branch (which no longer calls
 * fetchFinancialsSources at all -- it reads lib/finance/balances/
 * snapshot.ts's fetchBalances + the provider registry instead) can still
 * populate this dataQuality tile the same way pl/cash_flow do below.
 */
export async function fetchExciseCoverage(supabase: SupabaseClient, year: number): Promise<{ shipmentsMissingExcise: number }> {
  const report = await buildInvoiceSalesReport(supabase, year);
  return { shipmentsMissingExcise: report.exciseCoverage.missingDetailTxns };
}

// ── entry point ──────────────────────────────────────────────────────────

/**
 * pl / cash_flow only -- balance_sheet reads through
 * lib/finance/balances/snapshot.ts's fetchBalances + the provider registry
 * instead (buildFinancials.ts's balance_sheet branch never calls this
 * function). Always the trailing (up to) 12 real calendar months; no more
 * single-canonical-month collapse branch.
 */
export async function fetchFinancialsSources(params: { statement: StatementKind; year: number }): Promise<FinancialsSourcesResult> {
  const { statement, year } = params;
  const now = new Date();
  const supabase = createSupabaseAdminClient();
  const cashOnly = statement === "cash_flow";

  const months = trailingMonths(year, now);
  const range = rangeFromMonths(months);

  const [coa, pos, invoiceLines, expenses, bank, refunds, exciseCoverage, manualNetSalesEntries] = await Promise.all([
    fetchCoa(supabase),
    fetchPos(supabase, range),
    fetchInvoiceLines(supabase, range, cashOnly),
    fetchExpenses(supabase, range, cashOnly),
    fetchBank(supabase, range, statement),
    fetchRefunds(supabase, range),
    fetchExciseCoverage(supabase, year),
    fetchManualNetSalesEntries(supabase),
  ]);

  // Depreciation and inventory relief inputs, P&L only — see the result type.
  // The live month is the brewery's current month, the same clock
  // trailingMonths uses — never the runtime's UTC month, which rolls over at
  // 8pm Eastern and left the just-ended month with no value for a few hours.
  const liveMonth = currentBreweryMonth(now);
  // Cost of beer sold waits for the value series: beer brewed before the first
  // tracked month was expensed when bought and must not be costed again.
  const [depreciationStates, inventoryValueSeries, exciseExpenseByMonth] = statement === "pl"
    ? await Promise.all([
        fetchDepreciationState(supabase, coa),
        fetchInventoryValueSeries(supabase, months, liveMonth),
        fetchExciseExpenseByMonth(supabase, months[months.length - 1]),
      ])
    : [[], [], {}];
  const costOfBeerSold = statement === "pl"
    ? await fetchCostOfBeerSoldByMonth(supabase, months, firstTrackedMonth(inventoryValueSeries))
    : {};
  const squareFeeSeries = await fetchSquareFeeSeries(supabase, months);
  const giftCardDiscountSeries = statement === "pl" ? await fetchGiftCardDiscountSeries(supabase, months) : null;

  return {
    coa,
    pos,
    invoiceLines,
    expenses,
    bank,
    refunds,
    months,
    exciseCoverage,
    manualNetSalesEntries,
    depreciationStates,
    inventoryValueSeries,
    costOfBeerSold,
    squareFeeSeries,
    giftCardDiscountSeries,
    exciseExpenseByMonth,
  };
}
