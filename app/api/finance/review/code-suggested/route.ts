/**
 * POST /api/finance/review/code-suggested
 *
 * Give every trusted suggestion in the queue its account in one go: card
 * charges whose vendor has only ever gone to one. Bill lines and guesses that
 * are merely likely are left for a person. The Ramp import does the same after
 * each run; this is the button for doing it now. Returns how many were coded
 * and, for each that was not, why.
 */
import { NextResponse } from "next/server";
import { requirePermission, CAP } from "@/lib/auth";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { codeTrustedSuggestions } from "@/lib/finance/spendReview";
import { apiError } from "@/lib/utils/api";

export const dynamic = "force-dynamic";

export async function POST() {
  try { await requirePermission(CAP.financeTransactionsManage); } catch (res) { return res as Response; }
  try {
    return NextResponse.json(await codeTrustedSuggestions(createSupabaseAdminClient()));
  } catch (err) {
    return apiError(err);
  }
}
