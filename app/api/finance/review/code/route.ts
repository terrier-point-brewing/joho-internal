/**
 * POST /api/finance/review/code  { expense_id, chart_of_accounts_id }
 *
 * Give one Ramp row its account. The choice is kept on the row in this app and
 * nothing is sent to Ramp. Sending the account a row already has confirms an
 * automatic pick. A closed month refuses, with the reason.
 */
import { NextRequest, NextResponse } from "next/server";
import { requirePermission, CAP } from "@/lib/auth";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { codeExpenseInApp } from "@/lib/finance/appCoding";
import { apiError } from "@/lib/utils/api";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try { await requirePermission(CAP.financeTransactionsManage); } catch (res) { return res as Response; }

  const body = await req.json().catch(() => null) as { expense_id?: unknown; chart_of_accounts_id?: unknown } | null;
  if (typeof body?.expense_id !== "string" || typeof body?.chart_of_accounts_id !== "string") {
    return NextResponse.json({ error: "expense_id and chart_of_accounts_id required" }, { status: 400 });
  }

  try {
    const result = await codeExpenseInApp(createSupabaseAdminClient(), body.expense_id, body.chart_of_accounts_id);
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
    return NextResponse.json(result);
  } catch (err) {
    return apiError(err);
  }
}
