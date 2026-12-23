/**
 * The Review queue (Finance > Transactions > Review): every Ramp row that is
 * waiting on a decision, sorted by what the decision is.
 *
 *   needs an account     — no account on it. Each comes with a suggested
 *                          account where the vendor's history offers one.
 *   picked automatically — given an account by the import because the vendor
 *                          has only ever gone to one. Listed so a person can
 *                          look them over and change any that are wrong.
 *   open bills           — entered and not paid. Approving and paying is Ramp's.
 *
 * ── Accounts are picked here, not in Ramp ────────────────────────────────────
 * Ramp's category list was QuickBooks' chart, handed over by its connection to
 * QuickBooks. That connection was switched off on 2026-12-23 (QuickBooks now
 * gets each month as one uploaded journal, lib/finance/quickbooksClose.ts), and
 * with it Ramp stopped reporting a category on card charges and reimbursements
 * and stopped accepting one from outside. So the account is chosen in this app
 * and kept on the row (lib/finance/appCoding.ts); nothing is written to Ramp.
 *
 * It adds no fact of its own: every row is an `expenses` row and every bucket
 * is a reading of columns the row already has. That is what lets the Home
 * checklist, this queue and the Expenses grid agree about what is outstanding.
 */
import type { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { fetchAllRows } from "@/lib/supabase/paginate";
import { buildSuggester, type CodedHistoryRow, type CodingSuggestion } from "./codingSuggestions";
import { codeExpenseInApp, type CodeResult } from "./appCoding";
import { countUnassignedLines, idsPresentIn } from "./unassignedLines";
import { countUnreviewedDuplicates } from "./duplicateReview";

type AdminClient = ReturnType<typeof createSupabaseAdminClient>;

export interface ReviewRow {
  id:                   string;
  kind:                 "card" | "bill" | "reimbursement";
  merchant_name:        string | null;
  memo:                 string | null;
  amount_cents:         number;
  accounting_date:      string | null;
  card_holder_name:     string | null;
  state:                string | null;
  chart_of_accounts_id: string | null;
  suggestion:           CodingSuggestion | null;
  /** Why the import picked this row's account; null when a person or a rule did. */
  auto_coded_reason:    string | null;
}

export interface OpenBill {
  bill_id:         string;
  merchant_name:   string | null;
  amount_cents:    number;
  accounting_date: string | null;
  lines:           number;
}

export interface SpendReview {
  needsAccount:        ReviewRow[];
  pickedAutomatically: ReviewRow[];
  openBills:           OpenBill[];
  /** The other queues that live under Review, as counts. */
  duplicates:          number;
  bankLines:           number;
}

export interface ReviewSourceRow {
  id:                    string;
  ramp_object:           string | null;
  source_transaction_id: string;
  merchant_name:         string | null;
  memo:                  string | null;
  amount_cents:          number;
  accounting_date:       string | null;
  card_holder_name:      string | null;
  state:                 string | null;
  chart_of_accounts_id:  string | null;
  unmapped_accepted:     boolean;
  auto_coded_at:         string | null;
  auto_coded_reason:     string | null;
}

const REVIEW_COLUMNS =
  "id, ramp_object, source_transaction_id, merchant_name, memo, amount_cents, accounting_date, card_holder_name, state, chart_of_accounts_id, unmapped_accepted, auto_coded_at, auto_coded_reason";

const CODED_KINDS = ["card", "bill", "reimbursement"];

/** How long an automatic pick stays listed for a look. Long enough to span a month-end close. */
export const AUTO_PICK_REVIEW_DAYS = 45;

/**
 * A suggestion the import may act on without a person looking at it first: a
 * strong guess on a card charge. A strong guess on a bill line was wrong one
 * time in ten when replayed (see codingSuggestions.ts), so it stays a prefill.
 */
export function isTrusted(row: Pick<ReviewRow, "kind" | "suggestion">): boolean {
  return row.suggestion?.tier === "strong" && row.kind === "card";
}

/** Oldest first: the row holding up the earliest month is the one to do first. */
function byDate(a: { accounting_date: string | null }, b: { accounting_date: string | null }): number {
  return (a.accounting_date ?? "9999").localeCompare(b.accounting_date ?? "9999");
}

/**
 * Sort the rows into the queue's buckets. Pure: `rows` is every Ramp row with
 * no account, picked automatically of late, or on an open bill; `history` is
 * every Ramp row that already has an account; `split` holds the ids of rows
 * whose account is carried by split lines instead.
 */
export function buildSpendReview(
  rows: ReviewSourceRow[],
  history: CodedHistoryRow[],
  split: Set<string> = new Set(),
): Pick<SpendReview, "needsAccount" | "pickedAutomatically" | "openBills"> {
  const suggest = buildSuggester(history);

  const toRow = (r: ReviewSourceRow): ReviewRow => ({
    id: r.id, kind: (r.ramp_object ?? "card") as ReviewRow["kind"], merchant_name: r.merchant_name, memo: r.memo,
    amount_cents: r.amount_cents, accounting_date: r.accounting_date, card_holder_name: r.card_holder_name, state: r.state,
    chart_of_accounts_id: r.chart_of_accounts_id,
    suggestion: r.chart_of_accounts_id ? null : suggest(r),
    auto_coded_reason: r.auto_coded_at ? r.auto_coded_reason : null,
  });

  const live = rows.filter((r) => CODED_KINDS.includes(r.ramp_object ?? "card"));
  // A card charge that has not cleared can still change or vanish.
  const settled = live.filter((r) => !((r.ramp_object ?? "card") === "card" && r.state === "PENDING"));

  const needsAccount = settled
    .filter((r) => !r.chart_of_accounts_id && !r.unmapped_accepted && !split.has(r.id))
    .map(toRow).sort(byDate);
  // Newest first: the ones nobody has looked at yet are the latest.
  const pickedAutomatically = live.filter((r) => r.auto_coded_at && r.chart_of_accounts_id).map(toRow).sort((a, b) => byDate(b, a));

  const billIdOf = (r: ReviewSourceRow) => r.source_transaction_id.slice(0, Math.max(0, r.source_transaction_id.lastIndexOf(":"))) || r.source_transaction_id;
  const open = new Map<string, OpenBill>();
  for (const r of live.filter((b) => b.ramp_object === "bill" && b.state === "OPEN")) {
    const id = billIdOf(r);
    const bill = open.get(id) ?? { bill_id: id, merchant_name: r.merchant_name, amount_cents: 0, accounting_date: r.accounting_date, lines: 0 };
    bill.amount_cents += r.amount_cents;
    bill.lines += 1;
    open.set(id, bill);
  }

  return { needsAccount, pickedAutomatically, openBills: [...open.values()].sort(byDate) };
}

async function loadRows(supabase: AdminClient, now: Date): Promise<ReviewSourceRow[]> {
  const since = new Date(now.getTime() - AUTO_PICK_REVIEW_DAYS * 86_400_000).toISOString();
  const base = () => supabase.from("expenses").select(REVIEW_COLUMNS).eq("source", "ramp").is("excluded_at", null);
  const [noAccount, autoPicked, openBills] = await Promise.all([
    fetchAllRows<ReviewSourceRow>(() => base().is("chart_of_accounts_id", null).eq("unmapped_accepted", false).order("id", { ascending: true })),
    fetchAllRows<ReviewSourceRow>(() => base().gte("auto_coded_at", since).order("id", { ascending: true })),
    fetchAllRows<ReviewSourceRow>(() => base().eq("ramp_object", "bill").eq("state", "OPEN").order("id", { ascending: true })),
  ]);
  return [...new Map([...noAccount, ...autoPicked, ...openBills].map((r) => [r.id, r])).values()];
}

/** Every Ramp row that has an account: what a guess about the next one rests on. */
async function loadHistory(supabase: AdminClient): Promise<CodedHistoryRow[]> {
  return fetchAllRows<CodedHistoryRow>(() =>
    supabase.from("expenses").select("merchant_name, memo, chart_of_accounts_id")
      .eq("source", "ramp").is("excluded_at", null)
      .in("ramp_object", CODED_KINDS)
      .not("chart_of_accounts_id", "is", null)
      .order("id", { ascending: true }));
}

async function loadQueue(supabase: AdminClient, now: Date) {
  const [rows, history] = await Promise.all([loadRows(supabase, now), loadHistory(supabase)]);
  const noAccount = rows.filter((r) => !r.chart_of_accounts_id).map((r) => r.id);
  const split = noAccount.length > 0 ? await idsPresentIn(supabase, "expense_gl_splits", "expense_id", noAccount) : new Set<string>();
  return buildSpendReview(rows, history, split);
}

export async function loadSpendReview(supabase: AdminClient, now: Date = new Date()): Promise<SpendReview> {
  const [queue, unassigned, duplicates] = await Promise.all([
    loadQueue(supabase, now),
    // Every date: this is the whole backlog, not one month's.
    countUnassignedLines(supabase, "9999-12-31"),
    countUnreviewedDuplicates(supabase, "9999-12-31"),
  ]);
  return { ...queue, duplicates, bankLines: unassigned.bankLines };
}

export interface CodeSuggestedResult {
  coded:  number;
  failed: { expense_id: string; merchant_name: string | null; error: string }[];
}

/**
 * Give every trusted suggestion its account: card charges whose vendor history
 * is unambiguous. Each is marked as picked automatically, with the reason, so
 * it shows in the queue for a look. One at a time, so a row that is refused (a
 * closed month) costs that row and is reported with its reason.
 *
 * Run by the Ramp import after new rows land, and by the button on the queue.
 */
export async function codeTrustedSuggestions(supabase: AdminClient, now: Date = new Date()): Promise<CodeSuggestedResult> {
  const queue = await loadQueue(supabase, now);
  const result: CodeSuggestedResult = { coded: 0, failed: [] };
  for (const row of queue.needsAccount.filter(isTrusted)) {
    let outcome: CodeResult;
    try {
      outcome = await codeExpenseInApp(supabase, row.id, row.suggestion!.chart_of_accounts_id, { autoReason: row.suggestion!.reason });
    } catch (err) {
      outcome = { ok: false, expense_id: row.id, status: 500, error: err instanceof Error ? err.message : String(err) };
    }
    if (outcome.ok) result.coded++;
    else result.failed.push({ expense_id: row.id, merchant_name: row.merchant_name, error: outcome.error });
  }
  return result;
}
