/**
 * One place that pulls every Ramp money-movement object for a window and lands it
 * in the ledger: card txns + bills + operating-expense bank debits → `expenses`
 * (one syncExpenseRecords call so GL + counterparty rules resolve together); all
 * other bank lines + Business-Account transfers (card statement payments) →
 * `bank_ledger`. Reused by the on-demand route, the daily cron, and the
 * webhook re-sync.
 */
import { getRampTransactions, getRampBills, getRampTransfers, getRampStatements, getRampReimbursements, normalizeCounterparty, billInWindow } from "@/lib/ramp";
import { rampTxnToExpenseRecord, rampBillToExpenseRecords, rampReimbursementToExpenseRecord, syncExpenseRecords, refreshBillSettlement } from "./rampExpenses";
import { partitionBankLines, syncBankLedger, buildBillTotals, selectPrunableExpenseIds, setAsideReason, linkedOwnAccounts, type PruneCandidate, type FlowType } from "./bankLedger";
import { readRampBankFeed } from "./rampBankFeed";
import { setAsideArchivedBills, type ArchivedBillsResult } from "./rampArchivedBills";
import { classifyTransfers, transferToLedgerRecord } from "./transferLedger";
import { matchAllPendingPeriods } from "./payrollMatching";
import { syncRampGlAccounts } from "./rampGlAccounts";
import { codeTrustedSuggestions } from "./spendReview";
import type { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { chunk } from "@/lib/utils/chunk";

// How far back to look for a bill a Withdrawal might be settling. Deliberately
// independent of the caller's own from/to window (the daily cron looks back 45
// days, the webhook resync only 2) so a bill-vs-payment match is stable
// regardless of which sync path runs — a narrower window must never regress an
// already-excluded settlement back into a live, double-counted expense.
const BILL_MATCH_LOOKBACK_DAYS = 120;

export async function syncAllRamp(supabase: ReturnType<typeof createSupabaseAdminClient>, from?: string, to?: string) {
  // Bills are fetched UNWINDOWED and narrowed here, which costs nothing extra:
  // the list endpoint ignores date filters, so getRampBills pages every bill
  // either way and total bill volume is a couple of dozen records.
  //
  // What it buys is the settlement half of accounts payable. A bill is incurred
  // in one month and paid in another, routinely outside the caller's window, and
  // its payment is the event that takes it OUT of what this business owes. Only
  // `bills` -- the windowed subset -- reaches the expense upsert and the
  // bill-vs-bank matching below, so nothing about which rows exist or how bank
  // lines classify changes; the full set is used solely to refresh the
  // settlement state of bills already stored.
  //
  // The bank feed is the one read allowed to fail: Ramp serves it only while an
  // accounting connection is active, and when that went away it took bills,
  // cards and reimbursements down with it (2026-12-23). See rampBankFeed.ts.
  const [txns, allBills, transfers, statements, reimbursements] = await Promise.all([
    getRampTransactions(from, to), getRampBills(),
    getRampTransfers(from, to), getRampStatements(), getRampReimbursements(from, to),
  ]);
  const bills = allBills.filter((b) => billInWindow(b, from, to));
  const feed = await readRampBankFeed(supabase, transfers.map((t) => t.id), from, to);
  if (!feed.ok) console.error("[rampSync] bank feed not imported", { error: feed.error });
  else if (feed.held.length > 0) {
    console.warn("[rampSync] bank lines held back as copies of stored ones", { ids: feed.held.map((l) => l.id) });
  }
  const bankLines = feed.ok ? feed.lines : [];
  // Stored deposits as well as this window's: a transfer out can be the only
  // line in a two-day window.
  const { data: deposits, error: depositErr } = await supabase
    .from("bank_ledger").select("description, source_account_name")
    .eq("source", "ramp").eq("description", "Deposit");
  if (depositErr) throw new Error(`Load wallet deposits failed: ${depositErr.message}`);
  const ownAccounts = new Set([
    ...(feed.ok ? feed.accounts : []).map((a) => normalizeCounterparty(a.name)),
    ...linkedOwnAccounts([...(deposits ?? []), ...bankLines]),
  ]);

  const cutoff = new Date();
  cutoff.setUTCDate(cutoff.getUTCDate() - BILL_MATCH_LOOKBACK_DAYS);
  const { data: histBillRows, error: histBillErr } = await supabase
    .from("expenses")
    .select("source_transaction_id, amount_cents, merchant_name")
    .eq("source", "ramp").eq("ramp_object", "bill")
    // A bill set aside is not the expense, so a payment matched to it would
    // leave the cost recorded nowhere.
    .is("excluded_at", null)
    .gte("accounting_date", cutoff.toISOString().slice(0, 10));
  if (histBillErr) throw new Error(`Load bill totals failed: ${histBillErr.message}`);
  const billTotals = buildBillTotals([...(histBillRows ?? []), ...bills.flatMap(rampBillToExpenseRecords)]);

  const { expenseRecords, ledgerRecords } = partitionBankLines(bankLines, ownAccounts, billTotals);

  // Business-Account transfers (card statement autopayments) → ledger, reconciled
  // against statement charges. Non-P&L: their card charges are already booked.
  const transferRecords = classifyTransfers(transfers, statements)
    .map(({ transfer, flow_type }) => transferToLedgerRecord(transfer, flow_type));

  // Reimbursement CLAIMS join the expense records, and the Chase payout that
  // settles them is a bank line the Plaid feed owns -- see
  // rampReimbursementToExpenseRecord for why the claim is the expense and the
  // payout is not, and for the double count that follows if the payout is left
  // classified as an expense of its own.
  const records = [
    ...txns.map(rampTxnToExpenseRecord),
    ...bills.flatMap(rampBillToExpenseRecords),
    ...reimbursements.map(rampReimbursementToExpenseRecord),
    ...expenseRecords,
  ];
  const expenses = await syncExpenseRecords(supabase, records);
  const bank = await syncBankLedger(supabase, [...ledgerRecords, ...transferRecords]);
  // After the upsert, not before: a line that moved from expenses to the ledger
  // is absent from `records`, so its stale expenses row can only go away here.
  // Best-effort: prune failures must never fail an otherwise-successful sync
  // (e.g. `excluded_at` from a not-yet-applied migration would 42703 here and
  // must not take down every Ramp sync path with it).
  let pruned: { deleted: number; skipped: string[]; setAside: string[]; error?: string };
  try {
    pruned = await pruneReclassifiedBankExpenses(supabase, ledgerRecords);
  } catch (err) {
    pruned = { deleted: 0, skipped: [], setAside: [], error: err instanceof Error ? err.message : String(err) };
  }

  // A sync is the event that can supply a payroll debit a period has been
  // waiting for: the Gusto report is uploaded on pay day and the charges clear
  // a day or two later, so the charge is almost always the second of the two to
  // arrive. Matching here is what lets an operator upload, lock, and never come
  // back — the charges self-code when they land. Best-effort for the same
  // reason as the prune above: payroll matching must never take down an
  // otherwise-successful sync.
  let payrollMatched: { periodsMatched: number; charges: number; errors: string[] };
  try {
    payrollMatched = await matchAllPendingPeriods(supabase);
  } catch (err) {
    payrollMatched = { periodsMatched: 0, charges: 0, errors: [err instanceof Error ? err.message : String(err)] };
  }

  // After the upsert, so a bill that arrived in THIS window is already stored
  // and gets its settlement written by the same pass as every older one.
  // Best-effort like the two above: accounts payable going a day stale is a far
  // smaller failure than losing a day of card and bank movements to it.
  let billsSettled: { refreshed: number; error?: string };
  try {
    billsSettled = await refreshBillSettlement(supabase, allBills);
  } catch (err) {
    billsSettled = { refreshed: 0, error: err instanceof Error ? err.message : String(err) };
  }

  // After the refresh, so a bill Ramp now lists as paid is never looked up.
  let billsArchived: ArchivedBillsResult;
  try {
    billsArchived = await setAsideArchivedBills(supabase, allBills.map((b) => b.id));
  } catch (err) {
    billsArchived = { setAside: [], inClosedMonth: [], errors: [err instanceof Error ? err.message : String(err)] };
  }

  // Ramp's category list, so a category can be looked up by account number
  // when a row is coded from here. Best-effort like the three above, and last:
  // nothing in this sync reads it, so it must never cost a day of movements.
  let glAccounts: { synced: number; error?: string };
  try {
    glAccounts = await syncRampGlAccounts(supabase);
  } catch (err) {
    glAccounts = { synced: 0, error: err instanceof Error ? err.message : String(err) };
  }

  // Card charges from a vendor that has only ever gone to one account get that
  // account now, marked as picked automatically for the Review queue. Last and
  // best-effort: a guess must never cost a day of movements.
  let autoCoded: { coded: number; failed: number; error?: string };
  try {
    const picked = await codeTrustedSuggestions(supabase);
    autoCoded = { coded: picked.coded, failed: picked.failed.length };
  } catch (err) {
    autoCoded = { coded: 0, failed: 0, error: err instanceof Error ? err.message : String(err) };
  }

  return {
    ...expenses,
    /** Why no bank lines came in, or null. Read back from cron_runs by the ramp-import alert. */
    bankFeedError: feed.ok ? null : feed.error,
    bankLinesHeld: feed.ok ? feed.held.length : 0,
    bank, pruned, payrollMatched, billsSettled, billsArchived, glAccounts, autoCoded,
  };
}

/**
 * Delete `expenses` rows for bank lines that now classify as non-expense ledger
 * flows. syncExpenseRecords only upserts what it is handed and never prunes, so
 * a line that used to be an operating_expense and is now (say) a bill_settlement
 * would otherwise persist forever as a phantom second expense -- the Duke Energy
 * double-count. Rows carrying manual work are never deleted: a split, a payroll
 * match or an existing exclusion is skipped untouched, and a row somebody coded
 * by hand is set aside (excluded, with a reason) so the coding survives without
 * double-counting the money. See selectPrunableExpenseIds for why that is the
 * resolution. This is best-effort housekeeping -- callers should catch failures
 * rather than let a prune error fail the sync it follows.
 */
export async function pruneReclassifiedBankExpenses(
  supabase: ReturnType<typeof createSupabaseAdminClient>,
  /** The lines that moved to the ledger. flow_type is carried so an exclusion can say what reclassified it. */
  ledgerLines: { source_transaction_id: string; flow_type: FlowType }[],
): Promise<{ deleted: number; skipped: string[]; setAside: string[] }> {
  let deleted = 0;
  const skipped:  string[] = [];
  const setAside: string[] = [];
  const flowBySourceId = new Map(ledgerLines.map((l) => [l.source_transaction_id, l.flow_type]));

  for (const ids of chunk(ledgerLines.map((l) => l.source_transaction_id), 500)) {
    const { data: candidates, error: candErr } = await supabase
      .from("expenses")
      .select("id, source_transaction_id, excluded_at, mapping_source, unmapped_accepted")
      .eq("source", "ramp").eq("ramp_object", "bank")
      .in("source_transaction_id", ids);
    if (candErr) throw new Error(`Load reclassified bank expenses failed: ${candErr.message}`);
    if (!candidates || candidates.length === 0) continue;

    const candidateIds = candidates.map((c) => c.id as string);
    const [{ data: splitRows, error: splitErr }, { data: payrollMatchRows, error: payrollErr }] = await Promise.all([
      supabase.from("expense_gl_splits").select("expense_id").in("expense_id", candidateIds),
      supabase.from("payroll_period_expense_matches").select("expense_id").in("expense_id", candidateIds),
    ]);
    if (splitErr) throw new Error(`Load splits for reclassified bank expenses failed: ${splitErr.message}`);
    if (payrollErr) throw new Error(`Load payroll matches for reclassified bank expenses failed: ${payrollErr.message}`);

    const withManualWork = new Set([
      ...(splitRows ?? []).map((r) => r.expense_id as string),
      ...(payrollMatchRows ?? []).map((r) => r.expense_id as string),
    ]);
    const picked = selectPrunableExpenseIds(candidates as PruneCandidate[], withManualWork);
    skipped.push(...picked.skipped);

    // Set aside before deleting. The two sets are disjoint, so the order does not
    // change the outcome -- but a failure to preserve somebody's work should stop
    // the batch before anything else in it is removed.
    for (const row of picked.setAside) {
      // Row by row, because the reason names the flow the line was reclassified
      // to and that differs per row. A handful at most on any given run.
      const { error: exclErr } = await supabase
        .from("expenses")
        .update({
          excluded_at:     new Date().toISOString(),
          excluded_reason: setAsideReason(flowBySourceId.get(row.source_transaction_id) ?? null),
          // Deliberately left null: no person did this, and excluded_by is who did.
          excluded_by:     null,
        })
        .eq("id", row.id);
      if (exclErr) throw new Error(`Set aside hand-coded reclassified bank expense failed: ${exclErr.message}`);
      setAside.push(row.source_transaction_id);
    }
    if (picked.setAside.length > 0) {
      // The counts reach Settings > Cron Jobs; this reaches the runtime log, so a
      // change to a hand-coded row is never something you have to go looking for.
      console.warn("[rampSync] set aside hand-coded expenses reclassified as bank flows", {
        source_transaction_ids: picked.setAside.map((r) => r.source_transaction_id),
      });
    }

    if (picked.deletable.length === 0) continue;

    const { error: delErr } = await supabase.from("expenses").delete().in("id", picked.deletable);
    if (delErr) throw new Error(`Prune reclassified bank expenses failed: ${delErr.message}`);
    deleted += picked.deletable.length;
  }

  return { deleted, skipped, setAside };
}
