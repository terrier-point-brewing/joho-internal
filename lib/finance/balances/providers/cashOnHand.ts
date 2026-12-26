/**
 * GL 1010 Cash on Hand — notes and coins taken at the till that have not been
 * paid into a bank yet.
 *
 * ── Why this needs its own providers ─────────────────────────────────────────
 * A cash sale is revenue the moment it is rung up, exactly like a card sale,
 * but nothing else on the balance sheet receives the money: Square's stored
 * balance only ever holds card and bank-transfer takings. With Cash on Hand
 * stated at $0, every month's balance sheet was out by that month's cash sales
 * (one way) and by whatever cash the owner banked (the other way), and each
 * close listed the two as separate unexplained items. They are one thing. Over
 * May–November 2026 the till took $5,547 in cash and $5,377 of it arrived in
 * Chase.
 *
 * ── Why `transactionPostings` cannot do the second half ──────────────────────
 * Cash reaches the bank as an ordinary transfer line on the bank feed. Coding
 * that line to Cash on Hand is the right way to say what it is, but the generic
 * roll-up would then read it with the wrong sign: for an account in the "bank"
 * section it passes a bank line's own direction straight through
 * (normalizeSign.ts), because that rule was written for an account reading its
 * OWN feed, where money in is more cash. Here the line sits on ANOTHER
 * account's feed. Money arriving in Chase is money that has LEFT the till, so
 * the direction is the opposite one. `cashBanked` is that reading and nothing
 * else, which is why the method uses it in place of a postings step.
 *
 * ── Both halves or neither ───────────────────────────────────────────────────
 * Only offered together, as the `cashOnHand` method. Takings alone is the
 * GL 2310 trap: a figure that grows with every cash sale and never comes down.
 *
 * ── What this cannot answer ──────────────────────────────────────────────────
 * It knows cash rung up in Square and cash that somebody has coded as banked.
 * Cash paid out of the till (a supplier paid in notes, a float topped up) is
 * invisible, so the figure reads HIGH by that much until it is recorded as a
 * manual entry; the method carries a corrections step for it. Cash REFUNDS are
 * not in that list: Square records them, and `cashTaken` takes them back out.
 */
import { saleCutoffUtc } from "@/lib/utils/datetime";
import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAllRows } from "@/lib/supabase/paginate";
import { isMissingFunction } from "@/lib/supabase/missingFunction";
import { loadBankLedgerInclusion, INCLUSION_COLUMNS } from "@/lib/finance/bankLedgerInclusion";
import type { InclusionFacts } from "@/lib/finance/bankLedgerInclusion";
import { registerProvider, sharedRead } from "../registry";
import type { BalanceContext, BalanceProvider } from "../registry";
import type { CoaAccountRef } from "../../financials/types";

/** Exclusive upper bound: the first instant after periodEnd's calendar day, UTC. Mirrors giftCards.ts. */
function exclusiveEnd(periodEnd: string): string {
  // The brewery's midnight, not UTC's: see saleCutoffUtc.
  return saleCutoffUtc(periodEnd);
}

/** Square's tender type for notes and coins. */
const CASH_TENDER_TYPE = "CASH";

const isCashAccount = (coa: CoaAccountRef) => coa.statementSection === "bank";

type OrderTenders = { raw_data: { tenders?: { type?: string; amount_money?: { amount?: number } }[] } | null };

/** Pure. The cash part of each order, so a ticket split between cash and a card counts only its cash. */
export function sumCashTenders(rows: OrderTenders[]): number {
  let total = 0;
  for (const row of rows) {
    for (const tender of row.raw_data?.tenders ?? []) {
      if (tender?.type !== CASH_TENDER_TYPE) continue;
      total += tender.amount_money?.amount ?? 0;
    }
  }
  return total;
}

/**
 * Pure. What bank lines coded to the cash account did to the till.
 *
 * A line's amount is signed from the BANK's side: positive is money arriving
 * there. That is cash leaving the till, hence the negation. A withdrawal to
 * top up the float is negative on the feed and so reads as cash coming back.
 */
export function cashMovedByBankLines(rows: { amount_cents: number | null }[]): number {
  // `0 -` rather than unary minus so an empty set reads 0, not -0.
  return 0 - rows.reduce((s, r) => s + (r.amount_cents ?? 0), 0);
}

async function fetchCashTakenCents(supabase: SupabaseClient, periodEnd: string): Promise<number> {
  // The database adds the cash tenders up itself where it can (migration
  // 20270110090000), instead of sending every cash order's full payload.
  const { data, error } = await supabase.rpc("square_tender_cents", {
    p_end: exclusiveEnd(periodEnd),
    p_type: CASH_TENDER_TYPE,
  });
  if (!error) return Number(data ?? 0);
  if (!isMissingFunction(error)) throw new Error(error.message);

  const rows = await fetchAllRows<OrderTenders>(() =>
    supabase
      .from("square_orders")
      .select("raw_data")
      .eq("status", "COMPLETED")
      .contains("raw_data", { tenders: [{ type: CASH_TENDER_TYPE }] })
      .lt("transaction_date", exclusiveEnd(periodEnd))
      .order("id", { ascending: true }),
  );
  return sumCashTenders(rows);
}

/**
 * Cash handed back across the bar. Square records where each refund went; one
 * with destination CASH came out of the till, not off a card. Sales are already
 * reduced for it, so leaving it in the till count overstated Cash on Hand by
 * every cash refund ever made ($266.87 by November 2026).
 */
async function fetchCashRefundedCents(supabase: SupabaseClient, periodEnd: string): Promise<number> {
  const rows = await fetchAllRows<{ amount_cents: number | null }>(() =>
    supabase
      .from("square_refunds")
      .select("amount_cents")
      .eq("status", "COMPLETED")
      .eq("raw_data->>destination_type", CASH_TENDER_TYPE)
      .lt("refunded_at", exclusiveEnd(periodEnd))
      .order("id", { ascending: true }),
  );
  return rows.reduce((s, r) => s + (r.amount_cents ?? 0), 0);
}

/** Bank lines coded to `coaId`, through the same inclusion gate every other bank reader uses. */
async function fetchBankedLines(
  supabase: SupabaseClient,
  coaId: string,
  periodEnd: string,
): Promise<{ amount_cents: number | null }[]> {
  const inclusion = await loadBankLedgerInclusion(supabase);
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
  return rows.filter((r) => inclusion.allows(r));
}

export const cashTaken: BalanceProvider = {
  key: "cashTaken",
  label: "Cash taken at the till",
  kind: "derived",
  appliesTo: isCashAccount,
  async compute(ctx: BalanceContext): Promise<number | null> {
    const taken = await sharedRead(ctx, `cashTaken:${ctx.periodEnd}`, () =>
      fetchCashTakenCents(ctx.supabase, ctx.periodEnd),
    );
    // No cash sale yet is not a reconciled nil balance. Same guard as giftCardsIssued.
    if (taken <= 0) return null;
    return taken - (await fetchCashRefundedCents(ctx.supabase, ctx.periodEnd));
  },
};

export const cashBanked: BalanceProvider = {
  key: "cashBanked",
  label: "Cash paid into the bank",
  kind: "derived",
  appliesTo: isCashAccount,
  async compute(ctx: BalanceContext): Promise<number | null> {
    const rows = await fetchBankedLines(ctx.supabase, ctx.coaId, ctx.periodEnd);
    if (rows.length === 0) return null;
    return cashMovedByBankLines(rows);
  },
};

registerProvider(cashTaken);
registerProvider(cashBanked);
