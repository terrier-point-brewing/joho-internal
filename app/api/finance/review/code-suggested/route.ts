/**
 * POST /api/finance/review/code-suggested
 *
 * Send every trusted suggestion in the queue to Ramp in one go: rows this app
 * already books to an account, and card transactions whose vendor has only ever
 * gone to one. Bill lines and guesses that are merely likely are left for a person. Returns how many were
 * coded and, for each that was not, why.
 */
import { NextResponse } from "next/server";
import { requirePermission, CAP } from "@/lib/auth";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { codeTrustedSuggestions } from "@/lib/finance/spendReview";
import { apiError } from "@/lib/utils/api";

export const dynamic = "force-dynamic";
// One Ramp call per row, in sequence.
export const maxDuration = 300;

export async function POST() {
  try { await requirePermission(CAP.financeTransactionsManage); } catch (res) { return res as Response; }
  try {
    return NextResponse.json(await codeTrustedSuggestions(createSupabaseAdminClient()));
  } catch (err) {
    return apiError(err);
  }
}
