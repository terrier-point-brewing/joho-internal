/**
 * POST /api/finance/review/ready-to-sync  [{ expense_ids }]
 *
 * Tell Ramp that coded card transactions and reimbursements are reviewed, so
 * its next push to QuickBooks includes them. With no body, everything in the
 * queue's ready-to-send bucket. Bills are not accepted by Ramp and are skipped.
 */
import { NextRequest, NextResponse } from "next/server";
import { requirePermission, CAP } from "@/lib/auth";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { markExpensesReadyToSync } from "@/lib/finance/rampCoding";
import { loadSpendReview } from "@/lib/finance/spendReview";
import { apiError } from "@/lib/utils/api";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try { await requirePermission(CAP.financeTransactionsManage); } catch (res) { return res as Response; }

  const body = await req.json().catch(() => null) as { expense_ids?: unknown } | null;
  const asked = Array.isArray(body?.expense_ids) ? body.expense_ids.filter((v): v is string => typeof v === "string") : null;

  try {
    const supabase = createSupabaseAdminClient();
    const ids = asked ?? (await loadSpendReview(supabase)).readyToSend.map((r) => r.id);
    return NextResponse.json(await markExpensesReadyToSync(supabase, ids));
  } catch (err) {
    return apiError(err);
  }
}
