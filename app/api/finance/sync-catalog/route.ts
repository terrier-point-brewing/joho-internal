import { NextResponse } from "next/server";
import { revalidateTag } from "next/cache";
import { requirePermission, CAP } from "@/lib/auth";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { syncSquareCatalog } from "@/lib/square/syncCatalog";
import { applyGlDefaultRulesToNewVariations } from "@/lib/finance/glDefaultRules";

export const dynamic = "force-dynamic";

/**
 * Entry point for the Square catalog mirror sync. What it does lives in
 * lib/square/syncCatalog.ts so the deletion-marking pass can be unit tested.
 */
export async function POST() {
  // Two doors, one room. Refreshing the mirror is part of keeping Square and the
  // app catalog in step, so whoever can edit Square Item Mappings (catalog:
  // operate — brewer and taproom manager) can press it without an admin. The
  // GL-mapping screen under Settings › Finance presses the same route, and the
  // finance controller holds finance.transactions:manage but only catalog:read,
  // so that grant still opens it too. requirePermission stays the first check,
  // so a signed-out caller still gets its 401.
  try {
    await requirePermission(CAP.catalogOperate);
  } catch (res) {
    if ((res as Response).status !== 403) return res as Response;
    try { await requirePermission(CAP.financeTransactionsManage); } catch (res2) { return res2 as Response; }
  }

  // Bust the 5-min live-catalog cache so this sync — and every cached reader of
  // it, e.g. the taproom restock picker via /api/production/square-catalog —
  // sees Square's current catalog, not a stale entry. Without this a freshly
  // created item (like Draft Restock) won't appear in mapping pickers for up to
  // 5 minutes after a sync.
  revalidateTag("square-catalog", "max");

  try {
    const db = createSupabaseAdminClient();
    const result = await syncSquareCatalog(db);
    // A variation the mirror has never seen inherits whatever standing GL
    // default a person already declared for its category. Non-fatal: a sync that
    // mirrored the catalog correctly is still a good sync if a default could not
    // be written, and the mapping tree shows the row as unresolved either way.
    const defaults = await applyGlDefaultRulesToNewVariations(db, result.insertedVariationIds);
    return NextResponse.json({ ...result, defaultsApplied: defaults.applied, defaultsError: defaults.error });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
  }
}
