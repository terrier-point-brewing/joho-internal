/**
 * The two costs of a gift card that nothing else records.
 *
 * ── A card given away ────────────────────────────────────────────────────────
 * Loading a gift card credits the gift card liability with its full face value
 * (balances/providers/giftCards.ts), because the holder is owed that much beer
 * whoever paid for the card. When the card is rung up at a discount -- a trivia
 * prize, a manager's comp, a card swapped over from the old till system -- the
 * brewery collected less than it now owes, and the difference is a discount it
 * gave. Without a row for it the liability had no other side: $210 by November
 * 2026, nine cards, every one of them discounted to nothing.
 *
 * It is recognised when the card is LOADED, not when it is spent. Spending it
 * posts an ordinary sale against the gift card tender, which balances by itself.
 *
 * ── Square's load fee ────────────────────────────────────────────────────────
 * Square keeps 2.5% of each load out of its own balance, discounted or not. It
 * is not a payment fee, so the Payments feed that supplies squareFees.ts never
 * shows it; it is worked out here from the load and joins that series.
 *
 * Must not import from lib/finance/balances (statement isolation).
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAllRows } from "@/lib/supabase/paginate";
import { localDateString, saleCutoffUtc } from "@/lib/utils/datetime";
import { monthEnd } from "@/lib/finance/manualEntries";

/** Config key on the giftCardLiability source row. Declared by the method's setup field; read here by the same name. */
export const GIFT_CARD_DISCOUNTS_KEY = "discountsCoaId";

/** Square's fee on a gift card load. */
const LOAD_FEE_RATE = 0.025;

const GIFT_CARD_ITEM_TYPE = "GIFT_CARD";

export interface GiftCardLoad {
  /** "YYYY-MM", by the brewery's calendar. */
  month: string;
  faceCents: number;
  paidCents: number;
}

/** Every gift card loaded through the last day of `throughMonth`. */
export async function fetchGiftCardLoads(supabase: SupabaseClient, throughMonth: string): Promise<GiftCardLoad[]> {
  const rows = await fetchAllRows<{
    gross_sales_cents: number | null;
    net_sales_cents: number | null;
    square_orders: { transaction_date: string; status: string };
  }>(() =>
    supabase
      .from("pos_line_items")
      .select("gross_sales_cents, net_sales_cents, square_orders!inner ( transaction_date, status )")
      .eq("raw_data->>item_type", GIFT_CARD_ITEM_TYPE)
      .eq("square_orders.status", "COMPLETED")
      .lt("square_orders.transaction_date", saleCutoffUtc(monthEnd(`${throughMonth}-01`)))
      .order("id", { ascending: true }),
  );
  return rows.map((r) => ({
    month: localDateString(r.square_orders.transaction_date).slice(0, 7),
    faceCents: r.gross_sales_cents ?? 0,
    paidCents: r.net_sales_cents ?? 0,
  }));
}

/** Pure. Square's fee on each load, rounded per card as Square rounds it, by month. Positive cents. */
export function loadFeesByMonth(loads: GiftCardLoad[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const l of loads) {
    const fee = Math.round(l.faceCents * LOAD_FEE_RATE);
    if (fee > 0) out[l.month] = (out[l.month] ?? 0) + fee;
  }
  return out;
}

/** Pure. Face value given away (face less what was paid), by month. Positive cents. */
export function discountsByMonth(loads: GiftCardLoad[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const l of loads) {
    const given = l.faceCents - l.paidCents;
    if (given > 0) out[l.month] = (out[l.month] ?? 0) + given;
  }
  return out;
}

export interface GiftCardDiscountSeries {
  /** The account the discount rows post to. */
  coaId: string;
  /** "YYYY-MM" → cents given away that month, POSITIVE (the injection negates). */
  feeCentsByMonth: Record<string, number>;
}

/** The configured discount account, or null while the operator has not named one. */
async function fetchDiscountAccount(supabase: SupabaseClient): Promise<string | null> {
  const { data, error } = await supabase
    .from("balance_sheet_account_sources")
    .select("config")
    .eq("provider_key", "giftCardLiability")
    .eq("active", true);
  if (error) throw new Error(`Load gift card source config failed: ${error.message}`);
  for (const row of data ?? []) {
    const value = ((row.config ?? {}) as Record<string, unknown>)[GIFT_CARD_DISCOUNTS_KEY];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

/** Monthly giveaways through the last of `months`. Null when no account is configured: the feature off. */
export async function fetchGiftCardDiscountSeries(
  supabase: SupabaseClient,
  months: string[],
): Promise<GiftCardDiscountSeries | null> {
  if (months.length === 0) return null;
  const coaId = await fetchDiscountAccount(supabase);
  if (!coaId) return null;
  const loads = await fetchGiftCardLoads(supabase, months[months.length - 1]);
  return { coaId, feeCentsByMonth: discountsByMonth(loads) };
}

/** Cumulative giveaways through `month`, internal P&L convention (negative). Retained earnings' share. */
export async function cumulativeGiftCardDiscountsThrough(supabase: SupabaseClient, month: string): Promise<number> {
  const series = await fetchGiftCardDiscountSeries(supabase, [month]);
  if (!series) return 0;
  let sum = 0;
  for (const [m, cents] of Object.entries(series.feeCentsByMonth)) {
    if (m <= month) sum -= cents;
  }
  return sum;
}
