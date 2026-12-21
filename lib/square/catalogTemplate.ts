// lib/square/catalogTemplate.ts
//
// The one shape a beer takes in Square.
//
// Nobody wrote this template down; it is what 27 draft items, 27 keg items and
// 18 can items in the live catalog already have in common. It matters more than
// it looks, because three things in the app READ these names:
//
//   * the can inventory push picks the variation it writes to by the text before
//     " - " in the variation name (lib/production/reconcileSquareCanInventory.ts);
//   * a variation's unit and volume are parsed out of its name the first time it
//     is mirrored (lib/square/catalogUnits.ts);
//   * link suggestions only look inside categories called exactly Draft, Kegs
//     and Cans (lib/production/squareMappingGrid.ts).
//
// So a name typed slightly differently in the Square Dashboard is not a cosmetic
// problem. This file is the single statement of what the names are: the setup
// sheet tells the taproom manager to type exactly these, and an item named
// exactly this is linked without anyone picking it from a list.

export type TemplatePackaging = "draft" | "keg" | "can";

/** Square category each packaging's item lives in (under Beer). */
export const TEMPLATE_CATEGORY: Record<TemplatePackaging, string> = {
  draft: "Draft",
  keg: "Kegs",
  can: "Cans",
};

const ITEM_SUFFIX: Record<TemplatePackaging, string> = {
  draft: "",
  keg: " (Keg)",
  can: " (Cans)",
};

const KEG_NAME: Record<number, string> = {
  1984: "1/2 Keg",
  992: "1/4 Keg",
  661: "1/6 Keg",
  440: "1/8 Keg",
};

const PACK_NAME: Record<string, string> = {
  "4-pack": "4-Pack",
  "6-pack": "6-Pack",
  case: "Case",
};

/** The stock variation of a draft item — the one the app links and counts in fl oz. */
export const DRAFT_STOCK_VARIATION = "Draft";
/** The can variant used when a beer has one label. */
export const DEFAULT_CAN_VARIANT = "Regular";
/** Pours a draft item is sold in. The 34oz pitcher is optional. */
export const DRAFT_POUR_SIZES_OZ = [5, 10, 16, 34] as const;

export interface TemplateSlot {
  packaging: TemplatePackaging;
  /** Container volume: 1984 for a half keg, 16 for a 16oz can. Null for draft. */
  volumeFlOz: number | null;
  /** loose | 4-pack | 6-pack | case. Null for draft and kegs. */
  format: string | null;
}

function clean(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/** "Epic Hazy IPA" / "Epic Hazy IPA (Keg)" / "Epic Hazy IPA (Cans)". */
export function templateItemName(beerName: string, packaging: TemplatePackaging): string {
  return `${clean(beerName)}${ITEM_SUFFIX[packaging]}`;
}

/**
 * "Draft" / "1/2 Keg" / "Regular" / "Regular - 16oz 4-Pack".
 * Null when the slot is a size the template has no name for.
 */
export function templateVariationName(slot: TemplateSlot, canVariant: string = DEFAULT_CAN_VARIANT): string | null {
  if (slot.packaging === "draft") return DRAFT_STOCK_VARIATION;
  if (slot.volumeFlOz == null) return null;
  if (slot.packaging === "keg") return KEG_NAME[slot.volumeFlOz] ?? null;
  if (!slot.format || slot.format === "loose") return clean(canVariant);
  const pack = PACK_NAME[slot.format];
  return pack ? `${clean(canVariant)} - ${slot.volumeFlOz}oz ${pack}` : null;
}

export function draftPourVariationName(oz: number): string {
  return `${DRAFT_STOCK_VARIATION} - ${oz}oz`;
}

function key(s: string): string {
  return clean(s).toLowerCase();
}

/**
 * The Square variation that is, by name, exactly this beer's item for this
 * slot — or null. Exact means the item name, the variation name and the
 * category all match the template, ignoring only case and stray spaces. Two
 * matches is not a match: a duplicate item is a question for a person.
 */
export function matchTemplate<V extends { itemName: string; variationName: string; categoryName: string | null }>(
  beerName: string,
  slot: TemplateSlot,
  sqVars: readonly V[],
): V | null {
  const wantVariation = templateVariationName(slot);
  if (!wantVariation) return null;
  const wantItem = key(templateItemName(beerName, slot.packaging));
  const wantCategory = TEMPLATE_CATEGORY[slot.packaging];
  const hits = sqVars.filter(
    (v) => v.categoryName === wantCategory && key(v.itemName) === wantItem && key(v.variationName) === key(wantVariation),
  );
  return hits.length === 1 ? hits[0] : null;
}

// ── The setup sheet ───────────────────────────────────────────────────────────

export interface SheetVariation {
  name: string;
  /** What the manager decides: nothing else on the line is a choice. */
  price: "set the price" | "no price";
  /** How Square should count it. */
  stock: string;
  /** True for the lines the app links; pours are created but not linked. */
  linked: boolean;
}

export interface SheetItem {
  packaging: TemplatePackaging;
  itemName: string;
  category: string;
  /** Tax names to switch on, as they are called in Square. Empty = not known. */
  taxes: string[];
  variations: SheetVariation[];
}

/**
 * Exactly what to create in Square for the given slots of one beer: one item
 * per packaging, with the variations in the order Square should list them.
 */
export function buildSetupSheet(
  beerName: string,
  slots: readonly TemplateSlot[],
  taxesByCategory: Readonly<Record<string, string[]>> = {},
): SheetItem[] {
  const items: SheetItem[] = [];
  for (const packaging of ["draft", "keg", "can"] as const) {
    const mine = slots.filter((s) => s.packaging === packaging);
    if (mine.length === 0) continue;
    const category = TEMPLATE_CATEGORY[packaging];

    let variations: SheetVariation[];
    if (packaging === "draft") {
      variations = [
        { name: DRAFT_STOCK_VARIATION, price: "no price", stock: "Track stock, counted in fl oz. This is the keg on the tap line.", linked: true },
        ...DRAFT_POUR_SIZES_OZ.map((oz): SheetVariation => ({
          name: draftPourVariationName(oz),
          price: "set the price",
          stock: oz === 34 ? "A pour. Optional (pitcher)." : "A pour. Sold from the Draft stock.",
          linked: false,
        })),
      ];
    } else {
      const seen = new Set<string>();
      variations = [];
      const ordered = [...mine].sort((a, b) =>
        packaging === "keg"
          ? (b.volumeFlOz ?? 0) - (a.volumeFlOz ?? 0)
          : (a.volumeFlOz ?? 0) - (b.volumeFlOz ?? 0) || formatRank(a.format) - formatRank(b.format),
      );
      for (const slot of ordered) {
        const name = templateVariationName(slot);
        if (!name || seen.has(name)) continue;
        seen.add(name);
        variations.push({ name, price: "set the price", stock: "Track stock, counted each.", linked: true });
      }
    }

    if (variations.length === 0) continue;
    items.push({
      packaging,
      itemName: templateItemName(beerName, packaging),
      category: `Beer › ${category}`,
      taxes: taxesByCategory[category] ?? [],
      variations,
    });
  }
  return items;
}

function formatRank(format: string | null): number {
  return format === "loose" || !format ? 0 : format === "4-pack" ? 1 : format === "6-pack" ? 2 : 3;
}
