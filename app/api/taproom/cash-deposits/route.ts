/**
 * The taproom cash deposit log.
 *
 * GET  — the log, newest first, each row carrying whether it has reached the
 *        bank, plus the window the next count should cover and what Square
 *        says was taken in cash over it.
 * POST — record a count (and, when it has already gone to the bank, the date).
 *
 * Books nothing. See lib/taproom/cashDeposits.ts.
 */
import { NextRequest, NextResponse } from "next/server";
import { requirePermission, CAP } from "@/lib/auth";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { getBreweryTimezone } from "@/lib/settings/breweryTimezone.server";
import { cashAttention, loadCashDeposits, nextWindow, squareCashSalesCents } from "@/lib/taproom/cashDeposits";
import { apiError } from "@/lib/utils/api";
import { todayLocalDate } from "@/lib/utils/datetime";
import { parseCashDepositInput } from "@/lib/taproom/cashDepositInput";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try { await requirePermission(CAP.cashDepositsRead); } catch (res) { return res as Response; }

  try {
    const admin = createSupabaseAdminClient();
    const tz = await getBreweryTimezone();
    const today = todayLocalDate(tz);
    const deposits = await loadCashDeposits(admin);

    // The form can ask what Square took over a window other than the default one.
    const params = req.nextUrl.searchParams;
    const suggested = nextWindow(deposits, today);
    const from = params.get("from") ?? suggested.from;
    const through = params.get("through") ?? suggested.through;
    const expected_cents = from <= through ? await squareCashSalesCents(admin, from, through, tz) : 0;

    return NextResponse.json({
      today,
      deposits,
      attention: cashAttention(deposits, today),
      next: { ...suggested, window: { from, through }, expected_cents },
    });
  } catch (err) {
    return apiError(err);
  }
}

export async function POST(req: NextRequest) {
  let session;
  try { session = await requirePermission(CAP.cashDepositsRecord); } catch (res) { return res as Response; }

  try {
    const admin = createSupabaseAdminClient();
    const tz = await getBreweryTimezone();
    const parsed = parseCashDepositInput(await req.json(), todayLocalDate(tz));
    if ("error" in parsed) return NextResponse.json({ error: parsed.error }, { status: 400 });

    const expected_cents = await squareCashSalesCents(admin, parsed.covers_from, parsed.covers_through, tz);
    const { data, error } = await admin
      .from("cash_deposits")
      .insert({ ...parsed, expected_cents, recorded_by: session.user.id })
      .select("id")
      .single();
    if (error) return apiError(error);
    return NextResponse.json({ id: (data as { id: string }).id }, { status: 201 });
  } catch (err) {
    return apiError(err);
  }
}
