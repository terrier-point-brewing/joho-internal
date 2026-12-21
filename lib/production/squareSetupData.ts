// lib/production/squareSetupData.ts
//
// The server-side read behind the Square setup handover: the mapping grid, the
// retired beers to leave out, and the taxes each category carries. Shared by
// GET /api/production/square-setup and the Home alert, so both list the same
// beers.

import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchMappingGrid } from "@/lib/production/mappingGridData";
import { TEMPLATE_CATEGORY } from "@/lib/square/catalogTemplate";
import { commonTaxesByCategory, pendingSquareSetup, type SquareSetup } from "@/lib/production/squareSetup";

export async function loadSquareSetup(db: SupabaseClient): Promise<SquareSetup> {
  const [grid, retiredRes, taxRes] = await Promise.all([
    fetchMappingGrid(db),
    db.from("taproom_recipe_settings").select("recipe_id").eq("is_retired", true),
    db
      .from("square_catalog_items")
      .select("category_name, applicable_taxes")
      .in("category_name", Object.values(TEMPLATE_CATEGORY))
      .eq("is_deleted", false)
      .eq("is_archived", false),
  ]);
  if (retiredRes.error) throw new Error(retiredRes.error.message);
  if (taxRes.error) throw new Error(taxRes.error.message);

  const retired = new Set(((retiredRes.data ?? []) as { recipe_id: string }[]).map((r) => r.recipe_id));
  const taxesByCategory = commonTaxesByCategory(
    (taxRes.data ?? []) as { category_name: string | null; applicable_taxes: unknown }[],
  );
  return {
    pending: pendingSquareSetup(grid, { retired, taxesByCategory }),
    catalogSyncedAt: grid.catalogSyncedAt,
  };
}
