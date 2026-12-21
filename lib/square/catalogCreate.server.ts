// lib/square/catalogCreate.server.ts
//
// The network half of "Create in Square": read the live catalog, build the
// plan, and — only with the gate open — send it and link what comes back.

import type { SupabaseClient } from "@supabase/supabase-js";
import { squareGetAll, squarePost } from "./client";
import { CREATE_IN_SQUARE_ENABLED } from "./createGate";
import { buildCreatePlan, learnShapes, nameClashes, type CreatePlan, type PriceOverrides, type SqItem } from "./catalogCreate";
import { syncSquareCatalog } from "./syncCatalog";
import { applyGlDefaultRulesToNewVariations } from "@/lib/finance/glDefaultRules";
import { loadSquareSetup } from "@/lib/production/squareSetupData";
import type { PendingBeer } from "@/lib/production/squareSetup";

interface SqCategory { id: string; category_data?: { name?: string } }

export interface CreatePreview {
  recipeId: string;
  recipeName: string;
  plan: CreatePlan;
  /** False while the app is not allowed to send this. */
  canCreate: boolean;
  /** How many existing beer items the setup was copied from, per category. */
  learnedFrom: Record<string, number>;
}

export class CreateRefused extends Error {
  constructor(message: string, readonly status: number = 409) {
    super(message);
  }
}

async function planFor(db: SupabaseClient, recipeId: string, prices: PriceOverrides): Promise<{ beer: PendingBeer; preview: CreatePreview }> {
  const setup = await loadSquareSetup(db);
  const beer = setup.pending.find((b) => b.recipeId === recipeId);
  if (!beer) throw new CreateRefused("This beer has nothing waiting to be set up in Square.", 404);

  // Live, not the mirror: the question "does this item already exist?" must not
  // be answered from a copy that can be hours old.
  const [items, categories] = await Promise.all([
    squareGetAll<SqItem>("/catalog/list", "objects", { types: "ITEM" }),
    squareGetAll<SqCategory>("/catalog/list", "objects", { types: "CATEGORY" }),
  ]);
  const categoryNameById = new Map(categories.map((c) => [c.id, c.category_data?.name ?? ""]));
  const shapes = learnShapes(items, categoryNameById);

  // Create-only: an item whose name is taken is never sent, whatever state the
  // existing one is in. Two items with one name is how links went wrong before.
  const clashes = new Set(nameClashes(beer.sheet.map((s) => s.itemName), items));
  const plan = buildCreatePlan(beer.sheet.filter((s) => !clashes.has(s.itemName)), shapes, prices);
  for (const name of clashes) {
    plan.problems.unshift(`"${name}" already exists in Square. Link it from the grid below instead of creating another.`);
  }

  const learnedFrom: Record<string, number> = {};
  for (const [packaging, shape] of Object.entries(shapes)) learnedFrom[packaging] = shape?.learnedFrom ?? 0;

  return {
    beer,
    preview: { recipeId, recipeName: beer.recipeName, plan, canCreate: CREATE_IN_SQUARE_ENABLED, learnedFrom },
  };
}

/** Exactly what "Create in Square" would send for this beer. Reads only. */
export async function previewCreateInSquare(db: SupabaseClient, recipeId: string, prices: PriceOverrides = {}): Promise<CreatePreview> {
  return (await planFor(db, recipeId, prices)).preview;
}

export interface CreateResult {
  created: { itemName: string; squareItemId: string }[];
  linked: number;
  /** New variations given their category's standing sales account. */
  accountsApplied: number;
  /** Set when the items were created but something after that did not finish. */
  warning?: string;
}

/**
 * Create the beer's items in Square and link them by the ids Square returns.
 *
 * Refuses unless the gate is open, and refuses a plan with any problem: a beer
 * is created whole or not at all from here.
 */
export async function createInSquare(
  db: SupabaseClient,
  recipeId: string,
  prices: PriceOverrides,
  idempotencyKey: string,
): Promise<CreateResult> {
  if (!CREATE_IN_SQUARE_ENABLED) {
    throw new CreateRefused("Creating items in Square from the app is switched off until the first trial has been approved.");
  }
  const { beer, preview } = await planFor(db, recipeId, prices);
  const { plan } = preview;
  if (plan.problems.length > 0) throw new CreateRefused(plan.problems.join(" "));
  if (plan.objects.length === 0) throw new CreateRefused("There is nothing to create for this beer.");

  // The same key on a retry returns the first result instead of a second item.
  const res = await squarePost<{ id_mappings?: { client_object_id?: string; object_id?: string }[] }>(
    "/catalog/batch-upsert",
    { idempotency_key: idempotencyKey, batches: [{ objects: plan.objects }] },
  );
  const realId = new Map((res.id_mappings ?? []).map((m) => [m.client_object_id ?? "", m.object_id ?? ""]));

  const created = plan.items.map((i) => ({ itemName: i.itemName, squareItemId: realId.get(i.tempId) ?? "" }));
  const result: CreateResult = { created, linked: 0, accountsApplied: 0 };
  let accountsError: string | undefined;

  // From here the items exist. Nothing below may throw that fact away: a
  // failure is reported as a warning, and step 3's exact-name match will offer
  // the same links on the next visit.
  try {
    const sync = await syncSquareCatalog(db, { onlyItemIds: created.map((c) => c.squareItemId).filter(Boolean) });

    // A variation the mirror has just seen for the first time takes the standing
    // GL default for its category, exactly as it would after "Refresh from
    // Square". Without this the new beer's sales have no revenue account: the
    // first trial (Oatmeal Stout draft, 2026-12-21) created five variations and
    // all five arrived unmapped, because only the full sync route applied the
    // rules. Non-fatal, like there: the items exist either way.
    const defaults = await applyGlDefaultRulesToNewVariations(db, sync.insertedVariationIds);
    result.accountsApplied = defaults.applied;
    if (defaults.error) accountsError = defaults.error;

    for (const slot of beer.missing) {
      if (slot.match || !slot.templateName) continue;
      const item = plan.items.find((i) => i.packaging === slot.packaging);
      const variation = item?.variations.find((v) => v.linked && v.name === slot.templateName);
      const squareVariationId = variation ? realId.get(variation.tempId) : undefined;
      const squareItemId = item ? realId.get(item.tempId) : undefined;
      if (!item || !variation || !squareVariationId) continue;

      const [{ data: cv }, { data: ci }, pv] = await Promise.all([
        db.from("square_catalog_variations").select("id").eq("square_variation_id", squareVariationId).maybeSingle(),
        db.from("square_catalog_items").select("id").eq("square_item_id", squareItemId ?? "").maybeSingle(),
        slot.variationId
          ? db.from("packaging_variations").select("container_id").eq("id", slot.variationId).maybeSingle()
          : Promise.resolve({ data: null }),
      ]);
      const { error } = await db.from("recipe_square_links").insert({
        recipe_id: recipeId,
        packaging: slot.packaging,
        variation_id: slot.variationId,
        packaging_item_id: (pv.data as { container_id?: string } | null)?.container_id ?? null,
        square_variation_id: squareVariationId,
        square_item_id: squareItemId ?? null,
        variation_name: variation.name,
        item_name: item.itemName,
        catalog_item_id: (ci as { id?: string } | null)?.id ?? null,
        catalog_variation_id: (cv as { id?: string } | null)?.id ?? null,
      });
      if (error) throw new Error(error.message);
      result.linked++;
    }
    if (accountsError) {
      result.warning = `Created and linked, but the sales accounts could not be set (${accountsError}). Set them under Finance.`;
    }
  } catch (e) {
    result.warning =
      `The items were created in Square, but linking them here did not finish (${e instanceof Error ? e.message : String(e)}). ` +
      "Press Refresh from Square and confirm the links.";
  }
  return result;
}
