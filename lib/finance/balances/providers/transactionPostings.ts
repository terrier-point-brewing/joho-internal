// The general-purpose provider: sums sign-normalized amounts from
// pos_line_items, invoice_line_items, expenses and bank_ledger rows
// DIRECTLY tagged to a balance-sheet account's chart_of_accounts_id -- plus the
// two split tables, where a single expense or bank line was divided across
// several accounts and the allocation IS the tagging (no
// catalog-prefill fallback -- that's a P&L-page convenience, not a posted
// GL fact), dated on or before periodEnd. Reuses normalizeSignedCents (the
// exact function the consolidated-financials aggregation path uses) so this
// provider cannot drift from it.

import { saleCutoffUtc } from "@/lib/utils/datetime";
import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAllRows } from "@/lib/supabase/paginate";
import { normalizeSignedCents } from "@/lib/finance/financials/normalizeSign";
import { coaSection } from "@/lib/finance/financials/aggregateRows";
import { applyExpenseStatementFilters } from "@/lib/finance/financials/expenseFilters";
import { loadBankLedgerInclusion, INCLUSION_COLUMNS } from "@/lib/finance/bankLedgerInclusion";
import type { BankLedgerInclusion, InclusionFacts } from "@/lib/finance/bankLedgerInclusion";
import type { CoaRecord } from "@/lib/finance/financials/aggregateRows";
import { sumManualFlowEntries } from "./manualFlowEntries";
import { isMissingFunction } from "@/lib/supabase/missingFunction";
import { registerProvider, sharedRead } from "../registry";
import type { BalanceContext, BalanceProvider } from "../registry";

/** Exclusive upper bound: the first instant after periodEnd's calendar day, UTC -- for the one source (pos_line_items, via square_orders.transaction_date) keyed by a timestamp rather than a plain date. */
function exclusiveEnd(periodEnd: string): string {
  // The brewery's midnight, not UTC's: see saleCutoffUtc.
  return saleCutoffUtc(periodEnd);
}

/** account_type/statement_section lookup for `coaId`, shaped for coaSection(). Null if the account row can't be found (nothing to compute a section against). */
async function fetchCoaRecord(supabase: SupabaseClient, coaId: string): Promise<CoaRecord | null> {
  const { data, error } = await supabase
    .from("chart_of_accounts")
    .select("id, parent_id, account_name, account_number, account_type, statement_section")
    .eq("id", coaId)
    .maybeSingle();
  if (error || !data) return null;
  const row = data as {
    id: string;
    parent_id: string | null;
    account_name: string;
    account_number: string | null;
    account_type: string;
    statement_section: string | null;
  };
  return {
    id: row.id,
    parentId: row.parent_id,
    accountName: row.account_name,
    accountNumber: row.account_number,
    accountType: row.account_type,
    statementSection: row.statement_section,
  };
}

/** Per account: the magnitude of every sales line coded straight to it, and how many there are. */
type PosByAccount = Map<string, { absCents: number; lines: number }>;

/**
 * Sales lines for EVERY account before periodEnd, summed by the database in one
 * read (migration 20270110090000), or null while that function is not there.
 *
 * The per-account select this replaces was ordered by id, which walks the
 * whole of pos_line_items, and a recalculation ran it once per account on this
 * provider -- about thirty passes over the largest table in the books, four at
 * a time. That, not any one query, is what timed closes out.
 */
async function fetchPosByAccount(supabase: SupabaseClient, periodEnd: string): Promise<PosByAccount | null> {
  const { data, error } = await supabase.rpc("pos_net_sales_by_account", { p_end: exclusiveEnd(periodEnd) });
  if (error) {
    if (isMissingFunction(error)) return null;
    throw new Error(error.message);
  }
  const byAccount: PosByAccount = new Map();
  for (const row of (data ?? []) as { chart_of_accounts_id: string; abs_cents: number | null; lines: number | null }[]) {
    byAccount.set(row.chart_of_accounts_id, { absCents: Number(row.abs_cents ?? 0), lines: Number(row.lines ?? 0) });
  }
  return byAccount;
}

async function sumPos(ctx: BalanceContext, section: string): Promise<{ sum: number; count: number }> {
  const { supabase, coaId, periodEnd } = ctx;
  const byAccount = await sharedRead(ctx, `transactionPostings:posByAccount:${periodEnd}`, () =>
    fetchPosByAccount(supabase, periodEnd),
  );
  if (byAccount) {
    const own = byAccount.get(coaId);
    if (!own) return { sum: 0, count: 0 };
    // normalizeSignedCents signs a "pos" line by its magnitude, so the sum of
    // the lines is the summed magnitude signed once.
    return { sum: normalizeSignedCents(own.absCents, section, "pos"), count: own.lines };
  }

  // The function is not in the database yet: the read it replaces.
  const rows = await fetchAllRows<{ net_sales_cents: number | null }>(() =>
    supabase
      .from("pos_line_items")
      .select("net_sales_cents, square_orders!inner ( transaction_date )")
      .eq("chart_of_accounts_id", coaId)
      .lt("square_orders.transaction_date", exclusiveEnd(periodEnd))
      .order("id", { ascending: true }),
  );
  const sum = rows.reduce((s, r) => s + normalizeSignedCents(r.net_sales_cents ?? 0, section, "pos"), 0);
  return { sum, count: rows.length };
}
async function sumInvoiceLines(supabase: SupabaseClient, coaId: string, periodEnd: string, section: string): Promise<{ sum: number; count: number }> {
  // invoice_line_items carries no date column of its own -- invoice_date
  // lives on the joined invoices row (mirrors fetchSources.ts's
  // fetchInvoiceLines / accruals.ts's taxAccrual invoice-tax join).
  //
  // The voided filter is NOT optional and NOT defensive. Every one of GL 2430's
  // five lines sits on a voided invoice, totalling 645,948 -- without this the
  // provider invents $6,459.48 of Contract Brewing Deposits liability that the
  // pre-PR-B pipeline never reported. Mirrors fetchSources.ts's own
  // `.neq("invoices.status", "voided")`.
  const rows = await fetchAllRows<{ total_cents: number | null }>(() =>
    supabase
      .from("invoice_line_items")
      .select("total_cents, invoices!invoice_line_items_invoice_id_fkey!inner ( invoice_date, status )")
      .eq("chart_of_accounts_id", coaId)
      .neq("invoices.status", "voided")
      .lte("invoices.invoice_date", periodEnd)
      .order("id", { ascending: true }),
  );
  const sum = rows.reduce((s, r) => s + normalizeSignedCents(r.total_cents ?? 0, section, "invoice"), 0);
  return { sum, count: rows.length };
}

async function sumExpenses(supabase: SupabaseClient, coaId: string, periodEnd: string, section: string): Promise<{ sum: number; count: number }> {
  // applyExpenseStatementFilters is what keeps DECLINED cards and
  // manually-excluded rows off the statements (fetchSources.ts:404 applies it
  // to the very same table). Omitting it here would let this provider count
  // money the P&L deliberately ignores. cashOnly=false: the balance sheet is
  // accrual-basis, matching fetchSources' non-cash-flow modes.
  const rows = await fetchAllRows<{ id: string; amount_cents: number | null }>(() =>
    applyExpenseStatementFilters(
      supabase
        .from("expenses")
        .select("id, amount_cents")
        .eq("chart_of_accounts_id", coaId)
        .lte("accounting_date", periodEnd)
        .order("id", { ascending: true }),
      false,
    ),
  );
  if (rows.length === 0) return { sum: 0, count: 0 };

  // PRECEDENCE: when an expense has split lines, the splits REPLACE its own
  // chart_of_accounts_id -- they do not add to it. aggregateRows.ts encodes this
  // as `row.splitLines?.length ? splitLines : [{ coaId: row.chartOfAccountsId }]`.
  //
  // Counting both double-counts real money. The parent's account is NOT cleared
  // when splits are created: app/api/finance/expenses/[id]/splits/route.ts
  // updates only `mapping_source`, and resolveExpenseMapping preserves the
  // existing chart_of_accounts_id on every later sync -- deliberately, so a
  // re-sync cannot re-code a parent whose real coding now lives in its splits.
  // So a $10,000 expense coded to 1310 and then split 1310/$3,000 + 6100/$7,000
  // would move 1310 by $13,000 without this exclusion.
  const splitParents = await fetchAllRows<{ expense_id: string }>(() =>
    supabase
      .from("expense_gl_splits")
      .select("expense_id")
      .in("expense_id", rows.map((r) => r.id))
      .order("id", { ascending: true }),
  );
  const hasSplits = new Set(splitParents.map((r) => r.expense_id));
  const own = rows.filter((r) => !hasSplits.has(r.id));

  const sum = own.reduce((s, r) => s + normalizeSignedCents(r.amount_cents ?? 0, section, "expense"), 0);
  return { sum, count: own.length };
}

/**
 * expense_gl_splits — an expense divided across several GL accounts.
 *
 * THIS IS NOT AN OPTIONAL EXTRA SOURCE. When an expense is split, the real GL
 * assignment lives on its split rows, and an account funded only by splits reads
 * $0 without this. (An earlier version of this comment claimed the parent's own
 * `chart_of_accounts_id` is NULL by design. It is not -- see the precedence note
 * in sumExpenses, which is why that function must exclude split parents.)
 *
 * Two accounts are in exactly that position, and both were reported as blank
 * before this function existed:
 *   * GL 1310 Security Deposits Paid — 2 splits, the account's ENTIRE balance.
 *   * GL 2310 Undistributed Tips — 17 splits carrying the payout side that
 *     settles the liability against tipAccrual's collections.
 *
 * `fetchSources.ts:408` expands splits for the same reason. The state/excluded
 * predicates are spelled out here rather than reusing applyExpenseStatementFilters
 * because they must target the EMBEDDED parent (`expenses.state`), which that
 * helper cannot express.
 */
async function sumExpenseSplits(supabase: SupabaseClient, coaId: string, periodEnd: string, section: string): Promise<{ sum: number; count: number }> {
  const rows = await fetchAllRows<{ amount_cents: number | null }>(() =>
    supabase
      .from("expense_gl_splits")
      .select("amount_cents, expenses!inner ( accounting_date, state, excluded_at )")
      .eq("chart_of_accounts_id", coaId)
      .lte("expenses.accounting_date", periodEnd)
      .or("state.is.null,state.neq.DECLINED", { referencedTable: "expenses" })
      .is("expenses.excluded_at", null)
      .order("id", { ascending: true }),
  );
  const sum = rows.reduce((s, r) => s + normalizeSignedCents(r.amount_cents ?? 0, section, "expense"), 0);
  return { sum, count: rows.length };
}

/**
 * square_refunds. The pre-PR-B pipeline fed these into the same aggregation as
 * everything else (fetchSources.ts:472), so omitting them here would drop the
 * entire refund side of any account they post to. Status and date filters
 * mirror that fetch exactly; `refunded_at` is a timestamp, hence exclusiveEnd.
 */
async function sumRefunds(supabase: SupabaseClient, coaId: string, periodEnd: string, section: string): Promise<{ sum: number; count: number }> {
  const rows = await fetchAllRows<{ amount_cents: number | null }>(() =>
    supabase
      .from("square_refunds")
      .select("amount_cents")
      .eq("chart_of_accounts_id", coaId)
      .eq("status", "COMPLETED")
      .lt("refunded_at", exclusiveEnd(periodEnd))
      .order("id", { ascending: true }),
  );
  const sum = rows.reduce((s, r) => s + normalizeSignedCents(r.amount_cents ?? 0, section, "refund"), 0);
  return { sum, count: rows.length };
}

/**
 * bank_ledger carries more than one source. `include_in_gl` is what says
 * whether a row is an accounting fact or merely an imported bank line.
 *
 * Ramp's rows default to true and are unaffected. Plaid's Chase rows are
 * imported false, because they exist only so a Square transfer can be recognised
 * from the receiving side (lib/finance/balances/bankTransactions.ts) and letting
 * them into this sum would change the reported balance of every account they
 * touch, across up to two years of imported history. Whether they ever should is
 * a deliberate decision with a switch waiting for it; this predicate is the
 * switch being off.
 *
 * That switch now exists (lib/finance/bankLedgerInclusion.ts) and is what
 * `inclusion` carries: a standing rule an operator made about a whole feed or a
 * single counterparty, which overrides the row's own flag. Until someone makes
 * one, applyTo() emits the same `.eq("include_in_gl", true)` this had before and
 * allows() accepts every row it returns, so the figure is unchanged.
 */
async function sumBank(supabase: SupabaseClient, coaId: string, periodEnd: string, section: string, inclusion: BankLedgerInclusion): Promise<{ sum: number; count: number }> {
  const rows = await fetchAllRows<{ id: string; amount_cents: number | null } & InclusionFacts>(() =>
    inclusion.applyTo(
      supabase
        .from("bank_ledger")
        .select(`id, amount_cents, ${INCLUSION_COLUMNS}`)
        .eq("chart_of_accounts_id", coaId)
        .lte("transaction_date", periodEnd)
        .order("id", { ascending: true }),
    ),
  );
  const counted = rows.filter((r) => inclusion.allows(r));
  if (counted.length === 0) return { sum: 0, count: 0 };

  // PRECEDENCE: when a bank line has split lines, they REPLACE its own account
  // rather than adding to it -- the same rule sumExpenses applies to a split
  // expense, and the reason is the same: counting both double-counts real money.
  //
  // The split route clears `chart_of_accounts_id` on the parent, so today this
  // filter has nothing to remove and is belt to that braces. It is here anyway
  // because the invariant belongs to the READER: a row that acquires both an
  // account and an allocation -- by a hand-written repair, a restored backup, a
  // future writer -- must be counted once, and which half wins must not depend
  // on who wrote the row.
  const splitParents = await fetchAllRows<{ bank_ledger_id: string }>(() =>
    supabase
      .from("bank_ledger_gl_splits")
      .select("bank_ledger_id")
      .in("bank_ledger_id", counted.map((r) => r.id))
      .order("id", { ascending: true }),
  );
  const hasSplits = new Set(splitParents.map((r) => r.bank_ledger_id));
  const own = counted.filter((r) => !hasSplits.has(r.id));

  const sum = own.reduce((s, r) => s + normalizeSignedCents(r.amount_cents ?? 0, section, "bank"), 0);
  return { sum, count: own.length };
}

/**
 * bank_ledger_gl_splits — one bank line divided across several balance-sheet
 * accounts, which is the only way a single wire that bought four classes of
 * asset can be recorded as four classes of asset.
 *
 * THIS IS NOT AN OPTIONAL EXTRA SOURCE, for the reason sumExpenseSplits says
 * about its own table: when a line is split, the real GL assignment lives on the
 * split rows and the parent's account is cleared, so an account funded only by
 * an allocation reads $0 without this.
 *
 * ── Why the parents are re-fetched instead of joined ─────────────────────────
 * The date bound and the operator's inclusion rules are both properties of the
 * PARENT, and only some of that is expressible in PostgREST. `inclusion.applyTo`
 * builds predicates over bank_ledger's own columns and `allows()` finishes the
 * job in TS over a counterparty name -- neither can be aimed at an embedded
 * resource. So the allocation rows name their parents, the parents are put
 * through the very same gate `sumBank` uses, and a split whose parent that gate
 * rejects contributes nothing. Splitting a line cannot smuggle it past a feed
 * that is switched off.
 *
 * Each line is sign-normalized exactly as the parent would be (`"bank"`), which
 * is what makes an allocation of a $400,625 outflow read as $400,625 of assets
 * rather than as negative cash.
 */
async function sumBankSplits(supabase: SupabaseClient, coaId: string, periodEnd: string, section: string, inclusion: BankLedgerInclusion): Promise<{ sum: number; count: number }> {
  const splits = await fetchAllRows<{ bank_ledger_id: string; amount_cents: number | null }>(() =>
    supabase
      .from("bank_ledger_gl_splits")
      .select("bank_ledger_id, amount_cents")
      .eq("chart_of_accounts_id", coaId)
      .order("id", { ascending: true }),
  );
  if (splits.length === 0) return { sum: 0, count: 0 };

  const parents = await fetchAllRows<{ id: string } & InclusionFacts>(() =>
    inclusion.applyTo(
      supabase
        .from("bank_ledger")
        .select(`id, ${INCLUSION_COLUMNS}`)
        .in("id", [...new Set(splits.map((s) => s.bank_ledger_id))])
        .lte("transaction_date", periodEnd)
        .order("id", { ascending: true }),
    ),
  );
  const eligible = new Set(parents.filter((p) => inclusion.allows(p)).map((p) => p.id));

  const counted = splits.filter((s) => eligible.has(s.bank_ledger_id));
  const sum = counted.reduce((s, r) => s + normalizeSignedCents(r.amount_cents ?? 0, section, "bank"), 0);
  return { sum, count: counted.length };
}

/**
 * manual_entries of kind "flow" -- a movement somebody typed rather than one a
 * feed delivered.
 *
 * ── Why postings counts these and the manual method does not ─────────────────
 * The two methods differ in what they LISTEN to, and this is the line between
 * them. Transaction postings accepts every movement into the account, whoever
 * recorded it, and never chases anybody for one. Manual entry ignores the feeds
 * entirely, takes the operator's stated balance as the whole answer, and raises
 * a month-end task until they give it. Picking a method is therefore picking
 * which of those two arrangements the account is on -- not picking which tables
 * happen to get read.
 *
 * ── Only "flow", never "balance" ─────────────────────────────────────────────
 * A flow entry is a movement over a date range: it ADDS, exactly like an expense
 * or a bank line, and composes with them. A balance entry states the account's
 * POSITION at a month end -- it is not a movement, and adding a position to a
 * running total of movements would count everything the position already
 * contains a second time. That is the manual method's input, and it stays there.
 *
 * ── Prorated the same way the P&L prorates it ────────────────────────────────
 * The proration itself lives in ./manualFlowEntries.ts, shared with
 * `manualCorrections` -- the provider that counts the same entries on accounts
 * this one is not a step of. Two implementations of "what is a hand-typed
 * movement worth by this month end" would be two answers that can disagree.
 */

export const transactionPostings: BalanceProvider = {
  key: "transactionPostings",
  label: "Transaction postings",
  kind: "derived",
  // Counts hand-typed movements alongside the feeds -- see sumManualFlowEntries
  // in the Promise.all below.
  readsManualFlow: true,
  async compute(ctx: BalanceContext): Promise<number | null> {
    const { supabase, coaId, periodEnd } = ctx;

    const coa = await fetchCoaRecord(supabase, coaId);
    if (!coa) return null;
    const section = coaSection(coa);

    const inclusion = await loadBankLedgerInclusion(supabase);

    const [pos, invoiceLines, expenses, splits, bank, bankSplits, refunds, manual] = await Promise.all([
      sumPos(ctx, section),
      sumInvoiceLines(supabase, coaId, periodEnd, section),
      sumExpenses(supabase, coaId, periodEnd, section),
      sumExpenseSplits(supabase, coaId, periodEnd, section),
      sumBank(supabase, coaId, periodEnd, section, inclusion),
      sumBankSplits(supabase, coaId, periodEnd, section, inclusion),
      sumRefunds(supabase, coaId, periodEnd, section),
      sumManualFlowEntries(supabase, coaId, periodEnd),
    ]);

    const totalRows =
      pos.count + invoiceLines.count + expenses.count + splits.count
      + bank.count + bankSplits.count + refunds.count + manual.count;
    if (totalRows === 0) return null;

    return pos.sum + invoiceLines.sum + expenses.sum + splits.sum
      + bank.sum + bankSplits.sum + refunds.sum + manual.sum;
  },
};

registerProvider(transactionPostings);
