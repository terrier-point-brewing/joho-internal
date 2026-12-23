/**
 * Lines that moved money and have no account — what a close must not sign over.
 *
 * ── The gap this closes ──────────────────────────────────────────────────────
 * November 2026 showed a balancing difference of −$6,720.49, and $6,690.00 of it
 * was one rent bill. Ramp had paid it out of the wallet, so the cash account
 * fell; nobody had picked a category for it in Ramp, so the account rule had
 * nothing to match and the bill reached no statement. A Chase check for
 * $1,738.00 did the same from the other feed: a check carries no payee name, so
 * no counterparty rule can classify it. Nothing on the close page mentioned
 * either. The only symptom was a difference somebody had to take apart by hand.
 *
 * A line with no account is cash that left (or arrived) with no other side. It
 * is always a balancing difference of exactly its own amount, so it is counted
 * here and the close refuses over it (periodClose.ts), the same way it refuses
 * over an unanswered duplicate.
 *
 * ── What counts ──────────────────────────────────────────────────────────────
 * An expense: no account, no split lines, not matched to a payroll run (those
 * are coded by the payroll journal, not by an account on the row), not set
 * aside, and not accepted as unmapped by a person.
 *
 * A bank line: still "unclassified", or classified as something that needs an
 * account (flowTypes.ts) and carrying neither an account nor split lines — and
 * again not accepted by a person. Only lines in a feed that is switched on for
 * the books (bankLedgerInclusion.ts): a feed nobody reads cannot unbalance them.
 *
 * "Accepted as unmapped" is the existing answer on both transaction screens.
 * It stays an answer here — this asks for a decision, not for a particular one.
 *
 * ── Dated in the month OR EARLIER ────────────────────────────────────────────
 * The same reach as countUnreviewedDuplicates, for the same reason: retained
 * earnings is cumulative, so a line left without an account in June is still
 * missing from October's figure.
 */
import type { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { fetchAllRows } from "@/lib/supabase/paginate";
import { chunk } from "@/lib/utils/chunk";
import { applyExpenseStatementFilters } from "@/lib/finance/financials/expenseFilters";
import { loadBankLedgerInclusion, INCLUSION_COLUMNS, type InclusionFacts } from "@/lib/finance/bankLedgerInclusion";
import { FLOW_TYPES, bankLineNeedsAnAccount } from "@/lib/finance/flowTypes";

export { bankLineNeedsAnAccount };

type AdminClient = ReturnType<typeof createSupabaseAdminClient>;

/** A `.in()` id list long enough to pass ~16KB of URL fails as a bare "fetch failed". */
const IN_FILTER_CHUNK = 200;

export interface UnassignedLines {
  expenses: number;
  bankLines: number;
}

export const NO_UNASSIGNED_LINES: UnassignedLines = { expenses: 0, bankLines: 0 };

export function totalUnassigned(lines: UnassignedLines | null | undefined): number {
  return (lines?.expenses ?? 0) + (lines?.bankLines ?? 0);
}

/** Flow types whose rows can be unassigned at all: "unclassified", plus every one that takes an account. */
const CANDIDATE_FLOWS = ["unclassified", ...FLOW_TYPES.filter((f) => f.needsAccount).map((f) => f.key)];

/** Which of `ids` appear in `column` of `table`. */
export async function idsPresentIn(supabase: AdminClient, table: string, column: string, ids: string[]): Promise<Set<string>> {
  const present = new Set<string>();
  for (const part of chunk(ids, IN_FILTER_CHUNK)) {
    const { data, error } = await supabase.from(table).select(column).in(column, part);
    if (error) throw new Error(error.message);
    for (const row of (data ?? []) as unknown as Record<string, string>[]) present.add(row[column]);
  }
  return present;
}

async function countUnassignedExpenses(supabase: AdminClient, periodEnd: string): Promise<number> {
  const rows = await fetchAllRows<{ id: string }>(() =>
    applyExpenseStatementFilters(
      supabase
        .from("expenses")
        .select("id")
        .is("chart_of_accounts_id", null)
        .eq("unmapped_accepted", false)
        .lte("accounting_date", periodEnd)
        .order("id", { ascending: true }),
      false,
    ),
  );
  if (rows.length === 0) return 0;

  const ids = rows.map((r) => r.id);
  const [split, payroll] = await Promise.all([
    idsPresentIn(supabase, "expense_gl_splits", "expense_id", ids),
    idsPresentIn(supabase, "payroll_period_expense_matches", "expense_id", ids),
  ]);
  return ids.filter((id) => !split.has(id) && !payroll.has(id)).length;
}

async function countUnassignedBankLines(supabase: AdminClient, periodEnd: string): Promise<number> {
  const inclusion = await loadBankLedgerInclusion(supabase);
  const rows = await fetchAllRows<{ id: string; flow_type: string | null } & InclusionFacts>(() =>
    inclusion.applyTo(
      supabase
        .from("bank_ledger")
        .select(`id, flow_type, ${INCLUSION_COLUMNS}`)
        .is("chart_of_accounts_id", null)
        .eq("unmapped_accepted", false)
        .in("flow_type", CANDIDATE_FLOWS)
        .lte("transaction_date", periodEnd)
        .order("id", { ascending: true }),
    ),
  );
  const counted = rows.filter((r) => inclusion.allows(r));
  if (counted.length === 0) return 0;

  const split = await idsPresentIn(supabase, "bank_ledger_gl_splits", "bank_ledger_id", counted.map((r) => r.id));
  return counted.filter((r) => bankLineNeedsAnAccount({ flow_type: r.flow_type, has_account: false, has_splits: split.has(r.id) })).length;
}

/** How many lines dated in `periodEnd`'s month or earlier a close would be signing over with no account. */
export async function countUnassignedLines(supabase: AdminClient, periodEnd: string): Promise<UnassignedLines> {
  const [expenses, bankLines] = await Promise.all([
    countUnassignedExpenses(supabase, periodEnd),
    countUnassignedBankLines(supabase, periodEnd),
  ]);
  return { expenses, bankLines };
}
