// lib/square/catalogCreate.ts
//
// Builds the request that creates a beer's items in Square. PURE: no network.
//
// ── Why it copies its neighbours ─────────────────────────────────────────────
// A beer item in this catalog is more than names and prices. A draft item has a
// stock variation counted in fluid ounces that is not itself for sale, and four
// pours that each take 5/10/16/34 of it. A can item has a single can and packs
// that take 4 or 24 of it. Keg sizes hang off an item option. Every one of those
// is an id in THIS seller's catalog (a measurement unit, an option value, a
// category, a tax), and none is written down anywhere.
//
// So nothing here is hard-coded. `learnShapes` reads the items that already
// exist and takes, for each variation name, the shape most of them share; the
// builder stamps a new beer out of that. A new item is therefore identical to
// the ones the taproom already sells from, and if the catalog's conventions
// change, this follows without an edit.
//
// ── Create-only ──────────────────────────────────────────────────────────────
// Every object carries a temporary "#" id, which Square only accepts for a new
// object. This module cannot produce an update: Square has no partial update,
// and resending an item from here would reset whatever the manager changed.

import { TEMPLATE_CATEGORY, type SheetItem, type TemplatePackaging } from "./catalogTemplate";

// ── What we read from Square ─────────────────────────────────────────────────

export interface SqVariation {
  id: string;
  is_deleted?: boolean;
  item_variation_data?: {
    name?: string;
    pricing_type?: string;
    price_money?: { amount?: number; currency?: string };
    track_inventory?: boolean;
    measurement_unit_id?: string;
    sellable?: boolean;
    stockable?: boolean;
    stockable_conversion?: { stockable_item_variation_id?: string; stockable_quantity?: string; nonstockable_quantity?: string };
    item_option_values?: { item_option_id?: string; item_option_value_id?: string }[];
  };
}

export interface SqItem {
  id: string;
  is_deleted?: boolean;
  item_data?: {
    name?: string;
    is_archived?: boolean;
    tax_ids?: string[];
    product_type?: string;
    categories?: { id?: string }[];
    reporting_category?: { id?: string };
    item_options?: { item_option_id?: string }[];
    modifier_list_info?: unknown[];
    variations?: SqVariation[];
  };
}

// ── What we learn from it ────────────────────────────────────────────────────

export interface VariationShape {
  pricingType: "FIXED_PRICING" | "VARIABLE_PRICING";
  /** The price most existing items charge for this variation, in cents. */
  usualPriceCents: number | null;
  trackInventory: boolean;
  measurementUnitId: string | null;
  sellable: boolean;
  stockable: boolean;
  /** Set when selling this takes stock from a sibling: its name and how many. */
  conversion: { fromVariation: string; quantity: string } | null;
  optionValues: { item_option_id: string; item_option_value_id: string }[];
  /** How many existing items carry this variation name. */
  seenOn: number;
}

export interface ItemShape {
  categoryIds: string[];
  reportingCategoryId: string | null;
  taxIds: string[];
  productType: string | null;
  itemOptionIds: string[];
  variations: Record<string, VariationShape>;
  /** How many existing items this was learned from. */
  learnedFrom: number;
  /** How many of those carry a modifier list. The builder never adds one. */
  withModifiers: number;
}

export type CatalogShapes = Partial<Record<TemplatePackaging, ItemShape>>;

function mostCommon<T>(values: T[]): T | null {
  const tally = new Map<string, { value: T; n: number }>();
  for (const v of values) {
    const k = JSON.stringify(v);
    const e = tally.get(k) ?? { value: v, n: 0 };
    e.n++;
    tally.set(k, e);
  }
  let best: { value: T; n: number } | null = null;
  for (const e of tally.values()) if (!best || e.n > best.n) best = e;
  return best ? best.value : null;
}

/**
 * The shape of a beer item in each of the three categories, learned from the
 * live, unarchived items that are already there.
 */
export function learnShapes(items: readonly SqItem[], categoryNameById: ReadonlyMap<string, string>): CatalogShapes {
  const out: CatalogShapes = {};
  for (const packaging of ["draft", "keg", "can"] as const) {
    const wanted = TEMPLATE_CATEGORY[packaging];
    const mine = items.filter((i) => {
      if (i.is_deleted || i.item_data?.is_archived) return false;
      const reporting = i.item_data?.reporting_category?.id;
      return reporting != null && categoryNameById.get(reporting) === wanted;
    });
    if (mine.length === 0) continue;

    const byName = new Map<string, Omit<VariationShape, "seenOn">[]>();
    for (const item of mine) {
      const live = (item.item_data?.variations ?? []).filter((v) => !v.is_deleted);
      const nameById = new Map(live.map((v) => [v.id, v.item_variation_data?.name ?? ""]));
      for (const v of live) {
        const d = v.item_variation_data ?? {};
        if (!d.name) continue;
        const from = d.stockable_conversion?.stockable_item_variation_id;
        const shape: Omit<VariationShape, "seenOn"> = {
          pricingType: d.pricing_type === "VARIABLE_PRICING" ? "VARIABLE_PRICING" : "FIXED_PRICING",
          usualPriceCents: null,
          trackInventory: d.track_inventory === true,
          measurementUnitId: d.measurement_unit_id ?? null,
          sellable: d.sellable !== false,
          stockable: d.stockable !== false,
          conversion:
            from && nameById.get(from)
              ? { fromVariation: nameById.get(from)!, quantity: d.stockable_conversion?.stockable_quantity ?? "1" }
              : null,
          optionValues: (d.item_option_values ?? []).flatMap((o) =>
            o.item_option_id && o.item_option_value_id
              ? [{ item_option_id: o.item_option_id, item_option_value_id: o.item_option_value_id }]
              : [],
          ),
        };
        const list = byName.get(d.name) ?? [];
        list.push({ ...shape, usualPriceCents: d.price_money?.amount ?? null });
        byName.set(d.name, list);
      }
    }

    const variations: Record<string, VariationShape> = {};
    for (const [name, seen] of byName) {
      const structure = mostCommon(seen.map((s) => ({ ...s, usualPriceCents: null })))!;
      const prices = seen.map((s) => s.usualPriceCents).filter((p): p is number => p != null);
      variations[name] = { ...structure, usualPriceCents: mostCommon(prices), seenOn: seen.length };
    }

    out[packaging] = {
      categoryIds: mostCommon(mine.map((i) => (i.item_data?.categories ?? []).flatMap((c) => (c.id ? [c.id] : [])))) ?? [],
      reportingCategoryId: mostCommon(mine.map((i) => i.item_data?.reporting_category?.id ?? null)),
      taxIds: mostCommon(mine.map((i) => [...(i.item_data?.tax_ids ?? [])].sort())) ?? [],
      productType: mostCommon(mine.map((i) => i.item_data?.product_type ?? null)),
      itemOptionIds: mostCommon(mine.map((i) => (i.item_data?.item_options ?? []).flatMap((o) => (o.item_option_id ? [o.item_option_id] : [])))) ?? [],
      variations,
      learnedFrom: mine.length,
      withModifiers: mine.filter((i) => (i.item_data?.modifier_list_info ?? []).length > 0).length,
    };
  }
  return out;
}

// ── What we would send ───────────────────────────────────────────────────────

export interface PlannedVariation {
  tempId: string;
  name: string;
  /** Cents; null for a variation with no fixed price (the draft stock line). */
  priceCents: number | null;
  /** True for the variation the app links to and counts stock on. */
  linked: boolean;
  takesStockFrom: { name: string; quantity: string } | null;
}

export interface PlannedItem {
  packaging: TemplatePackaging;
  tempId: string;
  itemName: string;
  variations: PlannedVariation[];
}

export interface CreatePlan {
  items: PlannedItem[];
  /** Why something on the sheet cannot be created from here. Empty = ready. */
  problems: string[];
  /** The `batches[0].objects` of a BatchUpsertCatalogObjects request. */
  objects: Record<string, unknown>[];
}

/** `${packaging}:${variation name}` → price in cents. */
export type PriceOverrides = Readonly<Record<string, number>>;

export function priceKey(packaging: TemplatePackaging, variationName: string): string {
  return `${packaging}:${variationName}`;
}

/**
 * The plan for one beer's sheet. An item with any problem is left out whole —
 * half a draft item (a pour with nothing to pour from) is worse than none.
 */
export function buildCreatePlan(sheet: readonly SheetItem[], shapes: CatalogShapes, prices: PriceOverrides = {}): CreatePlan {
  const plan: CreatePlan = { items: [], problems: [], objects: [] };

  for (const sheetItem of sheet) {
    const shape = shapes[sheetItem.packaging];
    const label = sheetItem.itemName;
    if (!shape) {
      plan.problems.push(`${label}: there is no existing ${TEMPLATE_CATEGORY[sheetItem.packaging]} item in Square to copy the setup from.`);
      continue;
    }
    if (!shape.reportingCategoryId) {
      plan.problems.push(`${label}: could not tell which Square category it belongs in.`);
      continue;
    }

    const itemTempId = `#item-${sheetItem.packaging}`;
    const problems: string[] = [];
    const planned: PlannedVariation[] = [];
    const tempIdByName = new Map(sheetItem.variations.map((v, i) => [v.name, `#var-${sheetItem.packaging}-${i}`]));

    const objects = sheetItem.variations.map((v) => {
      const vs = shape.variations[v.name];
      const tempId = tempIdByName.get(v.name)!;
      if (!vs) {
        problems.push(`${label}: no existing item has a "${v.name}" variation to copy, so it has to be made by hand in Square.`);
        return null;
      }

      let priceCents: number | null = null;
      if (vs.pricingType === "FIXED_PRICING") {
        const given = prices[priceKey(sheetItem.packaging, v.name)];
        priceCents = given ?? vs.usualPriceCents;
        if (priceCents == null || !Number.isInteger(priceCents) || priceCents <= 0) {
          problems.push(`${label}: "${v.name}" needs a price.`);
          return null;
        }
      }

      let conversion: Record<string, string> | undefined;
      if (vs.conversion) {
        const from = tempIdByName.get(vs.conversion.fromVariation);
        if (!from) {
          problems.push(`${label}: "${v.name}" is sold out of "${vs.conversion.fromVariation}", which is not being created.`);
          return null;
        }
        conversion = { stockable_item_variation_id: from, stockable_quantity: vs.conversion.quantity, nonstockable_quantity: "1" };
      }

      planned.push({
        tempId,
        name: v.name,
        priceCents,
        linked: v.linked,
        takesStockFrom: vs.conversion ? { name: vs.conversion.fromVariation, quantity: vs.conversion.quantity } : null,
      });

      return {
        type: "ITEM_VARIATION",
        id: tempId,
        present_at_all_locations: true,
        item_variation_data: {
          item_id: itemTempId,
          name: v.name,
          pricing_type: vs.pricingType,
          ...(priceCents != null ? { price_money: { amount: priceCents, currency: "USD" } } : {}),
          track_inventory: vs.trackInventory,
          ...(vs.measurementUnitId ? { measurement_unit_id: vs.measurementUnitId } : {}),
          sellable: vs.sellable,
          stockable: vs.stockable,
          ...(conversion ? { stockable_conversion: conversion } : {}),
          ...(vs.optionValues.length > 0 ? { item_option_values: vs.optionValues } : {}),
        },
      };
    });

    if (problems.length > 0) {
      plan.problems.push(...problems);
      continue;
    }

    plan.items.push({ packaging: sheetItem.packaging, tempId: itemTempId, itemName: sheetItem.itemName, variations: planned });
    plan.objects.push({
      type: "ITEM",
      id: itemTempId,
      present_at_all_locations: true,
      item_data: {
        name: sheetItem.itemName,
        is_taxable: true,
        tax_ids: shape.taxIds,
        ...(shape.productType ? { product_type: shape.productType } : {}),
        categories: shape.categoryIds.map((id) => ({ id })),
        reporting_category: { id: shape.reportingCategoryId },
        ...(shape.itemOptionIds.length > 0 ? { item_options: shape.itemOptionIds.map((id) => ({ item_option_id: id })) } : {}),
        variations: objects,
      },
    });
  }

  return plan;
}

/** Live or archived items whose name is taken — creating a second would be a duplicate. */
export function nameClashes(itemNames: readonly string[], existing: readonly SqItem[]): string[] {
  const taken = new Set(
    existing.filter((i) => !i.is_deleted).map((i) => (i.item_data?.name ?? "").replace(/\s+/g, " ").trim().toLowerCase()),
  );
  return itemNames.filter((n) => taken.has(n.replace(/\s+/g, " ").trim().toLowerCase()));
}
