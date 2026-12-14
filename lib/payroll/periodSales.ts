/**
 * Taproom sales per pay period — the denominator of labour-as-%-of-sales on
 * Finance → Payroll → Trends.
 *
 * Same definition Taproom → Achievement uses, read from Postgres instead of
 * live Square: POS net sales on taproom revenue accounts, less counter refunds,
 * plus manual taproom-sales entries prorated by day (the Arryved-era plugs).
 * The SQL half is public.payroll_period_taproom_sales.
 *
 * A failure here returns no sales rather than throwing: the periods table is
 * the reconciled surface and must not go down because a trend can't be drawn.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { BREWERY_TZ } from "@/lib/utils/datetime";
import { proratedTaproomManualSalesCents, type TaproomManualEntry } from "@/lib/taproom/manualSalesEntries";

export interface PeriodPosSales {
  pay_period_id: string;
  pos_net_cents: number | string;
  refund_cents: number | string;
}

/** POS net − refunds + prorated manual taproom entries, for one period. */
export function taproomSalesCents(
  pos: PeriodPosSales | undefined,
  manualEntries: TaproomManualEntry[],
  startDate: string,
  endDate: string,
): number {
  const posNet = Number(pos?.pos_net_cents ?? 0) - Number(pos?.refund_cents ?? 0);
  return posNet + proratedTaproomManualSalesCents(manualEntries, startDate, endDate);
}

type ManualRow = {
  start_date: string;
  end_date: string;
  amount_cents: number;
  chart_of_accounts: { account_number: string | null } | { account_number: string | null }[] | null;
};

export async function loadTaproomSalesByPeriod(
  sb: SupabaseClient,
  periods: { id: string; start_date: string; end_date: string }[],
  tz: string = BREWERY_TZ,
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  try {
    const [pos, manual] = await Promise.all([
      sb.rpc("payroll_period_taproom_sales", { p_tz: tz }),
      sb
        .from("manual_entries")
        .select("start_date, end_date, amount_cents, chart_of_accounts:chart_of_accounts_id(account_number)")
        .eq("entry_kind", "flow"),
    ]);
    if (pos.error) throw new Error(pos.error.message);
    if (manual.error) throw new Error(manual.error.message);

    const posByPeriod = new Map(((pos.data ?? []) as PeriodPosSales[]).map((r) => [r.pay_period_id, r]));
    const entries: TaproomManualEntry[] = ((manual.data ?? []) as unknown as ManualRow[]).map((e) => {
      const coa = Array.isArray(e.chart_of_accounts) ? e.chart_of_accounts[0] : e.chart_of_accounts;
      return {
        startDate: e.start_date,
        endDate: e.end_date,
        amountCents: e.amount_cents,
        accountNumber: coa?.account_number ?? null,
      };
    });
    for (const p of periods) {
      out.set(p.id, taproomSalesCents(posByPeriod.get(p.id), entries, p.start_date, p.end_date));
    }
  } catch (err) {
    console.error("[payroll] taproom sales per period unavailable:", err);
    out.clear();
  }
  return out;
}
