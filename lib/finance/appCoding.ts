/**
 * Giving a Ramp row its account in this app.
 *
 * The account is kept on the row as a pin (`mapping_source = 'manual'`), which
 * an import never overwrites. Nothing is sent to Ramp: since its connection to
 * QuickBooks was switched off it has no category list to send to (see
 * spendReview.ts).
 *
 * A pick made by the import itself is the same pin plus `auto_coded_at` and
 * `auto_coded_reason`, so the Review queue can list it for a look. A person
 * picking, or confirming, clears both: the row is then theirs.
 */
import type { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { closedPeriodRefusal } from "./balances/periodClose";

type AdminClient = ReturnType<typeof createSupabaseAdminClient>;

export type CodeResult =
  | { ok: true; expense_id: string; chart_of_accounts_id: string }
  | { ok: false; expense_id: string; status: 400 | 404 | 409 | 500; error: string };

export async function codeExpenseInApp(
  supabase: AdminClient,
  expenseId: string,
  coaId: string,
  opts: { autoReason?: string } = {},
): Promise<CodeResult> {
  const fail = (status: 400 | 404 | 409 | 500, error: string): CodeResult => ({ ok: false, expense_id: expenseId, status, error });

  const { data: expense, error: expErr } = await supabase
    .from("expenses").select("id, accounting_date, chart_of_accounts_id").eq("id", expenseId).maybeSingle();
  if (expErr) throw new Error(`Load expense failed: ${expErr.message}`);
  if (!expense) return fail(404, "That expense no longer exists.");
  const row = expense as { id: string; accounting_date: string | null; chart_of_accounts_id: string | null };

  // A closed month's figures do not move. Confirming the account a row already
  // has changes no figure, so that is let through.
  if (row.chart_of_accounts_id !== coaId && row.accounting_date) {
    const refusal = await closedPeriodRefusal(supabase, row.accounting_date);
    if (refusal) return fail(409, refusal);
  }

  const { data: coa, error: coaErr } = await supabase.from("chart_of_accounts").select("id").eq("id", coaId).maybeSingle();
  if (coaErr) throw new Error(`Load account failed: ${coaErr.message}`);
  if (!coa) return fail(404, "That account no longer exists.");

  const auto = opts.autoReason !== undefined;
  const { error: updErr } = await supabase
    .from("expenses")
    .update({
      chart_of_accounts_id: coaId,
      mapping_source:       "manual",
      auto_coded_at:        auto ? new Date().toISOString() : null,
      auto_coded_reason:    auto ? opts.autoReason : null,
    })
    .eq("id", expenseId);
  if (updErr) throw new Error(`Save account failed: ${updErr.message}`);

  return { ok: true, expense_id: expenseId, chart_of_accounts_id: coaId };
}
