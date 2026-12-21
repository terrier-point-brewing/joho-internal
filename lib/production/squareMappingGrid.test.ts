// lib/production/squareMappingGrid.test.ts
import { describe, it, expect } from "vitest";
import { autoSuggest, templateSuggest, deriveColumns, buildGrid } from "./squareMappingGrid";
import type { RpvRow, SquareCatalogVariationFlat, LinkRow, IgnoreRow } from "./squareMappingGrid";

// ── autoSuggest ───────────────────────────────────────────────────────────────

const sqVars: SquareCatalogVariationFlat[] = [
  { squareVariationId: "sv1", squareItemId: "si1", itemName: "Epic Hazy IPA", variationName: "4-Pack", categoryName: "Cans", volumeFlOzPerUnit: 16 },
  { squareVariationId: "sv2", squareItemId: "si2", itemName: "Epic Hazy IPA", variationName: "Loose", categoryName: "Cans", volumeFlOzPerUnit: 16 },
  { squareVariationId: "sv3", squareItemId: "si3", itemName: "Some Other Beer", variationName: "1/2 BBL", categoryName: "Kegs", volumeFlOzPerUnit: 1984 },
  { squareVariationId: "sv4", squareItemId: "si4", itemName: "Epic Hazy", variationName: "Case", categoryName: "Cans", volumeFlOzPerUnit: 12 },
];

describe("autoSuggest", () => {
  it("returns high-confidence when volume matches and name tokens overlap", () => {
    // +5 volume + +6 name (2 tokens) = 11 → high
    const result = autoSuggest("Epic Hazy IPA", 16, "can", null, sqVars);
    expect(result).not.toBeNull();
    expect(result!.confidence).toBe("high");
  });

  it("returns null when volume doesn't match and name tokens don't overlap", () => {
    const result = autoSuggest("Totally Unrelated", 355, "can", null, sqVars);
    expect(result).toBeNull();
  });

  it("only considers items in the correct category", () => {
    const result = autoSuggest("Epic Hazy IPA", 16, "keg", null, sqVars);
    // Only keg category: sv3 (Some Other Beer, 1984 fl oz) — name no overlap, volume no match → score 0 → null
    expect(result).toBeNull();
  });

  it("returns medium confidence when score 3–5", () => {
    // Item with null volumeFlOzPerUnit (not filtered by volume) + 1 token overlap → score 3 → medium
    const partialMatchVars: SquareCatalogVariationFlat[] = [
      { squareVariationId: "sv6", squareItemId: "si6", itemName: "Epic Something", variationName: "Loose", categoryName: "Cans", volumeFlOzPerUnit: null },
    ];
    const result = autoSuggest("Epic Hazy IPA", 999, "can", null, partialMatchVars);
    // "epic" overlap (1 token) × 3 = 3 → medium
    expect(result).not.toBeNull();
    expect(result!.confidence).toBe("medium");
  });

  it("stop words are ignored in token comparison", () => {
    // "IPA" is a stop word — only "epic" and "hazy" are content tokens
    const vars: SquareCatalogVariationFlat[] = [
      { squareVariationId: "sv5", squareItemId: "si5", itemName: "Epic Hazy", variationName: "Loose", categoryName: "Cans", volumeFlOzPerUnit: 16 },
    ];
    const result = autoSuggest("Epic Hazy IPA", 16, "can", null, vars);
    expect(result).not.toBeNull(); // should still find overlap on "epic" + "hazy"
  });
});

describe("autoSuggest pack sizes", () => {
  // Square's volume is per sold unit; the slot's is per container.
  const pace: SquareCatalogVariationFlat[] = [
    { squareVariationId: "loose", squareItemId: "i", itemName: "Pace Yourself Pilsner (Cans)", variationName: "Regular", categoryName: "Cans", volumeFlOzPerUnit: null },
    { squareVariationId: "four", squareItemId: "i", itemName: "Pace Yourself Pilsner (Cans)", variationName: "Regular - 16oz 4-Pack", categoryName: "Cans", volumeFlOzPerUnit: 64 },
    { squareVariationId: "case", squareItemId: "i", itemName: "Pace Yourself Pilsner (Cans)", variationName: "Regular - 16oz Case", categoryName: "Cans", volumeFlOzPerUnit: 384 },
  ];

  it.each([
    ["loose", "loose"],
    ["4-pack", "four"],
    ["case", "case"],
  ])("suggests the matching Square variation for a %s slot", (format, expected) => {
    expect(autoSuggest("Pace Yourself Pilsner", 16, "can", format, pace)?.squareVariationId).toBe(expected);
  });
});

// ── deriveColumns ─────────────────────────────────────────────────────────────

const makeRpv = (
  recipeId: string,
  variationId: string,
  containerType: "keg" | "can",
  volumeFlOz: number,
  format: string,
  containerName: string,
  isActive = true
): RpvRow => ({
  recipeId,
  variationId,
  containerType,
  volumeFlOz,
  format,
  containerName,
  isActive,
  partnerId: null,
  partnerName: null,
  variationName: variationId,
});

describe("deriveColumns", () => {
  it("produces draft as first column always", () => {
    const cols = deriveColumns([makeRpv("r1", "v1", "can", 16, "loose", "16oz Blank")]);
    expect(cols[0].key).toBe("draft");
    expect(cols[0].type).toBe("draft");
  });

  it("orders kegs before cans, kegs descending volume, cans ascending volume then format order", () => {
    const rpvs = [
      makeRpv("r1", "v1", "can", 12, "loose", "12oz Blank"),
      makeRpv("r1", "v2", "keg", 992, "loose", "¼ Keg"),
      makeRpv("r1", "v3", "keg", 1984, "loose", "½ Keg"),
      makeRpv("r1", "v4", "can", 16, "4-pack", "16oz Blank"),
    ];
    const cols = deriveColumns(rpvs);
    const keys = cols.map((c) => c.key);
    expect(keys[0]).toBe("draft");
    expect(keys[1]).toBe("keg|1984"); // bigger keg first
    expect(keys[2]).toBe("keg|992");
    expect(keys[3]).toBe("can|12|loose");
    expect(keys[4]).toBe("can|16|4-pack");
  });

  it("deduplicates columns (same type+vol+format from multiple recipes)", () => {
    const rpvs = [
      makeRpv("r1", "v1", "can", 16, "loose", "16oz Blank"),
      makeRpv("r2", "v2", "can", 16, "loose", "16oz Blank"),
    ];
    const cols = deriveColumns(rpvs);
    expect(cols.filter((c) => c.key === "can|16|loose").length).toBe(1);
  });

  it("keg label uses container name", () => {
    const rpvs = [makeRpv("r1", "v1", "keg", 1984, "loose", "½ Keg")];
    const cols = deriveColumns(rpvs);
    const kegCol = cols.find((c) => c.type === "keg");
    expect(kegCol?.label).toBe("½ Keg");
  });

  it("can label uses vol+format", () => {
    const rpvs = [makeRpv("r1", "v1", "can", 16, "4-pack", "16oz Blank")];
    const cols = deriveColumns(rpvs);
    const canCol = cols.find((c) => c.type === "can");
    expect(canCol?.label).toBe("16oz 4-Pack");
  });
});

// ── buildGrid ─────────────────────────────────────────────────────────────────

describe("buildGrid", () => {
  const rpvs = [makeRpv("r1", "v1", "can", 16, "4-pack", "16oz Blank")];
  const recipes = [{ id: "r1", beerName: "Epic Hazy IPA" }];
  const cols = deriveColumns(rpvs);
  const sqVarsSimple: SquareCatalogVariationFlat[] = [
    { squareVariationId: "sv1", squareItemId: "si1", itemName: "Epic Hazy IPA", variationName: "4-Pack", categoryName: "Cans", volumeFlOzPerUnit: 16 },
  ];

  it("returns null cell for draft when recipe has no draft link", () => {
    const rows = buildGrid(recipes, cols, rpvs, [], sqVarsSimple);
    const row = rows[0];
    const draftCell = row.cells["draft"];
    expect(draftCell).not.toBeNull();
    expect(draftCell!.variations.length).toBe(1);
    expect(draftCell!.variations[0].linkedSquareCatalogVariationId).toBeNull();
  });

  it("cell has null when recipe has no variation for a column", () => {
    const rpvsSingle = [makeRpv("r1", "v1", "can", 16, "4-pack", "16oz Blank")];
    const cols2 = deriveColumns([
      ...rpvsSingle,
      makeRpv("r2", "v2", "can", 12, "loose", "12oz Blank"),
    ]);
    const rows = buildGrid(
      [{ id: "r1", beerName: "Epic Hazy IPA" }],
      cols2,
      rpvsSingle,
      [],
      sqVarsSimple
    );
    expect(rows[0].cells["can|12|loose"]).toBeNull();
  });

  it("marks cell variation linked when link exists", () => {
    const links: LinkRow[] = [{
      id: "l1", recipeId: "r1", packaging: "can", variationId: "v1",
      squareCatalogVariationId: "sv1", squareVariationId: "sv1",
      variationName: "4-Pack", itemName: "Epic Hazy IPA",
    }];
    const rows = buildGrid(recipes, cols, rpvs, links, sqVarsSimple);
    const cell = rows[0].cells["can|16|4-pack"]!;
    expect(cell.variations[0].linkedSquareCatalogVariationId).toBe("sv1");
  });
});

// ── buildGrid ignore support ────────────────────────────────────────────────
describe("buildGrid ignores", () => {
  const recipes = [{ id: "r1", beerName: "Epic Hazy IPA", partnerName: null }];
  const rpvs: RpvRow[] = [
    { recipeId: "r1", variationId: "v1", containerType: "can", volumeFlOz: 16, format: "4-pack",
      containerName: "16oz Can", isActive: true, partnerId: null, partnerName: null, variationName: "Epic Hazy IPA - 16oz 4-Pack" },
  ];
  const sqVars: SquareCatalogVariationFlat[] = [
    { squareVariationId: "sv1", squareItemId: "si1", itemName: "Epic Hazy IPA", variationName: "4-Pack", categoryName: "Cans", volumeFlOzPerUnit: 16 },
  ];
  const columns = deriveColumns(rpvs);

  it("nulls the suggestion and flags a keg/can cell ignored", () => {
    const ignores: IgnoreRow[] = [{ id: "ig1", recipeId: "r1", packaging: "can", variationId: "v1" }];
    const rows = buildGrid(recipes, columns, rpvs, [], sqVars, ignores);
    const cell = rows[0].cells["can|16|4-pack"]!;
    const v = cell.variations.find((x) => x.variationId === "v1")!;
    expect(v.ignored).toBe(true);
    expect(v.ignoreId).toBe("ig1");
    expect(v.suggestion).toBeNull();
  });

  it("keys draft ignores by recipe (null variation_id)", () => {
    const ignores: IgnoreRow[] = [{ id: "ig2", recipeId: "r1", packaging: "draft", variationId: null }];
    const rows = buildGrid(recipes, columns, rpvs, [], sqVars, ignores);
    const draft = rows[0].cells["draft"]!.variations[0];
    expect(draft.ignored).toBe(true);
    expect(draft.ignoreId).toBe("ig2");
    expect(draft.suggestion).toBeNull();
  });

  it("linked wins over a stale ignore (not rendered ignored)", () => {
    const links: LinkRow[] = [{ id: "l1", recipeId: "r1", packaging: "can", variationId: "v1",
      squareCatalogVariationId: "cv1", squareVariationId: "sv1", variationName: "4-Pack", itemName: "Epic Hazy IPA" }];
    const ignores: IgnoreRow[] = [{ id: "ig3", recipeId: "r1", packaging: "can", variationId: "v1" }];
    const rows = buildGrid(recipes, columns, rpvs, links, sqVars, ignores);
    const v = rows[0].cells["can|16|4-pack"]!.variations.find((x) => x.variationId === "v1")!;
    expect(v.linkId).toBe("l1");
    expect(v.ignored).toBe(false);
    expect(v.ignoreId).toBeNull();
  });

  it("defaults ignored=false when no ignores passed", () => {
    const rows = buildGrid(recipes, columns, rpvs, [], sqVars);
    const v = rows[0].cells["can|16|4-pack"]!.variations.find((x) => x.variationId === "v1")!;
    expect(v.ignored).toBe(false);
    expect(v.ignoreId).toBeNull();
  });
});

// ── templateSuggest ───────────────────────────────────────────────────────────

describe("templateSuggest", () => {
  const catalog: SquareCatalogVariationFlat[] = [
    { squareVariationId: "pour", squareItemId: "i1", itemName: "Shadow Forge", variationName: "Draft - 16oz", categoryName: "Draft", volumeFlOzPerUnit: 16 },
    { squareVariationId: "stock", squareItemId: "i1", itemName: "Shadow Forge", variationName: "Draft", categoryName: "Draft", volumeFlOzPerUnit: null },
    { squareVariationId: "half", squareItemId: "i2", itemName: "Shadow Forge (Keg)", variationName: "1/2 Keg", categoryName: "Kegs", volumeFlOzPerUnit: null },
  ];

  it("links a draft item by its stock variation, not a pour", () => {
    expect(templateSuggest("Shadow Forge", null, "draft", null, catalog)).toMatchObject({
      squareVariationId: "stock", squareName: "Shadow Forge · Draft", confidence: "high",
    });
  });

  it("hands over to the scorer when nothing is named exactly", () => {
    expect(templateSuggest("Shadow Forge", 992, "keg", "loose", catalog)).toBeNull();
    expect(templateSuggest("Shadow", 1984, "keg", "loose", catalog)).toBeNull();
  });

  it("is what the grid suggests for a brand-new beer", () => {
    const rows = buildGrid([{ id: "r1", beerName: "Shadow Forge" }], deriveColumns([]), [], [], catalog);
    expect(rows[0].cells.draft!.variations[0].suggestion).toMatchObject({ squareVariationId: "stock", confidence: "high" });
  });
});
