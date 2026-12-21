import { NextRequest, NextResponse } from "next/server";
import { requirePermission, CAP } from "@/lib/auth";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { loadVisibleEmployeeIds } from "@/lib/payroll/visibility";
import { apiError } from "@/lib/utils/api";
import { getPriorPeriodComparison } from "@/lib/payroll/priorPeriodTotals";

export const dynamic = "force-dynamic";

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  let session;
  try { session = await requirePermission(CAP.payrollRead); } catch (res) { return res as Response; }

  const supabase = await createSupabaseServerClient();
  const { id } = await params;
  try {
    const visible = await loadVisibleEmployeeIds(session, supabase);
    return NextResponse.json(await getPriorPeriodComparison(supabase, id, visible));
  } catch (err) {
    return apiError(err instanceof Error ? err.message : String(err));
  }
}
