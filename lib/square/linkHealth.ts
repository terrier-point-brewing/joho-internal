// lib/square/linkHealth.ts
//
// Is a recipe→Square mapping still pointed at something that exists?
//
// Square catalog objects are deleted and recreated by people working in the
// Square dashboard, and a recreated variation gets a NEW id. The app never writes
// to the Square catalog, so it cannot prevent this — it can only notice. Nothing
// noticed for nine days: 18 of 108 links pointed at variations that 404, reads
// against them returned nothing (which the caller read as "zero on hand"), and
// writes against them were accepted by Square without applying, so every failure
// looked like a success.
//
// Liveness is derived from the catalog mirror rather than from a Square round
// trip: the sync marks `is_deleted` on anything `/catalog/list` stops returning,
// so a link is dead when its variation has no live mirror row.

/** A mapping whose Square variation no longer exists. */
export interface DeadLink {
  linkId: string;
  recipeId: string;
  packaging: string;
  itemName: string | null;
  variationName: string | null;
  squareVariationId: string;
  /**
   * `deleted_in_square` — the mirror knows this variation and has flagged it gone.
   * `missing_from_catalog` — the mirror has never seen it at all, which means
   * either the sync has not run since it was mapped, or it was mapped by hand to
   * an id that was never real. Both need a human; they are distinguished so the
   * first can be resolved by running a sync.
   */
  reason: "deleted_in_square" | "missing_from_catalog";
}

export interface LinkRow {
  id: string;
  recipe_id: string;
  packaging: string;
  item_name: string | null;
  variation_name: string | null;
  square_variation_id: string;
}

/**
 * PURE: which links point at a variation that is not live?
 *
 * `liveVariationIds` is every non-deleted variation in the mirror;
 * `knownVariationIds` is every mirror row including deleted ones, and is what
 * separates "flagged as deleted" from "never seen".
 */
export function selectDeadLinks(
  links: LinkRow[],
  liveVariationIds: ReadonlySet<string>,
  knownVariationIds: ReadonlySet<string>,
): DeadLink[] {
  const dead: DeadLink[] = [];
  for (const l of links) {
    if (liveVariationIds.has(l.square_variation_id)) continue;
    dead.push({
      linkId: l.id,
      recipeId: l.recipe_id,
      packaging: l.packaging,
      itemName: l.item_name,
      variationName: l.variation_name,
      squareVariationId: l.square_variation_id,
      reason: knownVariationIds.has(l.square_variation_id)
        ? "deleted_in_square"
        : "missing_from_catalog",
    });
  }
  return dead;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = { from: (t: string) => any };

/**
 * Every mapping currently pointed at a variation that is not live in Square.
 * Reads the mirror only — no Square API call — so it is cheap enough to run on
 * every reconcile and to serve to the taproom Inventory tab.
 */
export async function findDeadLinks(db: Db): Promise<DeadLink[]> {
  const { data: links, error: linkErr } = await db
    .from("recipe_square_links")
    .select("id, recipe_id, packaging, item_name, variation_name, square_variation_id");
  if (linkErr) throw new Error(linkErr.message);

  const { data: vars, error: varErr } = await db
    .from("square_catalog_variations")
    .select("square_variation_id, is_deleted");
  if (varErr) throw new Error(varErr.message);

  const live = new Set<string>();
  const known = new Set<string>();
  for (const v of (vars ?? []) as { square_variation_id: string; is_deleted: boolean | null }[]) {
    known.add(v.square_variation_id);
    if (!v.is_deleted) live.add(v.square_variation_id);
  }

  return selectDeadLinks((links ?? []) as LinkRow[], live, known);
}

// ── Standing checks on links that still point at something ───────────────────
//
// A dead link (above) is the loud failure. These are the quiet ones, each found
// in production on 2026-12-21 with nothing reporting it:
//
//   archived      the Square item still exists but has been archived, so it
//                 cannot be sold and its count means nothing;
//   undeclared    two packagings of ONE beer sell from one Square button with no
//                 fungible record saying that is intended, so nothing decides
//                 which packaging a sale drains;
//   crossRecipe   one Square button is linked from TWO beers. Sometimes that is
//                 deliberate (one liquid sold under one name), so it is a
//                 question, not a fault;
//   unlinked      a live item in a beer category that no beer is linked to: its
//                 sales drain no stock. Also sometimes deliberate (a flight).
//
// The first two are faults and go to Home. The last two are listed on the
// mappings screen for a person to look at, because the app cannot tell a
// deliberate one from a mistake and an alert nobody can clear trains people to
// ignore the list.

export interface HealthLink {
  id: string;
  recipe_id: string;
  packaging: string;
  variation_id: string | null;
  item_name: string | null;
  variation_name: string | null;
  square_variation_id: string;
}

export interface HealthVariation {
  square_variation_id: string;
  variation_name: string | null;
  is_deleted: boolean | null;
  stockable: boolean | null;
  excluded: boolean | null;
  catalog_item_id: string | null;
}

export interface HealthItem {
  id: string;
  square_item_id?: string | null;
  item_name: string;
  category_name: string | null;
  is_archived: boolean | null;
  is_deleted: boolean | null;
}

export interface LinkFindings {
  archived: { linkId: string; recipeId: string; beer: string; packaging: string; squareName: string }[];
  undeclared: { recipeId: string; beer: string; squareName: string; packagings: number }[];
  crossRecipe: { squareVariationId: string; squareName: string; beers: string[] }[];
  unlinked: { squareItemId: string | null; itemName: string; category: string; variations: string[] }[];
  /** Items someone has marked "not a beer link"; left out of `unlinked`. */
  dismissed: { squareItemId: string; itemName: string }[];
}

const BEER_CATEGORIES = new Set(["Draft", "Kegs", "Cans"]);

function squareName(item: string | null | undefined, variation: string | null | undefined): string {
  return `${item ?? "An item"}${variation ? ` · ${variation}` : ""}`;
}

/** PURE. `declared` holds `${recipeId}\t${squareVariationId}` for every fungible record. */
export function selectLinkFindings(input: {
  links: readonly HealthLink[];
  variations: readonly HealthVariation[];
  items: readonly HealthItem[];
  beerNameById: ReadonlyMap<string, string>;
  declared: ReadonlySet<string>;
  retired: ReadonlySet<string>;
  /** Square item ids marked "not a beer link". */
  dismissed?: ReadonlySet<string>;
}): LinkFindings {
  const { links, variations, items, beerNameById, declared, retired } = input;
  const dismissed = input.dismissed ?? new Set<string>();
  const itemById = new Map(items.map((i) => [i.id, i]));
  const varById = new Map(variations.map((v) => [v.square_variation_id, v]));
  const beer = (id: string) => beerNameById.get(id) ?? "A beer";
  const active = links.filter((l) => !retired.has(l.recipe_id));

  const archived: LinkFindings["archived"] = [];
  for (const l of active) {
    const v = varById.get(l.square_variation_id);
    if (!v || v.is_deleted) continue; // a dead link; selectDeadLinks reports it
    const item = v.catalog_item_id ? itemById.get(v.catalog_item_id) : undefined;
    if (!item || !(item.is_archived || item.is_deleted)) continue;
    archived.push({ linkId: l.id, recipeId: l.recipe_id, beer: beer(l.recipe_id), packaging: l.packaging, squareName: squareName(item.item_name, v.variation_name) });
  }

  const bySku = new Map<string, HealthLink[]>();
  const byButton = new Map<string, HealthLink[]>();
  for (const l of active) {
    const sku = `${l.recipe_id}\t${l.square_variation_id}`;
    bySku.set(sku, [...(bySku.get(sku) ?? []), l]);
    byButton.set(l.square_variation_id, [...(byButton.get(l.square_variation_id) ?? []), l]);
  }

  const undeclared: LinkFindings["undeclared"] = [];
  for (const [sku, group] of bySku) {
    const packagings = new Set(group.map((l) => l.variation_id ?? l.packaging)).size;
    if (packagings < 2 || declared.has(sku)) continue;
    undeclared.push({ recipeId: group[0].recipe_id, beer: beer(group[0].recipe_id), squareName: squareName(group[0].item_name, group[0].variation_name), packagings });
  }

  const crossRecipe: LinkFindings["crossRecipe"] = [];
  for (const [squareVariationId, group] of byButton) {
    const recipes = [...new Set(group.map((l) => l.recipe_id))];
    if (recipes.length < 2) continue;
    crossRecipe.push({ squareVariationId, squareName: squareName(group[0].item_name, group[0].variation_name), beers: recipes.map(beer).sort() });
  }

  // Every link counts here, a retired beer's included: its item is accounted for.
  const linked = new Set(links.map((l) => l.square_variation_id));
  const unlinkedByItem = new Map<string, LinkFindings["unlinked"][number]>();
  // Only a dismissal that is still doing something is reported: once the item
  // is linked, archived or deleted it drops out here by itself.
  const dismissedByItem = new Map<string, LinkFindings["dismissed"][number]>();
  for (const v of variations) {
    if (v.is_deleted || v.stockable === false || v.excluded || linked.has(v.square_variation_id)) continue;
    const item = v.catalog_item_id ? itemById.get(v.catalog_item_id) : undefined;
    if (!item || item.is_archived || item.is_deleted || !item.category_name || !BEER_CATEGORIES.has(item.category_name)) continue;
    if (item.square_item_id && dismissed.has(item.square_item_id)) {
      dismissedByItem.set(item.square_item_id, { squareItemId: item.square_item_id, itemName: item.item_name });
      continue;
    }
    const entry = unlinkedByItem.get(item.id) ?? { squareItemId: item.square_item_id ?? null, itemName: item.item_name, category: item.category_name, variations: [] };
    entry.variations.push(v.variation_name ?? "");
    unlinkedByItem.set(item.id, entry);
  }

  const byName = <T,>(key: (x: T) => string) => (a: T, b: T) => key(a).localeCompare(key(b));
  return {
    archived: archived.sort(byName((x) => x.beer)),
    undeclared: undeclared.sort(byName((x) => x.beer + x.squareName)),
    crossRecipe: crossRecipe.sort(byName((x) => x.squareName)),
    unlinked: [...unlinkedByItem.values()].sort(byName((x) => x.itemName)),
    dismissed: [...dismissedByItem.values()].sort(byName((x) => x.itemName)),
  };
}

/** Reads the mirror only — no Square call. */
export async function findLinkFindings(db: Db): Promise<LinkFindings> {
  const [links, variations, items, recipes, fungible, retired, dismissed] = await Promise.all([
    db.from("recipe_square_links").select("id, recipe_id, packaging, variation_id, item_name, variation_name, square_variation_id"),
    db.from("square_catalog_variations").select("square_variation_id, variation_name, is_deleted, stockable, excluded, catalog_item_id").limit(5000),
    db.from("square_catalog_items").select("id, square_item_id, item_name, category_name, is_archived, is_deleted").limit(5000),
    db.from("recipes").select("id, beer_name"),
    db.from("square_fungible_skus").select("recipe_id, square_variation_id"),
    db.from("taproom_recipe_settings").select("recipe_id").eq("is_retired", true),
    db.from("square_link_dismissals").select("square_item_id"),
  ]);
  for (const r of [links, variations, items, recipes, fungible, retired, dismissed]) {
    if (r.error) throw new Error(r.error.message);
  }
  return selectLinkFindings({
    links: (links.data ?? []) as HealthLink[],
    variations: (variations.data ?? []) as HealthVariation[],
    items: (items.data ?? []) as HealthItem[],
    beerNameById: new Map(((recipes.data ?? []) as { id: string; beer_name: string }[]).map((r) => [r.id, r.beer_name])),
    declared: new Set(((fungible.data ?? []) as { recipe_id: string; square_variation_id: string }[]).map((f) => `${f.recipe_id}\t${f.square_variation_id}`)),
    retired: new Set(((retired.data ?? []) as { recipe_id: string }[]).map((r) => r.recipe_id)),
    dismissed: new Set(((dismissed.data ?? []) as { square_item_id: string }[]).map((d) => d.square_item_id)),
  });
}
