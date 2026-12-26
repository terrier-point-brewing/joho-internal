/**
 * Ramp source adapter + sync. Converts Ramp transactions into source-agnostic
 * ExpenseRecords, ensures a GL→CoA rule exists for every Ramp GL account seen
 * (auto-matching against the chart of accounts), and resolves each expense's
 * account from those rules — while never disturbing manual per-expense pins.
 *
 * The pure mapping decisions live in ./expenses (unit-tested separately); the
 * IO (Supabase reads/writes) lives here.
 */
import type { createSupabaseAdminClient } from "@/lib/supabase/admin";
import type { RampTransaction, RampBill, RampReimbursement } from "@/lib/ramp";
import { extractGlAccount, extractGlCodingSource, normalizeCounterparty } from "@/lib/ramp";
import { chunk } from "@/lib/utils/chunk";
import {
  dollarsToCents,
  matchAccountToCoa,
  resolveExpenseMapping,
  type ExpenseRecord,
  type CoaAccountRef,
  type RuleRef,
  type CounterpartyRuleRef,
  type MappingSource,
} from "./expenses";

type AdminClient = ReturnType<typeof createSupabaseAdminClient>;

/** All expenses imported by this adapter carry source = 'ramp'. */
const SOURCE = "ramp" as const;

/**
 * `expenses.state` is upper-case-only (CHECK `expenses_state_upper_check`) so the
 * statements can match it with .eq() — mixed casing here once silently dropped
 * every bank/payroll row off the cash-flow statement. Ramp already sends upper-
 * case for the values we've seen, but nothing upstream validates that (lib/ramp.ts
 * passes `state`/`status` straight through), so fold it here rather than trust it.
 * Ramp's absent-value sentinel is "", which becomes null.
 */
function normalizeState(raw: string | null | undefined): string | null {
  return raw ? raw.toUpperCase() : null;
}

export interface RampSyncResult {
  imported:           number;
  mapped:             number;
  unmapped:           number;
  new_rules:          number;
  auto_matched_rules: number;
}

/** Shape a raw Ramp transaction into a clean, source-agnostic expense record. */
export function rampTxnToExpenseRecord(txn: RampTransaction): ExpenseRecord {
  const holder = [txn.card_holder.first_name, txn.card_holder.last_name]
    .filter(Boolean)
    .join(" ")
    .trim();

  return {
    source:                SOURCE,
    ramp_object:           "card",
    source_transaction_id: txn.id,
    amount_cents:          -dollarsToCents(txn.amount),   // outflow negative
    currency_code:         txn.currency_code || "USD",
    memo:                  txn.memo || null,
    merchant_name:         txn.merchant_name || null,
    merchant_category:     txn.merchant_category_code_description || null,
    sk_category_name:      txn.sk_category_name || null,
    state:                 normalizeState(txn.state),
    card_holder_name:      holder || null,
    department_name:       txn.card_holder.department_name || null,
    transaction_time:      txn.user_transaction_time || null,
    accounting_date:       txn.accounting_date ? txn.accounting_date.slice(0, 10) : null,
    external_account_id:   txn.gl_account?.id ?? null,
    external_account_name: txn.gl_account?.name ?? null,
    external_account_code: txn.gl_account?.external_id ?? null,
    counterparty_key:      null,
    counterparty_label:    null,
    qb_sync_status:        txn.sync_status,
    qb_synced_at:          txn.qb_synced_at,
    qb_remote_id:          null,
    ramp_original_transaction_id: txn.original_transaction_id || null,
    ramp_line_item_id:     null,
    ramp_coding_source:    txn.gl_account ? txn.gl_coding_source : null,
  };
}

/**
 * How Ramp says a bill was paid, in the shape of the two `expenses` columns.
 * One function because two writers need it to agree: the adapter below (new
 * and in-window bills) and refreshBillSettlement (every stored bill).
 */
export function billPaymentLink(bill: RampBill): {
  ramp_payment_method: string | null;
  ramp_payment_transaction_ids: string[] | null;
  payment_sent_on: string | null;
  ramp_approval_status: string | null;
} {
  return {
    // Not a payment fact, but it travels the same road for the same reason: it
    // changes after the bill is first stored, so both writers must carry it.
    ramp_approval_status:         bill.approval_status || null,
    // The day the money left the wallet -- what accounts payable is dated from
    // (lib/finance/balances/owedAt.ts). Written as null too, so a payment Ramp
    // pulls back stops clearing the bill.
    payment_sent_on:              bill.payment_sent_on || null,
    ramp_payment_method:          bill.payment_method || null,
    ramp_payment_transaction_ids: bill.payment_transaction_ids.length > 0 ? bill.payment_transaction_ids : null,
  };
}

/**
 * Shape a Ramp bill into one ExpenseRecord PER LINE ITEM. Bills carry GL coding
 * per line and may split one invoice across accounts, so line-item grain keeps
 * statements accurate. source_transaction_id namespaces the line index under the
 * bill id so re-syncs upsert idempotently. A bill with no line items yields a
 * single uncoded record for the whole total.
 */
export function rampBillToExpenseRecords(bill: RampBill): ExpenseRecord[] {
  const day = bill.accounting_date ? bill.accounting_date.slice(0, 10) : null;

  const base = {
    source:             SOURCE,
    ramp_object:        "bill" as const,
    currency_code:      bill.currency_code || "USD",
    merchant_name:      bill.vendor_name || null,
    merchant_category:  null,
    sk_category_name:   null,
    state:              normalizeState(bill.status),
    card_holder_name:   null,
    department_name:    null,
    transaction_time:   bill.issued_at || null,
    accounting_date:    day,
    // Written on every line of every bill, every sync, including as null. A
    // bill that is paid, or whose payment is reversed, has to carry that
    // through the upsert -- leaving the old value would strand a settled bill
    // in accounts payable, or worse, leave a re-opened one out of it.
    settled_at:         bill.paid_at || null,
    counterparty_key:   null,
    counterparty_label: null,
    // Every line item of a bill shares the bill's QB sync state + remote id.
    qb_sync_status:     bill.sync_status,
    qb_synced_at:       null,
    qb_remote_id:       bill.remote_id,
    ...billPaymentLink(bill),
  };

  if (bill.line_items.length === 0) {
    return [{
      ...base,
      source_transaction_id: `${bill.id}:0`,
      amount_cents:          -dollarsToCents(bill.amount),
      memo:                  bill.memo,
      external_account_id:   null,
      external_account_name: null,
      external_account_code: null,
      ramp_line_item_id:     null,
      ramp_coding_source:    null,
    }];
  }

  return bill.line_items.map((li, i) => {
    const gl = extractGlAccount({ accounting_field_selections: li.accounting_field_selections });
    return {
      ...base,
      source_transaction_id: `${bill.id}:${i}`,
      amount_cents:          -dollarsToCents(li.amount),
      memo:                  li.memo ?? bill.memo,
      external_account_id:   gl?.id ?? null,
      external_account_name: gl?.name ?? null,
      external_account_code: gl?.external_id ?? null,
      // The row is still keyed by line INDEX, as it always has been; the id is
      // carried beside it for the day a line is coded from here.
      ramp_line_item_id:     li.id,
      // Ramp reports no source on a bill line, so this is null in practice. It
      // is read rather than hard-coded so it fills in if Ramp starts saying.
      ramp_coding_source:    gl ? extractGlCodingSource({ accounting_field_selections: li.accounting_field_selections }) : null,
    };
  });
}

/**
 * Shape an out-of-pocket claim into an ExpenseRecord.
 *
 * ── Why the claim is the expense, and the bank debit is not ──────────────────
 * An employee buys something with their own money; Ramp later pays them back in
 * a single ACH debit that may cover several claims. Two events, one expense —
 * and the expense is the claim, on the date it was incurred, coded to whatever
 * was bought. The payout is a settlement, exactly like paying a bill.
 *
 * Before this existed the payout was the only record, so it had to be booked as
 * the expense itself. That is wrong twice over: it dates the spend to the day
 * the employee happened to get paid, and it forces one GL account onto a batch
 * that may contain several unrelated purchases. The $704.85 debit of 2026-06-23
 * is the case in point — it settles a $540 claim and a $164.85 one.
 *
 * ── Beware the double count ──────────────────────────────────────────────────
 * Importing these makes the Chase payout debit a SETTLEMENT. If it is still
 * classified as an operating expense, the same money is now counted twice. The
 * "Ramp Reimbursement" counterparty rule is what closes that, and the migration
 * that adds this sets it — see the note there. Ramp's own bank feed has never
 * carried these payouts, so only the Chase feed is affected.
 *
 * ── Merchant, not employee ───────────────────────────────────────────────────
 * `merchant_name` is where the money went ("Wake ABC"), because that is what the
 * expense is FOR and what a GL rule would key on. The employee is recorded as
 * the card holder, which is the nearest true thing the schema has: they are the
 * person who made the purchase.
 */
export function rampReimbursementToExpenseRecord(r: RampReimbursement): ExpenseRecord {
  // The claim carries GL coding at its own level and per line; the extractor
  // already prefers whichever it finds first, and a claim with several lines is
  // rare enough that splitting it per line — as a bill is split — would be
  // machinery with nothing to run on. If that changes, split it the same way.
  const gl = extractGlAccount({
    accounting_field_selections: r.accounting_field_selections,
    line_items: r.line_items,
  });

  return {
    source:                SOURCE,
    ramp_object:           "reimbursement",
    source_transaction_id: r.id,
    amount_cents:          -dollarsToCents(r.amount),   // outflow negative
    currency_code:         r.currency_code || "USD",
    memo:                  r.memo || null,
    merchant_name:         r.merchant || null,
    merchant_category:     null,
    sk_category_name:      null,
    state:                 normalizeState(r.state),
    card_holder_name:      r.user_full_name || null,
    department_name:       null,
    transaction_time:      r.transaction_date || null,
    accounting_date:       r.accounting_date,
    // Same open/settled distinction a bill carries, and written on every sync
    // including as null: a claim still awaiting payment is money the business
    // owes, and one that gets paid has to stop being owed.
    settled_at:            r.payment_processed_at || null,
    external_account_id:   gl?.id ?? null,
    external_account_name: gl?.name ?? null,
    external_account_code: gl?.external_id ?? null,
    // An UNCODED claim is keyed by its merchant, so the standing answer lives
    // where every other standing answer lives.
    //
    // A card swipe reaches the chart of accounts through the category the
    // employee picked in Ramp; a claim filed from a phone in a car park
    // routinely has no category at all -- six of the first seven had none -- and
    // then nothing in this system can code it but a person, one row at a time,
    // forever. The merchant is the one fact such a claim always carries, and
    // `merchant_name` is already where the money WENT rather than who fronted
    // it, which is exactly what a GL rule keys on. So the claim gets a
    // counterparty key, the sync below seeds a rule row from it, and "Food Lion
    // -> taproom supplies", answered once in Settings, codes every future ice
    // run without anybody opening Ramp.
    //
    // ── Only when the claim is uncoded, and that is not an optimisation ──────
    // `external_account_id` already outranks a counterparty rule in
    // resolveExpenseMapping, so keying a coded claim would change no coding.
    // What it would change is the Counterparties screen: every one-off merchant
    // anyone has ever been reimbursed for would land there as a permanent row
    // asking for an account it does not need. That screen is a list of decisions
    // still owed, and a claim Ramp already coded is not one of them.
    //
    // A claim that arrives uncoded and is categorised in Ramp later loses its
    // key on the next sync and leaves its rule row behind. Harmless: with no
    // live expense row pointing at it, `codes_to_an_account` is false and the
    // row asks for nothing.
    counterparty_key:      gl?.id ? null : (normalizeCounterparty(r.merchant) || null),
    counterparty_label:    gl?.id ? null : (r.merchant || null),
    qb_sync_status:        r.sync_status,
    qb_synced_at:          null,
    qb_remote_id:          null,
    ramp_line_item_id:     null,
    ramp_coding_source:    gl ? extractGlCodingSource({
      accounting_field_selections: r.accounting_field_selections,
      line_items: r.line_items,
    }) : null,
  };
}

/**
 * The `expenses` columns of an ExpenseRecord. The account's name and code are
 * NOT among them: both describe the ACCOUNT rather than the transaction, so
 * they live once on expense_account_mappings (keyed source +
 * external_account_id) instead of being copied onto every row. Readers derive
 * the name from there; the code is consumed during the sync itself
 * (matchAccountToCoa) and never needed again.
 */
export function toExpenseRow(rec: ExpenseRecord): Omit<ExpenseRecord, "external_account_name" | "external_account_code"> {
  const row: Partial<ExpenseRecord> = { ...rec };
  delete row.external_account_name;
  delete row.external_account_code;
  return row as Omit<ExpenseRecord, "external_account_name" | "external_account_code">;
}

/**
 * Bring the settlement state of ALREADY-STORED bill rows up to date: whether the
 * bill is still open, and when it was paid.
 *
 * ── Why this exists at all ───────────────────────────────────────────────────
 * A bill is incurred in one month and paid in another, and the payment is
 * frequently outside whatever window the caller asked to sync (the daily cron
 * looks back 45 days; the webhook re-sync, two). Without this, a bill synced in
 * June and paid in August keeps June's `state = 'OPEN'` and a null `settled_at`
 * forever, and accounts payable goes on reporting a debt that was settled --
 * growing, never shrinking, which is precisely the failure GL 2310 shipped with.
 *
 * ── Why it updates rather than re-upserting ──────────────────────────────────
 * The obvious alternative is to hand every bill to syncExpenseRecords and let
 * the upsert carry the new state. That would also re-run GL and counterparty
 * resolution over bills nobody asked about, and re-insert rows for bills that
 * were deliberately pruned or set aside. This touches a few columns and creates
 * nothing, so a bill's coding, exclusion and splits are all left exactly as they
 * were. Rows for bills that are not stored simply match nothing.
 *
 * Best-effort by contract: callers catch. A settlement refresh failing must
 * never take down the sync that carried the actual money movements.
 */
/**
 * The day each card charge that paid a bill POSTED to the card, by charge id.
 *
 * A bill paid by card reads PAID the moment the card is charged, and Ramp gives
 * it no `payment.effective_date`. The charge itself posts to the card balance
 * some days later. Dated from `paid_at`, a bill charged on the 28th and posted
 * on the 2nd is in neither payables nor the card balance at the month end, and
 * the month is out of balance by the whole bill (RahrBSG: $970.61 at 31 July
 * 2026, $1,416.59 at 31 August). The posting day is the day the debt moves from
 * the supplier to the card, so that is the day the bill leaves payables.
 *
 * One read for every bill, and none at all when no bill needs it.
 */
async function fetchCardPostingDays(supabase: AdminClient, bills: RampBill[]): Promise<Map<string, string>> {
  const ids = [...new Set(bills.filter(needsCardPostingDay).flatMap((b) => b.payment_transaction_ids))];
  const posted = new Map<string, string>();
  for (const batch of chunk(ids, 200)) {
    const { data, error } = await supabase
      .from("expenses")
      .select("source_transaction_id, accounting_date")
      .eq("source", SOURCE)
      .eq("ramp_object", "card")
      .in("source_transaction_id", batch);
    if (error) throw new Error(`Load card charges that paid bills failed: ${error.message}`);
    for (const row of (data ?? []) as { source_transaction_id: string; accounting_date: string | null }[]) {
      if (row.accounting_date) posted.set(row.source_transaction_id, row.accounting_date);
    }
  }
  return posted;
}

function needsCardPostingDay(bill: RampBill): boolean {
  return bill.payment_method === "CARD" && !bill.payment_sent_on && bill.payment_transaction_ids.length > 0;
}

/**
 * `payment_sent_on` for a bill paid by card: the day the LAST of its charges
 * posted. Empty -- leaving the bill dated from `paid_at`, as before -- unless
 * every charge is stored with a posting day, so a charge still pending never
 * clears a bill on a guessed date.
 */
export function cardPaidOn(bill: RampBill, cardPostedOn: Map<string, string>): { payment_sent_on?: string } {
  if (!needsCardPostingDay(bill)) return {};
  const days = bill.payment_transaction_ids.map((id) => cardPostedOn.get(id));
  if (days.some((d) => !d)) return {};
  return { payment_sent_on: (days as string[]).sort().at(-1) };
}

function needsManualPaidDay(bill: RampBill): boolean {
  return bill.payment_method === "PAID_MANUALLY" && !bill.payment_sent_on && !!bill.paid_at;
}

/** How far a bank payment may sit from the day a bill was marked paid and still be taken as its payment. */
const MANUAL_PAYMENT_WINDOW_DAYS = 15;

/** A payment that left a bank account for a bill: negative cents, and the day it left. */
export interface BillBankDebit {
  amountCents: number;
  date: string;
}

/**
 * Money that left a bank account to pay a bill outside Ramp's own payment
 * rails: wallet withdrawals set aside as the duplicate of a bill, and bank
 * lines classed as a bill settlement. None read when no bill needs one.
 */
async function fetchBillBankDebits(supabase: AdminClient, bills: RampBill[]): Promise<BillBankDebit[]> {
  if (!bills.some(needsManualPaidDay)) return [];
  const [withdrawals, bankLines] = await Promise.all([
    supabase
      .from("expenses")
      .select("amount_cents, accounting_date")
      .eq("source", SOURCE)
      .eq("ramp_object", "bank")
      .not("excluded_at", "is", null),
    supabase.from("bank_ledger").select("amount_cents, transaction_date").eq("flow_type", "bill_settlement"),
  ]);
  if (withdrawals.error) throw new Error(`Load bank payments for bills failed: ${withdrawals.error.message}`);
  if (bankLines.error) throw new Error(`Load bank payments for bills failed: ${bankLines.error.message}`);
  const debits: BillBankDebit[] = [];
  for (const r of (withdrawals.data ?? []) as { amount_cents: number | null; accounting_date: string | null }[]) {
    if (r.accounting_date && r.amount_cents) debits.push({ amountCents: r.amount_cents, date: r.accounting_date });
  }
  for (const r of (bankLines.data ?? []) as { amount_cents: number | null; transaction_date: string | null }[]) {
    if (r.transaction_date && r.amount_cents) debits.push({ amountCents: r.amount_cents, date: r.transaction_date });
  }
  return debits;
}

const daysBetween = (a: string, b: string) =>
  Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000;

/**
 * `payment_sent_on` for a bill somebody marked paid by hand: the day a bank
 * payment of exactly the bill's total left the account.
 *
 * Ramp only knows when the bill was MARKED paid, and that cannot be edited
 * afterwards. Dated from that, a bill whose money left on the 29th and was
 * marked paid on the 1st is still in payables at the month end with its cash
 * already gone, and the month is out of balance by the whole bill (R.H.
 * Barringer: $146.32 at 30 September 2026).
 *
 * Empty -- leaving the bill dated from `paid_at`, as before -- unless a payment
 * of the same amount sits within a fortnight of that day. The nearest wins.
 */
export function manualPaidOn(bill: RampBill, debits: BillBankDebit[]): { payment_sent_on?: string } {
  if (!needsManualPaidDay(bill)) return {};
  const markedPaid = (bill.paid_at as string).slice(0, 10);
  const owed = -dollarsToCents(bill.amount);
  const near = debits
    .filter((d) => d.amountCents === owed && daysBetween(d.date, markedPaid) <= MANUAL_PAYMENT_WINDOW_DAYS)
    .sort((a, b) => daysBetween(a.date, markedPaid) - daysBetween(b.date, markedPaid) || a.date.localeCompare(b.date));
  return near.length > 0 ? { payment_sent_on: near[0].date } : {};
}

export async function refreshBillSettlement(
  supabase: AdminClient,
  bills: RampBill[],
): Promise<{ refreshed: number }> {
  let refreshed = 0;
  const cardPostedOn = await fetchCardPostingDays(supabase, bills);
  const bankDebits = await fetchBillBankDebits(supabase, bills);
  for (const bill of bills) {
    // Line-item grain: source_transaction_id is `${bill.id}:${lineIndex}`, so
    // one bill owns every row under its id prefix. Anchored with the colon so
    // one bill id can never prefix-match another's.
    const { error, count } = await supabase
      .from("expenses")
      .update(
        // The payment link rides along for the same reason settled_at does: it
        // only exists once the bill is paid, which is usually a later sync
        // than the one that stored the bill.
        {
          state: normalizeState(bill.status),
          settled_at: bill.paid_at || null,
          ...billPaymentLink(bill),
          ...cardPaidOn(bill, cardPostedOn),
          ...manualPaidOn(bill, bankDebits),
        },
        { count: "exact" },
      )
      .eq("source", SOURCE)
      .eq("ramp_object", "bill")
      .like("source_transaction_id", `${bill.id}:%`);
    if (error) throw new Error(`Refresh bill settlement failed: ${error.message}`);
    refreshed += count ?? 0;
  }
  return { refreshed };
}

export async function syncExpenseRecords(
  supabase: AdminClient,
  records: ExpenseRecord[],
): Promise<RampSyncResult> {
  // Chart of accounts — for auto-matching new external accounts.
  const { data: accountRows, error: coaErr } = await supabase
    .from("chart_of_accounts")
    .select("id, account_name, account_number");
  if (coaErr) throw new Error(`Load chart of accounts failed: ${coaErr.message}`);
  const coa = (accountRows ?? []) as CoaAccountRef[];

  // Existing rules for this source. The name comes back too: since `expenses`
  // no longer stores its own copy, this row is the only place the account's
  // display name lives, so the sync has to keep it current (below).
  const { data: ruleRows, error: ruleErr } = await supabase
    .from("expense_account_mappings")
    .select("external_account_id, external_account_name, chart_of_accounts_id")
    .eq("source", SOURCE);
  if (ruleErr) throw new Error(`Load expense mappings failed: ${ruleErr.message}`);

  const ruleByAccountId = new Map<string, RuleRef>();
  const ruleNameByAccountId = new Map<string, string | null>();
  for (const r of ruleRows ?? []) {
    ruleByAccountId.set(r.external_account_id, { external_account_id: r.external_account_id, chart_of_accounts_id: r.chart_of_accounts_id });
    ruleNameByAccountId.set(r.external_account_id, r.external_account_name);
  }

  // Create a rule for every external account in this batch we haven't seen
  // before, auto-matching it to the chart of accounts where we can.
  const distinct = new Map<string, { name: string; code: string | null }>();
  for (const rec of records) {
    if (rec.external_account_id && !distinct.has(rec.external_account_id)) {
      distinct.set(rec.external_account_id, { name: rec.external_account_name ?? "", code: rec.external_account_code });
    }
  }

  const newRules: {
    source: string;
    external_account_id: string;
    external_account_name: string;
    external_account_code: string | null;
    chart_of_accounts_id: string | null;
    auto_matched: boolean;
  }[] = [];
  let autoMatched = 0;

  for (const [accountId, ext] of distinct) {
    if (ruleByAccountId.has(accountId)) continue;
    const coaId = matchAccountToCoa({ name: ext.name, code: ext.code }, coa);
    if (coaId) autoMatched++;
    newRules.push({
      source:                SOURCE,
      external_account_id:   accountId,
      external_account_name: ext.name,
      external_account_code: ext.code,
      chart_of_accounts_id:  coaId,
      auto_matched:          true,
    });
    ruleByAccountId.set(accountId, { external_account_id: accountId, chart_of_accounts_id: coaId });
  }

  if (newRules.length > 0) {
    const { error } = await supabase
      .from("expense_account_mappings")
      .upsert(newRules, { onConflict: "source,external_account_id" });
    if (error) throw new Error(`Insert expense mappings failed: ${error.message}`);
  }

  // Ramp can rename a GL account after we first recorded it. `expenses` used to
  // carry its own copy of the name, re-written on every sync, so a rename showed
  // up on the Transactions screen immediately. Now that the name is derived from
  // this row, refresh it here or the screen would freeze on whatever the account
  // was called the day it first appeared. Only the name: the code column on this
  // table is Ramp's own account id, which is a different value from anything
  // `expenses` ever stored, and no sync should quietly rewrite it.
  const renamed = [...distinct.entries()].filter(([accountId, ext]) => {
    if (!ext.name) return false;
    const known = ruleNameByAccountId.get(accountId);
    return known !== undefined && known !== ext.name;
  });
  for (const [accountId, ext] of renamed) {
    const { error } = await supabase
      .from("expense_account_mappings")
      .update({ external_account_name: ext.name })
      .eq("source", SOURCE)
      .eq("external_account_id", accountId);
    if (error) throw new Error(`Refresh expense mapping name failed: ${error.message}`);
  }

  // Counterparty rules (for bank-sourced rows with no GL coding).
  const { data: cpRows, error: cpErr } = await supabase
    .from("expense_counterparty_mappings")
    .select("counterparty_key, chart_of_accounts_id, routing")
    .eq("source", SOURCE);
  if (cpErr) throw new Error(`Load counterparty mappings failed: ${cpErr.message}`);

  const ruleByCounterparty = new Map<string, CounterpartyRuleRef>();
  for (const r of cpRows ?? []) {
    ruleByCounterparty.set(r.counterparty_key, { counterparty_key: r.counterparty_key, chart_of_accounts_id: r.chart_of_accounts_id, routing: r.routing });
  }

  // Ensure a rule row exists for every counterparty in this batch (unmapped —
  // counterparties don't name-match the CoA, so the user assigns in Settings).
  const newCpRules: { source: string; counterparty_key: string; counterparty_label: string; chart_of_accounts_id: null; auto_matched: boolean }[] = [];
  for (const rec of records) {
    if (rec.counterparty_key && !ruleByCounterparty.has(rec.counterparty_key)) {
      ruleByCounterparty.set(rec.counterparty_key, { counterparty_key: rec.counterparty_key, chart_of_accounts_id: null, routing: "single_account" });
      newCpRules.push({ source: SOURCE, counterparty_key: rec.counterparty_key, counterparty_label: rec.counterparty_label ?? rec.counterparty_key, chart_of_accounts_id: null, auto_matched: false });
    }
  }
  if (newCpRules.length > 0) {
    const { error } = await supabase
      .from("expense_counterparty_mappings")
      .upsert(newCpRules, { onConflict: "source,counterparty_key" });
    if (error) throw new Error(`Insert counterparty mappings failed: ${error.message}`);
  }

  // Preserve manual per-expense overrides across re-syncs.
  const existing = new Map<string, { mapping_source: MappingSource; chart_of_accounts_id: string | null }>();
  for (const ids of chunk(records.map((r) => r.source_transaction_id), 500)) {
    const { data, error } = await supabase
      .from("expenses")
      .select("source_transaction_id, mapping_source, chart_of_accounts_id, counterparty_key")
      .eq("source", SOURCE)
      .in("source_transaction_id", ids);
    if (error) throw new Error(`Load existing expenses failed: ${error.message}`);
    for (const e of data ?? []) {
      existing.set(e.source_transaction_id, { mapping_source: e.mapping_source, chart_of_accounts_id: e.chart_of_accounts_id });
    }
  }

  const syncedAt = new Date().toISOString();
  let mapped = 0;
  let unmapped = 0;

  const upsertRows = records.map((rec) => {
    const prior = existing.get(rec.source_transaction_id);
    const resolved = resolveExpenseMapping(
      {
        external_account_id:  rec.external_account_id,
        counterparty_key:     rec.counterparty_key,
        mapping_source:       prior?.mapping_source ?? "unmapped",
        chart_of_accounts_id: prior?.chart_of_accounts_id ?? null,
      },
      ruleByAccountId,
      ruleByCounterparty,
    );
    const kept = keepAccountRampNoLongerReports(rec, prior, resolved);
    if (kept.chart_of_accounts_id) mapped++;
    else unmapped++;
    return {
      ...toExpenseRow(rec),
      chart_of_accounts_id: kept.chart_of_accounts_id,
      mapping_source:       kept.mapping_source,
      synced_at:            syncedAt,
    };
  });

  for (const rows of chunk(upsertRows, 500)) {
    const { error } = await supabase
      .from("expenses")
      .upsert(rows, { onConflict: "source,source_transaction_id" });
    if (error) throw new Error(`Upsert expenses failed: ${error.message}`);
  }

  return {
    imported:           records.length,
    mapped,
    unmapped,
    new_rules:          newRules.length,
    auto_matched_rules: autoMatched,
  };
}

/**
 * An import never takes an account away from a card charge, bill line or
 * reimbursement that has one.
 *
 * Those rows get their account from the category Ramp reports, and Ramp stopped
 * reporting one the day its connection to QuickBooks was switched off
 * (2026-12-23) -- on rows it had coded months earlier too. Read plainly, that
 * is "this row has no category", and the next import would have emptied the
 * account on every such row in its window, closed months included. So when the
 * record arrives with no category and nothing else resolves it, the account the
 * row already has stays, as a pin.
 *
 * Bank lines are left alone: theirs comes from a counterparty rule, and a rule
 * that now says "handled elsewhere" is meant to clear the account.
 */
export function keepAccountRampNoLongerReports(
  rec: { external_account_id: string | null; counterparty_key: string | null },
  prior: { mapping_source: MappingSource; chart_of_accounts_id: string | null } | undefined,
  resolved: { chart_of_accounts_id: string | null; mapping_source: MappingSource },
): { chart_of_accounts_id: string | null; mapping_source: MappingSource } {
  if (resolved.chart_of_accounts_id || rec.external_account_id || rec.counterparty_key || !prior?.chart_of_accounts_id) return resolved;
  return { chart_of_accounts_id: prior.chart_of_accounts_id, mapping_source: "manual" };
}

/** Back-compat: sync a batch of Ramp card transactions. */
export async function syncRampExpenses(
  supabase: AdminClient,
  txns: RampTransaction[],
): Promise<RampSyncResult> {
  return syncExpenseRecords(supabase, txns.map(rampTxnToExpenseRecord));
}
