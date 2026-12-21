import { NextRequest, NextResponse } from "next/server";
import { requirePermission, CAP } from "@/lib/auth";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { apiError } from "@/lib/utils/api";

export const dynamic = "force-dynamic";

// Gusto worker codes and standing hours. Gusto information is Finance and
// Admin only: payroll:manage here and in the table's RLS.

const COLUMNS = "employee_id, worker_code, standard_weekly_hours";

export async function GET() {
  try { await requirePermission(CAP.payrollManage); } catch (res) { return res as Response; }

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase.from("employee_gusto_settings").select(COLUMNS);
  if (error) return apiError(error);
  return NextResponse.json(data);
}

/** Sets one employee's worker code and standing weekly hours (either may be null). */
export async function PUT(req: NextRequest) {
  try { await requirePermission(CAP.payrollManage); } catch (res) { return res as Response; }

  const body = await req.json().catch(() => null);
  const employeeId = body?.employee_id;
  if (typeof employeeId !== "string" || !employeeId) return apiError("employee_id is required", 400);

  const workerCode = typeof body?.worker_code === "string" && body.worker_code.trim() !== ""
    ? body.worker_code.trim()
    : null;
  const rawHours = body?.standard_weekly_hours;
  const hours = rawHours === null || rawHours === undefined || rawHours === "" ? null : Number(rawHours);
  if (hours !== null && !(Number.isFinite(hours) && hours > 0 && hours <= 168)) {
    return apiError("standard weekly hours must be between 0 and 168", 400);
  }

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from("employee_gusto_settings")
    .upsert(
      { employee_id: employeeId, worker_code: workerCode, standard_weekly_hours: hours },
      { onConflict: "employee_id" },
    )
    .select(COLUMNS)
    .single();

  if (error) return apiError(error);
  return NextResponse.json(data);
}
