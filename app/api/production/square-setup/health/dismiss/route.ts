import { NextRequest, NextResponse } from "next/server";
import { requirePermission, CAP } from "@/lib/auth";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";

/**
 * POST   /api/production/square-setup/health/dismiss  { square_item_id }
 * DELETE /api/production/square-setup/health/dismiss  { square_item_id }
 *
 * Mark a Square item "not a beer link" (a flight, a sampler), or take that
 * back. It only quiets the link check: no link, count or sale is touched.
 */
async function readItemId(req: NextRequest): Promise<string | null> {
  const body = await req.json().catch(() => null);
  const id = typeof body?.square_item_id === "string" ? body.square_item_id.trim() : "";
  return id || null;
}

export async function POST(req: NextRequest) {
  let session;
  try { session = await requirePermission(CAP.catalogOperate); } catch (res) { return res as Response; }
  const squareItemId = await readItemId(req);
  if (!squareItemId) return NextResponse.json({ error: "square_item_id is required" }, { status: 400 });

  const db = createSupabaseAdminClient();
  // Only an item the mirror knows: a typo must not leave a row that quiets nothing.
  const { data: item, error: itemError } = await db
    .from("square_catalog_items").select("square_item_id").eq("square_item_id", squareItemId).maybeSingle();
  if (itemError) return NextResponse.json({ error: itemError.message }, { status: 500 });
  if (!item) return NextResponse.json({ error: "That Square item is not in the catalog." }, { status: 404 });

  const { error } = await db
    .from("square_link_dismissals")
    .upsert({ square_item_id: squareItemId, dismissed_by: session.user.id }, { onConflict: "square_item_id" });
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ ok: true }, { status: 201 });
}

export async function DELETE(req: NextRequest) {
  try { await requirePermission(CAP.catalogOperate); } catch (res) { return res as Response; }
  const squareItemId = await readItemId(req);
  if (!squareItemId) return NextResponse.json({ error: "square_item_id is required" }, { status: 400 });

  const { error } = await createSupabaseAdminClient()
    .from("square_link_dismissals").delete().eq("square_item_id", squareItemId);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ ok: true });
}
