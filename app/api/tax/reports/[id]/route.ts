/**
 * One return, as the general manager reads it: to approve, or as the final
 * report. A return still being prepared, or one completed before reviews
 * existed, has none.
 */
import { NextRequest, NextResponse } from "next/server";
import { requireAnyPermission, CAP } from "@/lib/auth";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { apiError } from "@/lib/utils/api";
import { reviewState } from "@/lib/tax/managerReview";
import { buildReport } from "@/lib/tax/reviews";
import { getTask } from "@/lib/tax/tasks";

export const dynamic = "force-dynamic";

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try { await requireAnyPermission(CAP.taxSignoffRead, CAP.taxRead); } catch (res) { return res as Response; }

  const { id } = await params;
  try {
    const sb = createSupabaseAdminClient();
    const task = await getTask(sb, id);
    if (!task || reviewState(task) === "none") {
      return NextResponse.json({ error: "There is no report for this return yet." }, { status: 404 });
    }
    return NextResponse.json(await buildReport(sb, task));
  } catch (err) {
    return apiError(err);
  }
}
