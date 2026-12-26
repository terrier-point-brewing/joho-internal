/**
 * Every way the app currently knows that the two sides of a transaction come
 * apart. Order does not matter; the breakdown sorts by size.
 *
 * The finding is done in the database: three functions, each one read, each
 * returning the records it blames tagged with a cause. A detector here is one
 * of those tags given a name and a sentence. Run against May to November 2026,
 * these causes added up to each month's balancing difference to the cent.
 *
 * Adding one means returning a new tag from a function (or a new function) and
 * listing it below. A rule that can only say "about this much" does not
 * belong: every row must be a record somebody can open.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { saleCutoffUtc } from "@/lib/utils/datetime";
import { GIFT_CARD_DISCOUNTS_KEY } from "@/lib/finance/giftCardCosts";
import { PROCESSING_FEES_KEY } from "@/lib/finance/squareFees";
import type { CauseDetector, CauseKind, CauseRecord } from "../differenceBreakdown";

interface Row {
  id: string;
  date: string;
  cause: string;
  description: string;
  cents: number;
}

type Source = (supabase: SupabaseClient, periodEnd: string) => Promise<Row[]>;

/** First instant after the month end at the brewery: the cut the sales side uses. */
const exclusiveEnd = saleCutoffUtc;

async function call(supabase: SupabaseClient, fn: string, args: Record<string, unknown>): Promise<Record<string, unknown>[]> {
  const { data, error } = await supabase.rpc(fn, args);
  if (error) throw new Error(error.message);
  return Array.isArray(data) ? (data as Record<string, unknown>[]) : [];
}

const day = (v: unknown) => String(v ?? "").slice(0, 10);

/**
 * Which derived costs the books already carry. A gift card given away, and
 * Square's fee on loading one, are causes only while no account is named for
 * them (giftCardCosts.ts, squareFees.ts); once one is, the cost is booked and
 * the database functions' rows for it describe something already settled.
 */
async function bookedCosts(supabase: SupabaseClient): Promise<Set<string>> {
  const { data, error } = await supabase
    .from("balance_sheet_account_sources")
    .select("provider_key, config")
    .in("provider_key", ["giftCardLiability", "squareStoredBalance"])
    .eq("active", true);
  if (error) throw new Error(error.message);
  const booked = new Set<string>();
  for (const row of (data ?? []) as { provider_key: string; config: Record<string, unknown> | null }[]) {
    if (row.provider_key === "giftCardLiability" && row.config?.[GIFT_CARD_DISCOUNTS_KEY]) booked.add("gift_comp");
    if (row.provider_key === "squareStoredBalance" && row.config?.[PROCESSING_FEES_KEY]) booked.add("gift_card_load_fee");
  }
  return booked;
}

/** Wraps a source so causes the books already carry are left out of it. */
const lessBooked = (source: Source): Source => async (supabase, periodEnd) => {
  const [rows, booked] = await Promise.all([source(supabase, periodEnd), bookedCosts(supabase)]);
  return rows.filter((r) => !booked.has(r.cause));
};

const squareOrders: Source = lessBooked(async (supabase, periodEnd) =>
  (await call(supabase, "balancing_causes_square_orders", { p_end: exclusiveEnd(periodEnd) })).map((r) => ({
    id: `${r.order_id}:${r.cause}`,
    date: day(r.transaction_date),
    cause: String(r.cause),
    description: r.items ? String(r.items) : "Square order",
    cents: Number(r.cents),
  })),
);

const moneyOut: Source = async (supabase, periodEnd) =>
  (await call(supabase, "balancing_causes_money_out", { p_end: periodEnd })).map((r) => ({
    id: String(r.id),
    date: day(r.date),
    // A manually paid bill with no bank debit found is a presumption, kept
    // apart from the bills whose cash date is known.
    cause: r.cause === "bill_timing" && r.needs_match ? "bill_unmatched" : String(r.cause),
    description: String(r.description ?? ""),
    cents: Number(r.cents),
  }));

const squareTiming: Source = lessBooked(async (supabase, periodEnd) =>
  (await call(supabase, "balancing_causes_square_timing", { p_end: periodEnd })).map((r) => ({
    id: String(r.id),
    date: day(r.date),
    cause: String(r.cause),
    description: String(r.description ?? ""),
    cents: Number(r.cents),
  })),
);

/**
 * One read per source per breakdown, however many causes share it. Keyed on
 * the client, so the memo lives exactly as long as the request that made it.
 */
const inFlight = new WeakMap<SupabaseClient, Map<string, Promise<Row[]>>>();
function once(source: Source, name: string, supabase: SupabaseClient, periodEnd: string): Promise<Row[]> {
  let forClient = inFlight.get(supabase);
  if (!forClient) inFlight.set(supabase, (forClient = new Map()));
  const key = `${name}:${periodEnd}`;
  let started = forClient.get(key);
  if (!started) forClient.set(key, (started = source(supabase, periodEnd)));
  return started;
}

function cause(
  source: Source,
  sourceName: string,
  key: string,
  label: string,
  kind: CauseKind,
  explanation: string,
): CauseDetector {
  return {
    key,
    label,
    kind,
    explanation,
    detect: async (supabase, periodEnd): Promise<CauseRecord[]> =>
      (await once(source, sourceName, supabase, periodEnd))
        .filter((r) => r.cause === key)
        .map(({ id, date, description, cents }) => ({ id, date, description, cents })),
  };
}

export const CAUSE_DETECTORS: CauseDetector[] = [
  cause(squareTiming, "squareTiming", "late_card_sale", "Card sales straddling the last midnight", "timing",
    "Square took the card payment on one side of midnight on the last day and the order was closed on the other, so the money and the sale fall in different months."),
  cause(squareTiming, "squareTiming", "refund_dated_late", "Refunds dated a month late", "timing",
    "The money left Square the day the refund was started. Sales are reduced on the day Square finished it, which fell in the next month."),
  cause(squareTiming, "squareTiming", "gift_card_load_fee", "Square's fee on gift card loads", "permanent",
    "Square keeps 2.5% of each gift card load. Its balance is lower by the fee, and no expense is booked for it."),
  cause(squareOrders, "squareOrders", "gift_comp", "Gift cards given away", "permanent",
    "These cards were rung up at a 100% discount. The full value is owed to the holder, but nothing was collected and no cost is booked."),
  cause(squareOrders, "squareOrders", "unmapped", "Sales with no account", "permanent",
    "The money, tax and tips from these sales are booked, but the sale itself has no account, so it never reaches income."),
  cause(squareOrders, "squareOrders", "duplicated", "Sales lines stored twice", "permanent",
    "The same Square line was saved twice, so its sale and tax are booked twice against money collected once."),
  cause(squareOrders, "squareOrders", "other", "Square orders that do not add up", "permanent",
    "What these orders collected differs from what was booked from them, for a reason the app does not recognise yet."),
  cause(moneyOut, "moneyOut", "bill_timing", "Bills paid on one side of month-end, cleared on the other", "timing",
    "The cash left in one month and the bill stopped being owed in another, so for a month end both or neither are counted."),
  cause(moneyOut, "moneyOut", "bill_unmatched", "Paid bills with no bank payment found", "timing",
    "These bills are marked paid by hand and no bank payment of the same amount was found near that date. The figure assumes the cash has not left."),
  cause(moneyOut, "moneyOut", "unbooked", "Bank or card lines booked on one side only", "permanent",
    "The money moved through a bank or card balance, but the line has no account, or an income or cost account with a type the P&L skips."),
];
