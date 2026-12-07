import { NextRequest, NextResponse } from "next/server";
import { requirePermission, CAP } from "@/lib/auth";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { apiError } from "@/lib/utils/api";

export const dynamic = "force-dynamic";

/**
 * Trade taps: two kegs already pouring change places, or one moves to an empty tap.
 *
 * Takes effect immediately and books nothing — no keg left cold storage, so there
 * is no Draft Restock to wait for (the opposite of tap-swaps, which only queues).
 * The whole move is one database function so the beer, keg size and the restock
 * anchor travel together; moving the beer without its `last_restock_at` is what
 * makes the next ring book a missed restock that never happened.
 */
export async function POST(req: NextRequest) {
  // Day-to-day running of the taps, same level as queueing a swap.
  try { await requirePermission(CAP.taproomPerformanceOperate); } catch (res) { return res as Response; }

  const supabase = await createSupabaseServerClient();
  try {
    const body = await req.json() as { tap_a?: number; tap_b?: number };
    const { tap_a, tap_b } = body;
    if (!Number.isInteger(tap_a) || !Number.isInteger(tap_b)) {
      return NextResponse.json({ error: "tap_a and tap_b are required" }, { status: 400 });
    }

    const { error } = await supabase.rpc("trade_tap_kegs", { p_tap_a: tap_a, p_tap_b: tap_b });
    if (error) {
      // P0001 is the function refusing the trade, with a message written for the
      // person at the bar. Anything else is a real failure.
      if (error.code === "P0001") return NextResponse.json({ error: error.message }, { status: 409 });
      return apiError(error);
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    return apiError(err);
  }
}
