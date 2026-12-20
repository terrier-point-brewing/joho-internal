import { NextRequest, NextResponse } from "next/server";
import { requirePermission, CAP } from "@/lib/auth";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { apiError } from "@/lib/utils/api";

export const dynamic = "force-dynamic";

// Pay rates open only at payroll:manage — here and in the table's RLS
// (employee_pay_rates carries no read/operate policy). Never add them to the
// period preview: that route serves the taproom-side view at payroll:read.

export async function GET() {
  try { await requirePermission(CAP.payrollManage); } catch (res) { return res as Response; }

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from("employee_pay_rates")
    .select("id, employee_id, effective_from, pay_basis, amount_cents")
    .order("effective_from");

  if (error) return apiError(error);
  return NextResponse.json(data);
}

/** Sets an employee's rate from a date. Same employee + date replaces the row. */
export async function POST(req: NextRequest) {
  let session;
  try { session = await requirePermission(CAP.payrollManage); } catch (res) { return res as Response; }

  const body = await req.json().catch(() => null);
  const employeeId = body?.employee_id;
  const effectiveFrom = body?.effective_from;
  const payBasis = body?.pay_basis;
  const amountCents = body?.amount_cents;

  if (typeof employeeId !== "string" || !employeeId) return apiError("employee_id is required", 400);
  if (typeof effectiveFrom !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(effectiveFrom)) {
    return apiError("effective_from must be a date (YYYY-MM-DD)", 400);
  }
  if (payBasis !== "hourly" && payBasis !== "salary") return apiError("pay_basis must be hourly or salary", 400);
  if (!Number.isInteger(amountCents) || amountCents <= 0) return apiError("amount must be more than zero", 400);

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from("employee_pay_rates")
    .upsert(
      {
        employee_id: employeeId,
        effective_from: effectiveFrom,
        pay_basis: payBasis,
        amount_cents: amountCents,
        created_by: session.user.id,
      },
      { onConflict: "employee_id,effective_from" },
    )
    .select("id, employee_id, effective_from, pay_basis, amount_cents")
    .single();

  if (error) return apiError(error);
  return NextResponse.json(data, { status: 201 });
}
