/**
 * The category list Ramp offers on bills and card charges.
 *
 * Ramp takes it from whichever accounting system is connected. While that is
 * this app, Ramp has only what is sent here, and it will not accept a bill line
 * without a category, so an empty list blocks every bill.
 *
 * A pick made in Ramp comes back on import and is matched to the chart of
 * accounts by number (matchAccountToCoa).
 */
import { uploadRampGlAccounts, type RampGlAccountUpload } from "@/lib/ramp";
import type { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { getRampConnectionStatus } from "./rampBankFeed";

type AdminClient = ReturnType<typeof createSupabaseAdminClient>;

/**
 * What money can be spent on, by chart account type. Bank, card, receivable,
 * payable, income and equity accounts are left out: a bill coded to one of
 * those would be a mistake.
 */
const CLASSIFICATION: Record<string, RampGlAccountUpload["classification"]> = {
  "Cost of Goods Sold":        "EXPENSE",
  "Expenses":                  "EXPENSE",
  "Other Expense":             "EXPENSE",
  "Fixed Assets":              "ASSET",
  "Other Current Assets":      "ASSET",
  "Other Current Liabilities": "LIABILITY",
  "Long Term Liabilities":     "LIABILITY",
};

export interface ChartAccount {
  id:             string;
  account_name:   string;
  account_number: string | null;
  account_type:   string | null;
  parent_id:      string | null;
  is_active:      boolean;
  excluded:       boolean;
}

/** Pure. The accounts to offer in Ramp; headings that only group others are left out. */
export function accountsForRamp(chart: ChartAccount[]): RampGlAccountUpload[] {
  const headings = new Set(chart.map((a) => a.parent_id));
  return chart.flatMap((a) => {
    const classification = CLASSIFICATION[a.account_type ?? ""];
    if (!classification || !a.is_active || a.excluded || headings.has(a.id)) return [];
    const code = a.account_number?.trim();
    return [{ id: a.id, name: a.account_name, classification, ...(code ? { code } : {}) }];
  });
}

/**
 * Send the list, if Ramp is connected to this app; returns how many went.
 * Safe to repeat: Ramp updates accounts it already has. An account removed from
 * the chart stays in Ramp, because removing it there would make every bill
 * still coded to it fail with "inactive accounting fields".
 */
export async function sendAccountsToRamp(supabase: AdminClient): Promise<number> {
  if ((await getRampConnectionStatus()).connection !== "app") return 0;
  const { data, error } = await supabase
    .from("chart_of_accounts")
    .select("id, account_name, account_number, account_type, parent_id, is_active, excluded")
    .order("account_number", { ascending: true });
  if (error) throw new Error(`Load chart of accounts failed: ${error.message}`);
  const accounts = accountsForRamp((data ?? []) as ChartAccount[]);
  if (accounts.length > 0) await uploadRampGlAccounts(accounts);
  return accounts.length;
}
