/**
 * GET /api/finance/review
 *
 * The Review queue: every Ramp row waiting on a decision, in the buckets
 * Finance > Transactions > Review shows. See lib/finance/spendReview.ts.
 */
import { NextResponse } from "next/server";
import { requirePermission, CAP } from "@/lib/auth";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { loadSpendReview } from "@/lib/finance/spendReview";
import { apiError } from "@/lib/utils/api";

export const dynamic = "force-dynamic";

export async function GET() {
  try { await requirePermission(CAP.financeTransactionsRead); } catch (res) { return res as Response; }
  try {
    return NextResponse.json(await loadSpendReview(createSupabaseAdminClient()));
  } catch (err) {
    return apiError(err);
  }
}
