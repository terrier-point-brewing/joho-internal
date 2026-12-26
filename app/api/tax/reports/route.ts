/** Every return sent to the general manager, waiting ones first. */
import { NextResponse } from "next/server";
import { requireAnyPermission, CAP } from "@/lib/auth";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { apiError } from "@/lib/utils/api";
import { getFilingGuide } from "@/lib/tax/guides";
import { reviewState } from "@/lib/tax/managerReview";
import { filingLabel, listReviewTasks, type TaxReportSummary } from "@/lib/tax/reviews";

export const dynamic = "force-dynamic";

export async function GET() {
  try { await requireAnyPermission(CAP.taxSignoffRead, CAP.taxRead); } catch (res) { return res as Response; }

  try {
    const tasks = await listReviewTasks(createSupabaseAdminClient());
    const reports: TaxReportSummary[] = tasks.map((t) => ({
      id: t.id,
      label: filingLabel(t.filing_key),
      period_start: t.period_start,
      period_end: t.period_end,
      due_date: t.due_date,
      state: reviewState(t),
      byMail: !!getFilingGuide(t.filing_key)?.mail,
    }));
    return NextResponse.json(reports);
  } catch (err) {
    return apiError(err);
  }
}
