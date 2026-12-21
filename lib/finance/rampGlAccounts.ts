/**
 * Keeps `ramp_gl_accounts` — Ramp's own list of QuickBooks categories — in step
 * with Ramp.
 *
 * expense_account_mappings already knows a Ramp category, but only once spend
 * has been coded to it, and only the id a card transaction uses. Coding a row
 * FROM this app needs the opposite direction ("which Ramp category is account
 * 6210?") for accounts nobody has used yet, plus the second id bill lines are
 * coded with. That is what this table holds; see the migration that creates it.
 *
 * Nothing here decides which chart-of-accounts row a category belongs to. That
 * stays where it has always been decided, in expense_account_mappings.
 */
import type { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { getRampGlAccounts, type RampGlAccountOption } from "@/lib/ramp";
import { chunk } from "@/lib/utils/chunk";

type AdminClient = ReturnType<typeof createSupabaseAdminClient>;

/**
 * One row per Ramp id. Ramp has not been seen to repeat one, but an upsert that
 * names the same key twice in one statement fails outright, so the last copy
 * wins here rather than taking the whole refresh down.
 */
export function dedupeGlAccounts(accounts: RampGlAccountOption[]): RampGlAccountOption[] {
  return [...new Map(accounts.map((a) => [a.ramp_id, a])).values()];
}

/**
 * Upsert every account Ramp lists. An account Ramp no longer lists is left as
 * it was: Ramp retires accounts by reporting them inactive, which the upsert
 * carries, and a row that merely went missing from one response is not proof
 * the account is gone.
 */
export async function syncRampGlAccounts(supabase: AdminClient): Promise<{ synced: number }> {
  const accounts = dedupeGlAccounts(await getRampGlAccounts());
  const syncedAt = new Date().toISOString();

  for (const rows of chunk(accounts.map((a) => ({ ...a, synced_at: syncedAt })), 500)) {
    const { error } = await supabase.from("ramp_gl_accounts").upsert(rows, { onConflict: "ramp_id" });
    if (error) throw new Error(`Upsert Ramp GL accounts failed: ${error.message}`);
  }
  return { synced: accounts.length };
}
