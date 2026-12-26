/**
 * Bills Ramp has stopped listing because somebody archived them there.
 *
 * Ramp's bill list simply omits an archived bill, so nothing ever told this app:
 * two duplicates archived in December 2026 stayed OPEN here, on the checklist
 * and in the expenses, for as long as anyone cared to look.
 *
 * Being absent from the list is only a reason to ask. A bill is acted on once
 * Ramp, asked for that bill by id, says it is archived or unknown; a short list
 * or a failed read therefore changes nothing.
 *
 * In an open month the bill is set aside like any other duplicate, reversible
 * from the Expenses tab. In a closed month its figures must not move, so it
 * keeps counting and is only marked ARCHIVED, which the checklist words as a
 * decision for a person.
 */
import { getRampBillStanding } from "@/lib/ramp";
import { fetchAllRows } from "@/lib/supabase/paginate";
import type { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { closedPeriodRefusal } from "./balances/periodClose";
import { excludeExpense } from "./expenseExclusion";

type AdminClient = ReturnType<typeof createSupabaseAdminClient>;

export const ARCHIVED_BILL_REASON =
  "Archived in Ramp, so it is no longer a bill to pay. Include it again if the cost is real and nothing else here records it.";

export interface ArchivedBillsResult {
  /** Bill ids set aside. */
  setAside: string[];
  /** Bill ids archived in Ramp that still count here, because their month is closed. */
  inClosedMonth: string[];
  /** One sentence per bill that could not be checked or set aside. */
  errors: string[];
}

export async function setAsideArchivedBills(
  supabase: AdminClient,
  /** Every bill Ramp lists, not only those in the sync window. */
  listedBillIds: string[],
): Promise<ArchivedBillsResult> {
  const rows = await fetchAllRows<{ id: string; source_transaction_id: string; accounting_date: string | null }>(() =>
    supabase
      .from("expenses")
      .select("id, source_transaction_id, accounting_date")
      .eq("source", "ramp").eq("ramp_object", "bill").eq("state", "OPEN")
      .is("excluded_at", null)
      .order("id", { ascending: true }),
  );

  const listed = new Set(listedBillIds);
  const missing = new Map<string, typeof rows>();
  for (const row of rows) {
    const billId = row.source_transaction_id.split(":")[0];
    if (!listed.has(billId)) missing.set(billId, [...(missing.get(billId) ?? []), row]);
  }

  const result: ArchivedBillsResult = { setAside: [], inClosedMonth: [], errors: [] };
  for (const [billId, lines] of missing) {
    try {
      if ((await getRampBillStanding(billId)) === "live") continue;

      const date = lines[0].accounting_date;
      if (date && (await closedPeriodRefusal(supabase, date))) {
        const { error } = await supabase.from("expenses").update({ state: "ARCHIVED" }).in("id", lines.map((l) => l.id));
        if (error) throw new Error(error.message);
        result.inClosedMonth.push(billId);
        continue;
      }

      for (const line of lines) {
        const excluded = await excludeExpense(supabase, { id: line.id, reason: ARCHIVED_BILL_REASON, userId: null });
        if (!excluded.ok) throw new Error(excluded.error);
      }
      result.setAside.push(billId);
    } catch (err) {
      result.errors.push(`${billId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return result;
}
