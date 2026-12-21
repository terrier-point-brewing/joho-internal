// lib/production/squareSetup.ts
//
// "Which beers are waiting to be set up in Square, and what exactly has to be
// created?" — the handover from the brewer (who made the recipe in the app) to
// the taproom manager (who owns Square).
//
// Nothing is stored. A beer is waiting when the mapping grid has a packaging
// for it that is neither linked to a Square item nor marked as not sold there —
// the same grid the Square Item Mappings screen draws, so the Home task, the
// sheet and the screen cannot disagree. It stops waiting the moment the last
// packaging is linked or ignored.

import type { ColumnDef, GridRow } from "@/lib/production/squareMappingGrid";
import { buildSetupSheet, templateVariationName, type SheetItem, type TemplateSlot } from "@/lib/square/catalogTemplate";

export interface PendingSlot {
  colKey: string;
  /** Column label: "Draft", "1/2 Keg", "16oz 4-Pack". */
  label: string;
  /** The app's packaging variation, or "Draft". */
  variationName: string;
  packaging: "draft" | "keg" | "can";
  /** The packaging variation to link; null for draft, which is linked per recipe. */
  variationId: string | null;
  /** What this packaging's Square variation is called on the sheet; null if the template has no name for it. */
  templateName: string | null;
  /** True when a confidently matched Square item already exists and only needs confirming. */
  hasMatch: boolean;
  /** That item, when there is one. */
  match: { squareVariationId: string; squareItemId: string | null; itemName: string; variationName: string | null } | null;
}

export interface PendingBeer {
  recipeId: string;
  recipeName: string;
  partnerName: string | null;
  /** Packagings that are neither linked nor ignored. */
  missing: PendingSlot[];
  /** Packagings already linked. */
  linked: number;
  /** What to create in Square for the missing ones that have no match yet. */
  sheet: SheetItem[];
}

export interface SquareSetup {
  pending: PendingBeer[];
  catalogSyncedAt: string | null;
}

function slotOf(col: ColumnDef): TemplateSlot {
  return { packaging: col.type, volumeFlOz: col.volumeFlOz, format: col.format };
}

/**
 * Beers with something still to set up, in the grid's own order.
 * `retired` recipes are left out: a beer that is finished is not waiting.
 */
export function pendingSquareSetup(
  grid: { columns: ColumnDef[]; rows: GridRow[] },
  options: { retired?: ReadonlySet<string>; taxesByCategory?: Readonly<Record<string, string[]>> } = {},
): PendingBeer[] {
  const out: PendingBeer[] = [];
  for (const row of grid.rows) {
    if (options.retired?.has(row.recipeId)) continue;

    const missing: PendingSlot[] = [];
    const toCreate: TemplateSlot[] = [];
    let linked = 0;
    for (const col of grid.columns) {
      const cell = row.cells[col.key];
      if (!cell) continue;
      for (const v of cell.variations) {
        if (v.linkId) { linked++; continue; }
        if (v.ignored) continue;
        const hit = v.suggestion?.confidence === "high" ? v.suggestion : null;
        const hasMatch = hit !== null;
        const [itemName, variationName] = hit ? hit.squareName.split(" · ") : ["", ""];
        missing.push({
          colKey: col.key,
          label: col.label,
          variationName: v.variationName,
          packaging: col.type,
          variationId: col.type === "draft" ? null : v.variationId,
          templateName: templateVariationName(slotOf(col)),
          hasMatch,
          match: hit
            ? { squareVariationId: hit.squareVariationId, squareItemId: hit.squareItemId, itemName, variationName: variationName || null }
            : null,
        });
        if (!hasMatch) toCreate.push(slotOf(col));
      }
    }
    if (missing.length === 0) continue;

    out.push({
      recipeId: row.recipeId,
      recipeName: row.recipeName,
      partnerName: row.recipePartnerName,
      missing,
      linked,
      sheet: buildSetupSheet(row.recipeName, toCreate, options.taxesByCategory),
    });
  }
  return out;
}

/**
 * The tax names each beer category carries in Square, read off the items that
 * already exist: the set most of them share. A new item should match its
 * neighbours, and this way the sheet never hard-codes a tax's name.
 */
export function commonTaxesByCategory(
  items: readonly { category_name: string | null; applicable_taxes: unknown }[],
): Record<string, string[]> {
  const tallies = new Map<string, Map<string, { names: string[]; n: number }>>();
  for (const item of items) {
    if (!item.category_name) continue;
    const names = (Array.isArray(item.applicable_taxes) ? item.applicable_taxes : [])
      .map((t) => (t && typeof t === "object" ? (t as { name?: unknown }).name : null))
      .filter((n): n is string => typeof n === "string" && n.trim() !== "")
      .sort((a, b) => a.localeCompare(b));
    if (names.length === 0) continue;
    const perCategory = tallies.get(item.category_name) ?? new Map();
    const k = names.join("\n");
    const entry = perCategory.get(k) ?? { names, n: 0 };
    entry.n++;
    perCategory.set(k, entry);
    tallies.set(item.category_name, perCategory);
  }
  const out: Record<string, string[]> = {};
  for (const [category, sets] of tallies) {
    out[category] = [...sets.values()].sort((a, b) => b.n - a.n)[0].names;
  }
  return out;
}
