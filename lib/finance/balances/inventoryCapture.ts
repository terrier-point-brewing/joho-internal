/**
 * Nightly capture of what the inventory shelves are worth.
 *
 * Stock on hand can only be valued as it stands now: the ingredient and
 * packaging counts, the cold room and the tanks keep the present position, not
 * a dated one. A month-end figure therefore exists only if something wrote it
 * down before the next day's brewing and selling moved it. This is that
 * something, and the inventoryOnHand provider reads it back for any day that
 * is over -- which is what makes a month's inventory the same whether the
 * month is closed on the 1st or the 23rd.
 *
 * ── Filed under the day that just ended ──────────────────────────────────────
 * Called from the balance-close job at 09:00 UTC, which is 04:00 or 05:00 in
 * the brewery's zone: after the taproom's last sale and before the first
 * brewer. Nothing has moved since the previous day ended, so the reading IS
 * that day's closing position and is filed under it. (The bank capture is the
 * opposite case -- a bank balance does move overnight -- which is why that job
 * runs late in the evening and files under its own day instead.)
 *
 * ── The first reading wins ───────────────────────────────────────────────────
 * A day already captured is never overwritten. The job can be run by hand at
 * any hour ("Run now"), and a reading taken at three in the afternoon is no
 * longer yesterday's close.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { inventoryPoolOf, valueInventoryPoolCents, type InventoryPool } from "@/lib/finance/inventoryValuation";
import { INVENTORY_POOL_KEY } from "./providers/inventoryOnHand";
import { recordDailyBalance } from "./connections";

export interface InventoryCaptureOutcome {
  asOfDate: string;
  /** Accounts written by this run. */
  captured: number;
  /** Accounts that already had a reading for the day. */
  alreadyCaptured: number;
  errors: string[];
}

/** The calendar day before `isoDate` ("YYYY-MM-DD"). */
export function dayBefore(isoDate: string): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

/**
 * Values every inventory account's shelf as it stands now and records it under
 * `asOfDate`, skipping any account that already has a reading for that day.
 * One account failing is reported and does not cost the others theirs.
 */
export async function captureInventoryValues(
  supabase: SupabaseClient,
  asOfDate: string,
): Promise<InventoryCaptureOutcome> {
  const outcome: InventoryCaptureOutcome = { asOfDate, captured: 0, alreadyCaptured: 0, errors: [] };

  const { data: sources, error } = await supabase
    .from("balance_sheet_account_sources")
    .select("chart_of_accounts_id, config")
    .eq("provider_key", "inventoryOnHand")
    .eq("active", true);
  if (error) {
    outcome.errors.push(`Load inventory sources failed: ${error.message}`);
    return outcome;
  }

  const poolByAccount = new Map<string, InventoryPool>();
  for (const row of sources ?? []) {
    const pool = inventoryPoolOf(((row.config ?? {}) as Record<string, unknown>)[INVENTORY_POOL_KEY]);
    if (pool) poolByAccount.set(row.chart_of_accounts_id as string, pool);
  }
  if (poolByAccount.size === 0) return outcome;

  const { data: existing, error: existingError } = await supabase
    .from("gl_account_daily_balances")
    .select("chart_of_accounts_id")
    .eq("as_of_date", asOfDate)
    .in("chart_of_accounts_id", [...poolByAccount.keys()]);
  if (existingError) {
    // Unknown whether the day is already captured, so nothing is written:
    // overwriting a good reading is worse than missing one run.
    outcome.errors.push(`Read existing captures failed: ${existingError.message}`);
    return outcome;
  }
  const have = new Set((existing ?? []).map((r) => r.chart_of_accounts_id as string));

  const valueByPool = new Map<InventoryPool, Promise<number>>();
  for (const [coaId, pool] of poolByAccount) {
    if (have.has(coaId)) {
      outcome.alreadyCaptured++;
      continue;
    }
    try {
      let value = valueByPool.get(pool);
      if (!value) {
        value = valueInventoryPoolCents(supabase, pool);
        valueByPool.set(pool, value);
      }
      await recordDailyBalance(supabase, { coaId, asOfDate, balanceCents: await value });
      outcome.captured++;
    } catch (err) {
      outcome.errors.push(`Inventory capture failed for ${coaId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return outcome;
}
