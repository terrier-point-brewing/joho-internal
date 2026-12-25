/**
 * GET /api/finance/balance-close/breakdown?periodEnd=YYYY-MM-DD&differenceCents=N
 *
 * What a month's balancing difference is made of: the records each known cause
 * holds responsible, and how much is left unexplained. Read-only.
 *
 * `differenceCents` is the figure the page is showing (a closed month's stored
 * figure, or an open month's latest check). It is passed in rather than
 * recomputed because recomputing it is the full recalculation, and this must
 * stay cheap enough to open on a whim. It only sets the remainder; the causes
 * themselves are found from the records.
 */
import { NextRequest, NextResponse } from "next/server";
import { requirePermission, CAP } from "@/lib/auth";
import { monthEnd } from "@/lib/finance/manualEntries";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { apiError } from "@/lib/utils/api";
import { explainBalancingDifference } from "@/lib/finance/balances/differenceBreakdown";
import { CAUSE_DETECTORS } from "@/lib/finance/balances/differenceCauses";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(req: NextRequest) {
  try { await requirePermission(CAP.financeStatementsRead); } catch (res) { return res as Response; }

  try {
    const periodEnd = req.nextUrl.searchParams.get("periodEnd");
    if (!periodEnd || periodEnd !== monthEnd(periodEnd)) {
      return NextResponse.json({ error: "periodEnd is required and must be a month end" }, { status: 400 });
    }
    const raw = req.nextUrl.searchParams.get("differenceCents");
    const parsed = raw === null || raw === "" ? null : Number(raw);
    if (parsed !== null && !Number.isInteger(parsed)) {
      return NextResponse.json({ error: "differenceCents must be a whole number of cents" }, { status: 400 });
    }

    const breakdown = await explainBalancingDifference(createSupabaseAdminClient(), periodEnd, parsed, CAUSE_DETECTORS);
    return NextResponse.json(breakdown);
  } catch (err) {
    return apiError(err);
  }
}
