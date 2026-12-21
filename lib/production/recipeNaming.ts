// lib/production/recipeNaming.ts
//
// The beer name is the one name in the new-beer chain a person still types, and
// everything downstream (batches, Square items, invoices) is called after it.
// So it is cleaned on the way in and may not collide with another recipe.
//
// Style is a pick from the styles already in use. A new style can still be
// added, but "hazy ipa" typed for a second beer becomes the "Hazy IPA" the
// first one already has rather than a near-duplicate.

import type { SupabaseClient } from "@supabase/supabase-js";
import { normalizeName } from "@/lib/production/variationNaming";

export const DUPLICATE_RECIPE_NAME = "DUPLICATE_RECIPE_NAME";

/** Case- and whitespace-insensitive identity of a name. */
export function nameKey(value: unknown): string {
  return normalizeName(value).toLowerCase();
}

/** The existing style spelled the same way ignoring case, else the cleaned input. */
export function snapStyle(input: unknown, existing: readonly (string | null)[]): string | null {
  const cleaned = normalizeName(input);
  if (!cleaned) return null;
  const key = cleaned.toLowerCase();
  const match = existing.find((s) => s != null && nameKey(s) === key);
  return match ? normalizeName(match) : cleaned;
}

/** Distinct styles in use, cleaned and sorted, for the form's pick list. */
export function distinctStyles(styles: readonly (string | null | undefined)[]): string[] {
  const byKey = new Map<string, string>();
  for (const s of styles) {
    const cleaned = normalizeName(s);
    if (cleaned && !byKey.has(cleaned.toLowerCase())) byKey.set(cleaned.toLowerCase(), cleaned);
  }
  return [...byKey.values()].sort((a, b) => a.localeCompare(b));
}

export type RecipeNaming =
  | { ok: true; beer_name: string; style: string | null }
  | { ok: false; status: 400 | 409 | 500; error: string };

/**
 * Clean a recipe's name and style and check the name is free.
 * `excludeId` is the recipe being edited, so it does not collide with itself.
 */
export async function resolveRecipeNaming(
  supabase: SupabaseClient,
  input: { beer_name: unknown; style: unknown; excludeId?: string },
): Promise<RecipeNaming> {
  const beer_name = normalizeName(input.beer_name);
  if (!beer_name) return { ok: false, status: 400, error: "Beer name is required" };

  const { data, error } = await supabase.from("recipes").select("id, beer_name, style");
  if (error) return { ok: false, status: 500, error: error.message };
  const rows = (data ?? []) as { id: string; beer_name: string; style: string | null }[];

  const clash = rows.find((r) => r.id !== input.excludeId && nameKey(r.beer_name) === beer_name.toLowerCase());
  if (clash) {
    return {
      ok: false,
      status: 409,
      error: `A recipe called "${normalizeName(clash.beer_name)}" already exists. Give this one a different name.`,
    };
  }

  return { ok: true, beer_name, style: snapStyle(input.style, rows.map((r) => r.style)) };
}
