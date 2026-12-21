import { describe, it, expect } from "vitest";
import { selectDeadLinks, findDeadLinks, type LinkRow } from "./linkHealth";

function link(over: Partial<LinkRow> = {}): LinkRow {
  return {
    id: "L1",
    recipe_id: "R1",
    packaging: "can",
    item_name: "Epic Hazy IPA (Cans)",
    variation_name: "Regular",
    square_variation_id: "SQ-LIVE",
    ...over,
  };
}

describe("selectDeadLinks", () => {
  it("passes a link whose variation is live", () => {
    const dead = selectDeadLinks([link()], new Set(["SQ-LIVE"]), new Set(["SQ-LIVE"]));
    expect(dead).toEqual([]);
  });

  it("flags a variation the mirror knows and has marked deleted", () => {
    const dead = selectDeadLinks(
      [link({ square_variation_id: "SQ-GONE" })],
      new Set(["SQ-LIVE"]),
      new Set(["SQ-LIVE", "SQ-GONE"]),
    );
    expect(dead).toEqual([
      expect.objectContaining({ squareVariationId: "SQ-GONE", reason: "deleted_in_square" }),
    ]);
  });

  // Distinguished from the above because the fix differs: this one may just mean
  // the catalog sync has not run since the mapping was made.
  it("flags a variation the mirror has never seen, with a different reason", () => {
    const dead = selectDeadLinks(
      [link({ square_variation_id: "SQ-UNKNOWN" })],
      new Set(["SQ-LIVE"]),
      new Set(["SQ-LIVE"]),
    );
    expect(dead).toEqual([
      expect.objectContaining({ squareVariationId: "SQ-UNKNOWN", reason: "missing_from_catalog" }),
    ]);
  });

  it("carries enough context to re-map without another lookup", () => {
    const [d] = selectDeadLinks(
      [link({ id: "L9", recipe_id: "R9", packaging: "keg", item_name: "Spring Bock (Keg)", variation_name: "1/2 Keg", square_variation_id: "SQ-X" })],
      new Set(),
      new Set(),
    );
    expect(d).toEqual({
      linkId: "L9",
      recipeId: "R9",
      packaging: "keg",
      itemName: "Spring Bock (Keg)",
      variationName: "1/2 Keg",
      squareVariationId: "SQ-X",
      reason: "missing_from_catalog",
    });
  });

  it("returns every dead link, not just the first", () => {
    const dead = selectDeadLinks(
      [
        link({ id: "A", square_variation_id: "SQ-LIVE" }),
        link({ id: "B", square_variation_id: "SQ-GONE-1" }),
        link({ id: "C", square_variation_id: "SQ-GONE-2" }),
      ],
      new Set(["SQ-LIVE"]),
      new Set(["SQ-LIVE", "SQ-GONE-1"]),
    );
    expect(dead.map((d) => [d.linkId, d.reason])).toEqual([
      ["B", "deleted_in_square"],
      ["C", "missing_from_catalog"],
    ]);
  });
});

describe("findDeadLinks", () => {
  function db(links: LinkRow[], vars: { square_variation_id: string; is_deleted: boolean | null }[]) {
    return {
      from: (t: string) => ({
        select: () =>
          t === "recipe_square_links"
            ? { data: links, error: null }
            : { data: vars, error: null },
      }),
    };
  }

  it("treats a null is_deleted as live", () => {
    const out = findDeadLinks(db([link()], [{ square_variation_id: "SQ-LIVE", is_deleted: null }]));
    return expect(out).resolves.toEqual([]);
  });

  it("resolves the two dead reasons off one mirror read", async () => {
    const out = await findDeadLinks(
      db(
        [
          link({ id: "A", square_variation_id: "SQ-LIVE" }),
          link({ id: "B", square_variation_id: "SQ-DEAD" }),
          link({ id: "C", square_variation_id: "SQ-NEVER" }),
        ],
        [
          { square_variation_id: "SQ-LIVE", is_deleted: false },
          { square_variation_id: "SQ-DEAD", is_deleted: true },
        ],
      ),
    );
    expect(out.map((d) => [d.linkId, d.reason])).toEqual([
      ["B", "deleted_in_square"],
      ["C", "missing_from_catalog"],
    ]);
  });

  it("surfaces a query failure rather than reporting every link healthy", async () => {
    const failing = {
      from: () => ({ select: () => ({ data: null, error: { message: "boom" } }) }),
    };
    await expect(findDeadLinks(failing)).rejects.toThrow("boom");
  });
});

// ── selectLinkFindings ────────────────────────────────────────────────────────

import { selectLinkFindings, type HealthItem, type HealthLink, type HealthVariation } from "./linkHealth";

describe("selectLinkFindings", () => {
  const items: HealthItem[] = [
    { id: "i-live", square_item_id: "SQ-LIVE", item_name: "Vienna Lager (Keg)", category_name: "Kegs", is_archived: false, is_deleted: false },
    { id: "i-arch", item_name: "Winter Porter", category_name: "Draft", is_archived: true, is_deleted: false },
    { id: "i-flight", square_item_id: "SQ-FLIGHT", item_name: "Beer Flight", category_name: "Draft", is_archived: false, is_deleted: false },
    { id: "i-merch", item_name: "Hat", category_name: "Merch", is_archived: false, is_deleted: false },
  ];
  const v = (id: string, item: string, name: string, over: Partial<HealthVariation> = {}): HealthVariation =>
    ({ square_variation_id: id, variation_name: name, is_deleted: false, stockable: true, excluded: false, catalog_item_id: item, ...over });
  const variations = [
    v("half", "i-live", "1/2 Keg"),
    v("sixth", "i-live", "1/6 Keg"),
    v("wp", "i-arch", "Draft"),
    v("flight", "i-flight", "Flight"),
    v("flight-pour", "i-flight", "Taster", { stockable: false }),
    v("hat", "i-merch", "One size"),
  ];
  const l = (id: string, recipe: string, sq: string, over: Partial<HealthLink> = {}): HealthLink =>
    ({ id, recipe_id: recipe, packaging: "keg", variation_id: `pv-${id}`, item_name: "Vienna Lager (Keg)", variation_name: "1/2 Keg", square_variation_id: sq, ...over });
  const names = new Map([["vienna", "Vienna Lager"], ["marzen", "Märzen"], ["wp", "Winter Porter"]]);
  const base = { variations, items, beerNameById: names, declared: new Set<string>(), retired: new Set<string>() };

  it("flags a link to an archived item, unless the beer is retired", () => {
    const links = [l("a", "wp", "wp", { packaging: "draft", variation_id: null, item_name: "Winter Porter", variation_name: "Draft" })];
    expect(selectLinkFindings({ ...base, links }).archived).toEqual([
      { linkId: "a", recipeId: "wp", beer: "Winter Porter", packaging: "draft", squareName: "Winter Porter · Draft" },
    ]);
    expect(selectLinkFindings({ ...base, links, retired: new Set(["wp"]) }).archived).toEqual([]);
  });

  it("flags two packagings of one beer on one button until it is declared", () => {
    const links = [l("a", "vienna", "half"), l("b", "vienna", "half")];
    expect(selectLinkFindings({ ...base, links }).undeclared).toEqual([
      { recipeId: "vienna", beer: "Vienna Lager", squareName: "Vienna Lager (Keg) · 1/2 Keg", packagings: 2 },
    ]);
    expect(selectLinkFindings({ ...base, links, declared: new Set(["vienna\thalf"]) }).undeclared).toEqual([]);
  });

  it("lists a button shared by two beers as a question, not a fault", () => {
    const found = selectLinkFindings({ ...base, links: [l("a", "vienna", "half"), l("b", "marzen", "half")] });
    expect(found.crossRecipe).toEqual([{ squareVariationId: "half", squareName: "Vienna Lager (Keg) · 1/2 Keg", beers: ["Märzen", "Vienna Lager"] }]);
    expect(found.undeclared).toEqual([]);
  });

  it("lists live beer items nothing is linked to, by their stock variations only", () => {
    const found = selectLinkFindings({ ...base, links: [l("a", "vienna", "half")] });
    expect(found.unlinked).toEqual([
      { squareItemId: "SQ-FLIGHT", itemName: "Beer Flight", category: "Draft", variations: ["Flight"] },
      { squareItemId: "SQ-LIVE", itemName: "Vienna Lager (Keg)", category: "Kegs", variations: ["1/6 Keg"] },
    ]);
    expect(found.dismissed).toEqual([]);
  });

  it("leaves out an item marked not a beer, and says which so it can be undone", () => {
    const found = selectLinkFindings({ ...base, links: [l("a", "vienna", "half")], dismissed: new Set(["SQ-FLIGHT"]) });
    expect(found.unlinked.map((u) => u.itemName)).toEqual(["Vienna Lager (Keg)"]);
    expect(found.dismissed).toEqual([{ squareItemId: "SQ-FLIGHT", itemName: "Beer Flight" }]);
  });

  it("forgets a dismissal once the item is linked", () => {
    const links = [l("a", "vienna", "half"), l("c", "marzen", "flight")];
    expect(selectLinkFindings({ ...base, links, dismissed: new Set(["SQ-FLIGHT"]) }).dismissed).toEqual([]);
  });

  it("is silent when everything is in order", () => {
    const links = [l("a", "vienna", "half"), l("b", "vienna", "sixth"), l("c", "marzen", "flight")];
    expect(selectLinkFindings({ ...base, links })).toEqual({ archived: [], undeclared: [], crossRecipe: [], unlinked: [], dismissed: [] });
  });
});
