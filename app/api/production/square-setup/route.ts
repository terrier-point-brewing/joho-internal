import { NextResponse } from "next/server";
import { requirePermission, CAP } from "@/lib/auth";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { loadSquareSetup } from "@/lib/production/squareSetupData";

export const dynamic = "force-dynamic";

/**
 * GET /api/production/square-setup — the beers waiting to be set up in Square,
 * each with the exact items to create. Read-only; the same gate as the Square
 * Item Mappings screen that shows it.
 */
export async function GET() {
  try { await requirePermission(CAP.catalogRead); } catch (res) { return res as Response; }

  try {
    const supabase = await createSupabaseServerClient();
    return NextResponse.json(await loadSquareSetup(supabase));
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
  }
}
