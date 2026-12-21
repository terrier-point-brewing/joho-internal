import { NextResponse } from "next/server";
import { requirePermission, CAP } from "@/lib/auth";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { findLinkFindings } from "@/lib/square/linkHealth";

export const dynamic = "force-dynamic";

/**
 * GET /api/production/square-setup/health — links that still resolve but look
 * wrong, and live beer items nothing is linked to. Read-only, from the mirror.
 *
 * The service client, because the check reads the whole catalog mirror and
 * every link at once; what it returns is names already shown on this screen.
 */
export async function GET() {
  try { await requirePermission(CAP.catalogRead); } catch (res) { return res as Response; }
  try {
    return NextResponse.json(await findLinkFindings(createSupabaseAdminClient()));
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
  }
}
