/**
 * One row of the cash deposit log.
 *
 * PATCH  — set or clear the deposit date, or correct the amount or the note.
 * DELETE — remove a row entered by mistake. Nothing was booked from it, so
 *          nothing needs unwinding.
 */
import { NextRequest, NextResponse } from "next/server";
import { requirePermission, CAP } from "@/lib/auth";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { getBreweryTimezone } from "@/lib/settings/breweryTimezone.server";
import { parseCashDepositPatch } from "@/lib/taproom/cashDepositInput";
import { apiError } from "@/lib/utils/api";
import { todayLocalDate } from "@/lib/utils/datetime";

export const dynamic = "force-dynamic";

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try { await requirePermission(CAP.cashDepositsRecord); } catch (res) { return res as Response; }

  try {
    const { id } = await params;
    const patch = parseCashDepositPatch(await req.json(), todayLocalDate(await getBreweryTimezone()));
    if ("error" in patch) return NextResponse.json({ error: patch.error }, { status: 400 });

    const admin = createSupabaseAdminClient();
    const { data, error } = await admin.from("cash_deposits").update(patch).eq("id", id).select("id").maybeSingle();
    if (error) return apiError(error);
    if (!data) return NextResponse.json({ error: "That deposit no longer exists." }, { status: 404 });
    return NextResponse.json({ ok: true });
  } catch (err) {
    return apiError(err);
  }
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try { await requirePermission(CAP.cashDepositsRecord); } catch (res) { return res as Response; }

  try {
    const { id } = await params;
    const admin = createSupabaseAdminClient();
    const { error } = await admin.from("cash_deposits").delete().eq("id", id);
    if (error) return apiError(error);
    return new NextResponse(null, { status: 204 });
  } catch (err) {
    return apiError(err);
  }
}
