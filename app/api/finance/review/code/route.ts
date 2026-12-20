/**
 * POST /api/finance/review/code  { expense_id, chart_of_accounts_id }
 *
 * Code one Ramp row: the matching QuickBooks category is written to Ramp, and
 * the stored row follows once Ramp has accepted it. A refusal comes back with
 * the reason and where the row has to be coded instead.
 */
import { NextRequest, NextResponse } from "next/server";
import { requirePermission, CAP } from "@/lib/auth";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { codeExpenseInRamp } from "@/lib/finance/rampCoding";
import { apiError } from "@/lib/utils/api";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try { await requirePermission(CAP.financeTransactionsManage); } catch (res) { return res as Response; }

  const body = await req.json().catch(() => null) as { expense_id?: unknown; chart_of_accounts_id?: unknown } | null;
  if (typeof body?.expense_id !== "string" || typeof body?.chart_of_accounts_id !== "string") {
    return NextResponse.json({ error: "expense_id and chart_of_accounts_id required" }, { status: 400 });
  }

  try {
    const result = await codeExpenseInRamp(createSupabaseAdminClient(), body.expense_id, body.chart_of_accounts_id);
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
    return NextResponse.json(result);
  } catch (err) {
    return apiError(err);
  }
}
