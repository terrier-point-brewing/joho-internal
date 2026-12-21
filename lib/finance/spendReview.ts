/**
 * The Review queue (Finance > Transactions > Review): every Ramp row that is
 * waiting on a decision, sorted by what the decision is.
 *
 *   needs a category — Ramp has no QuickBooks category on it. Each comes with
 *                      a suggested account where there is one, and with the
 *                      reason it cannot be coded from here where it cannot.
 *   ready to send    — coded, and Ramp has not been told it is reviewed.
 *   on its way       — marked reviewed; waiting for Ramp's next push.
 *   bills to push    — coded bills. Ramp takes no "ready" flag for a bill, so
 *                      these are pushed from Ramp.
 *   open bills       — entered and not paid. Approving and paying is Ramp's.
 *
 * It adds no fact of its own: every row is an `expenses` row and every bucket
 * is a reading of columns the sync already keeps. That is what lets the Home
 * checklist, this queue and the Expenses grid agree about what is outstanding.
 */
import type { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { fetchAllRows } from "@/lib/supabase/paginate";
import { buildSuggester, type CodedHistoryRow, type CodingSuggestion } from "./codingSuggestions";
import { codeExpenseInRamp, pickRampAccount, rampCodingBlocker, type CodeResult, type RampGlAccountRow } from "./rampCoding";
import { countUnassignedLines } from "./unassignedLines";
import { countUnreviewedDuplicates } from "./duplicateReview";

type AdminClient = ReturnType<typeof createSupabaseAdminClient>;

/** `app` = this app already books the row to an account; Ramp just has not been told. */
export type ReviewSuggestionTier = "app" | CodingSuggestion["tier"];

export interface ReviewSuggestion {
  chart_of_accounts_id: string;
  tier:                 ReviewSuggestionTier;
  reason:               string;
}

export interface ReviewRow {
  id:                   string;
  kind:                 "card" | "bill" | "reimbursement";
  merchant_name:        string | null;
  memo:                 string | null;
  amount_cents:         number;
  accounting_date:      string | null;
  card_holder_name:     string | null;
  state:                string | null;
  qb_sync_status:       string | null;
  chart_of_accounts_id: string | null;
  /** Why this row cannot be coded from here; null when it can. */
  blocker:              string | null;
  suggestion:           ReviewSuggestion | null;
  /** Why the suggested account cannot be sent to Ramp (no matching category); null when it can. */
  suggestionProblem:    string | null;
}

export interface OpenBill {
  bill_id:         string;
  merchant_name:   string | null;
  amount_cents:    number;
  accounting_date: string | null;
  lines:           number;
}

export interface SpendReview {
  needsCategory: ReviewRow[];
  readyToSend:   ReviewRow[];
  /** Marked reviewed in Ramp and waiting for its next push to QuickBooks. */
  onItsWay:      number;
  /** Coded bills not yet in QuickBooks, counted as bills rather than lines. */
  billsToPush:   number;
  openBills:     OpenBill[];
  /** The other queues that live under Review, as counts. */
  duplicates:    number;
  bankLines:     number;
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
  qb_sync_status:        string | null;
  external_account_id:   string | null;
  chart_of_accounts_id:  string | null;
}

const REVIEW_COLUMNS =
  "id, ramp_object, source_transaction_id, merchant_name, memo, amount_cents, accounting_date, card_holder_name, state, qb_sync_status, external_account_id, chart_of_accounts_id";

const CODED_KINDS = ["card", "bill", "reimbursement"];
const OUTSIDE_QUICKBOOKS = ["NOT_SYNC_READY", "NOT_SYNCED", "SYNC_READY"];

/**
 * A suggestion a caller may act on without a person looking at it first: the
 * account this app already books the row to, or a strong guess on a card
 * transaction. A strong guess on a bill line was wrong one time in ten when
 * replayed (see codingSuggestions.ts), so it stays a prefill.
 */
export function isTrusted(row: Pick<ReviewRow, "kind" | "blocker" | "suggestion" | "suggestionProblem">): boolean {
  if (row.blocker || row.suggestionProblem || !row.suggestion) return false;
  return row.suggestion.tier === "app" || (row.suggestion.tier === "strong" && row.kind === "card");
}

/** Oldest first: the row holding up the earliest month is the one to do first. */
function byDate(a: { accounting_date: string | null }, b: { accounting_date: string | null }): number {
  return (a.accounting_date ?? "9999").localeCompare(b.accounting_date ?? "9999");
}

/**
 * Sort the rows into the queue's buckets. Pure: `rows` is every Ramp row not
 * yet in QuickBooks, `history` every Ramp row that already has an account.
 */
export function buildSpendReview(
  rows: ReviewSourceRow[],
  history: CodedHistoryRow[],
  accountNumberById: Map<string, string | null>,
  rampAccounts: RampGlAccountRow[],
): Pick<SpendReview, "needsCategory" | "readyToSend" | "onItsWay" | "billsToPush" | "openBills"> {
  const suggest = buildSuggester(history);

  const toRow = (r: ReviewSourceRow): ReviewRow => {
    const kind = (r.ramp_object ?? "card") as ReviewRow["kind"];
    let suggestion: ReviewSuggestion | null = null;
    if (!r.external_account_id) {
      suggestion = r.chart_of_accounts_id
        ? { chart_of_accounts_id: r.chart_of_accounts_id, tier: "app", reason: "Already booked to this account here; Ramp has not been told." }
        : suggest(r);
    }
    let suggestionProblem: string | null = null;
    if (suggestion) {
      const picked = pickRampAccount(accountNumberById.get(suggestion.chart_of_accounts_id) ?? null, rampAccounts);
      if ("problem" in picked) suggestionProblem = picked.problem;
    }
    return {
      id: r.id, kind, merchant_name: r.merchant_name, memo: r.memo, amount_cents: r.amount_cents,
      accounting_date: r.accounting_date, card_holder_name: r.card_holder_name, state: r.state,
      qb_sync_status: r.qb_sync_status, chart_of_accounts_id: r.chart_of_accounts_id,
      blocker: rampCodingBlocker({ source: "ramp", ramp_object: r.ramp_object, state: r.state, qb_sync_status: r.qb_sync_status }),
      suggestion, suggestionProblem,
    };
  };

  const live = rows.filter((r) => CODED_KINDS.includes(r.ramp_object ?? "card"));
  // A card charge that has not cleared cannot be coded or sent yet.
  const settled = live.filter((r) => !((r.ramp_object ?? "card") === "card" && r.state === "PENDING"));

  const needsCategory = settled.filter((r) => !r.external_account_id).map(toRow).sort(byDate);
  const readyToSend = settled
    .filter((r) => r.external_account_id && r.qb_sync_status === "NOT_SYNC_READY" && r.ramp_object !== "bill")
    .map(toRow).sort(byDate);
  const onItsWay = settled.filter((r) => r.qb_sync_status === "SYNC_READY").length;

  const billIdOf = (r: ReviewSourceRow) => r.source_transaction_id.slice(0, Math.max(0, r.source_transaction_id.lastIndexOf(":"))) || r.source_transaction_id;
  const billLines = live.filter((r) => r.ramp_object === "bill");
  const billsToPush = new Set(
    billLines.filter((r) => r.external_account_id && r.qb_sync_status === "NOT_SYNCED").map(billIdOf),
  ).size;

  const open = new Map<string, OpenBill>();
  for (const r of billLines.filter((b) => b.state === "OPEN")) {
    const id = billIdOf(r);
    const bill = open.get(id) ?? { bill_id: id, merchant_name: r.merchant_name, amount_cents: 0, accounting_date: r.accounting_date, lines: 0 };
    bill.amount_cents += r.amount_cents;
    bill.lines += 1;
    open.set(id, bill);
  }

  return { needsCategory, readyToSend, onItsWay, billsToPush, openBills: [...open.values()].sort(byDate) };
}

/**
 * Every OPEN bill, whatever its QuickBooks state: a bill can be in QuickBooks
 * and still unpaid, and "open bills" means unpaid.
 */
async function loadRows(supabase: AdminClient): Promise<ReviewSourceRow[]> {
  const [outside, openBills] = await Promise.all([
    fetchAllRows<ReviewSourceRow>(() =>
      supabase.from("expenses").select(REVIEW_COLUMNS)
        .eq("source", "ramp").is("excluded_at", null)
        .in("qb_sync_status", OUTSIDE_QUICKBOOKS)
        .order("id", { ascending: true })),
    fetchAllRows<ReviewSourceRow>(() =>
      supabase.from("expenses").select(REVIEW_COLUMNS)
        .eq("source", "ramp").is("excluded_at", null)
        .eq("ramp_object", "bill").eq("state", "OPEN")
        .order("id", { ascending: true })),
  ]);
  return [...new Map([...outside, ...openBills].map((r) => [r.id, r])).values()];
}

export async function loadSpendReview(supabase: AdminClient): Promise<SpendReview> {
  const [rows, history, coa, rampAccounts, unassigned, duplicates] = await Promise.all([
    loadRows(supabase),
    fetchAllRows<CodedHistoryRow>(() =>
      supabase.from("expenses").select("merchant_name, memo, chart_of_accounts_id")
        .eq("source", "ramp").is("excluded_at", null)
        .in("ramp_object", CODED_KINDS)
        .not("chart_of_accounts_id", "is", null)
        .not("external_account_id", "is", null)
        .order("id", { ascending: true })),
    supabase.from("chart_of_accounts").select("id, account_number"),
    supabase.from("ramp_gl_accounts").select("ramp_id, external_id, code, name, is_active, field_ramp_id, field_external_id"),
    // Every date: this is the whole backlog, not one month's.
    countUnassignedLines(supabase, "9999-12-31"),
    countUnreviewedDuplicates(supabase, "9999-12-31"),
  ]);
  if (coa.error) throw new Error(`Load chart of accounts failed: ${coa.error.message}`);
  if (rampAccounts.error) throw new Error(`Load Ramp categories failed: ${rampAccounts.error.message}`);

  const accountNumberById = new Map(((coa.data ?? []) as { id: string; account_number: string | null }[]).map((a) => [a.id, a.account_number]));
  return {
    ...buildSpendReview(rows, history, accountNumberById, (rampAccounts.data ?? []) as RampGlAccountRow[]),
    duplicates,
    bankLines: unassigned.bankLines,
  };
}

export interface CodeSuggestedResult {
  coded:  number;
  failed: { expense_id: string; merchant_name: string | null; error: string }[];
}

/**
 * Send every trusted suggestion to Ramp: rows this app already books to an
 * account, and card transactions whose vendor history is unambiguous. One at a time, so a
 * row Ramp refuses costs that row and is reported with its reason.
 */
export async function codeTrustedSuggestions(supabase: AdminClient): Promise<CodeSuggestedResult> {
  const review = await loadSpendReview(supabase);
  const result: CodeSuggestedResult = { coded: 0, failed: [] };
  for (const row of review.needsCategory.filter(isTrusted)) {
    let outcome: CodeResult;
    try {
      outcome = await codeExpenseInRamp(supabase, row.id, row.suggestion!.chart_of_accounts_id);
    } catch (err) {
      outcome = { ok: false, expense_id: row.id, status: 502, error: err instanceof Error ? err.message : String(err) };
    }
    if (outcome.ok) result.coded++;
    else result.failed.push({ expense_id: row.id, merchant_name: row.merchant_name, error: outcome.error });
  }
  return result;
}
