import { describe, it, expect } from "vitest";
import { commonTaxesByCategory, pendingSquareSetup } from "./squareSetup";
import type { CellVariation, ColumnDef, GridRow } from "./squareMappingGrid";

const columns: ColumnDef[] = [
  { key: "draft", label: "Draft", type: "draft", volumeFlOz: null, format: null },
  { key: "keg|1984", label: "1/2 Keg", type: "keg", volumeFlOz: 1984, format: "loose" },
  { key: "can|16|4-pack", label: "16oz 4-Pack", type: "can", volumeFlOz: 16, format: "4-pack" },
];

function v(over: Partial<CellVariation> = {}): CellVariation {
  return {
    variationId: "pv-1", variationName: "1/2 Keg", linkId: null, linkedSquareCatalogVariationId: null,
    linkedSquareName: null, suggestion: null, ignored: false, ignoreId: null, shared: null, ...over,
  };
}

function row(id: string, name: string, cells: GridRow["cells"]): GridRow {
  return { recipeId: id, recipeName: name, recipePartnerName: null, cells };
}

describe("pendingSquareSetup", () => {
  it("lists a new beer with everything to create", () => {
    const grid = {
      columns,
      rows: [row("r1", "Shadow Forge", {
        draft: { variations: [v({ variationId: "draft", variationName: "Draft" })] },
        "keg|1984": { variations: [v()] },
        "can|16|4-pack": null,
      })],
    };
    const [beer] = pendingSquareSetup(grid, { taxesByCategory: { Draft: ["General Sales Tax"] } });
    expect(beer.missing.map((m) => m.label)).toEqual(["Draft", "1/2 Keg"]);
    expect(beer.missing[0]).toMatchObject({ packaging: "draft", variationId: null, hasMatch: false });
    expect(beer.missing[1]).toMatchObject({ packaging: "keg", variationId: "pv-1" });
    expect(beer.sheet.map((i) => i.itemName)).toEqual(["Shadow Forge", "Shadow Forge (Keg)"]);
    expect(beer.sheet[0].taxes).toEqual(["General Sales Tax"]);
  });

  it("leaves out a beer once everything is linked or ignored", () => {
    const grid = {
      columns,
      rows: [row("r1", "Done Beer", {
        draft: { variations: [v({ variationId: "draft", linkId: "l1" })] },
        "keg|1984": { variations: [v({ ignored: true, ignoreId: "i1" })] },
        "can|16|4-pack": null,
      })],
    };
    expect(pendingSquareSetup(grid)).toEqual([]);
  });

  it("asks only for a confirmation when the item is already in Square", () => {
    const suggestion = { squareCatalogVariationId: null, squareVariationId: "SQV", squareItemId: "SQI", squareName: "Shadow Forge (Keg) · 1/2 Keg", confidence: "high" as const };
    const grid = {
      columns,
      rows: [row("r1", "Shadow Forge", {
        draft: { variations: [v({ variationId: "draft", linkId: "l1" })] },
        "keg|1984": { variations: [v({ suggestion })] },
        "can|16|4-pack": null,
      })],
    };
    const [beer] = pendingSquareSetup(grid);
    expect(beer.linked).toBe(1);
    expect(beer.missing[0]).toMatchObject({
      hasMatch: true,
      match: { squareVariationId: "SQV", squareItemId: "SQI", itemName: "Shadow Forge (Keg)", variationName: "1/2 Keg" },
    });
    expect(beer.sheet).toEqual([]);
  });

  it("does not treat a weak guess as found", () => {
    const suggestion = { squareCatalogVariationId: null, squareVariationId: "SQV", squareItemId: "SQI", squareName: "Shadow Lager · Draft", confidence: "medium" as const };
    const grid = { columns, rows: [row("r1", "Shadow Forge", { draft: { variations: [v({ variationId: "draft", suggestion })] }, "keg|1984": null, "can|16|4-pack": null })] };
    const [beer] = pendingSquareSetup(grid);
    expect(beer.missing[0].hasMatch).toBe(false);
    expect(beer.sheet).toHaveLength(1);
  });

  it("skips a retired beer", () => {
    const grid = { columns, rows: [row("r1", "Old Ale", { draft: { variations: [v({ variationId: "draft" })] }, "keg|1984": null, "can|16|4-pack": null })] };
    expect(pendingSquareSetup(grid, { retired: new Set(["r1"]) })).toEqual([]);
  });
});

describe("commonTaxesByCategory", () => {
  it("takes the set most items in a category share", () => {
    const gst = { name: "General Sales Tax" };
    const food = { name: "Prepared Food & Beverage Tax" };
    expect(
      commonTaxesByCategory([
        { category_name: "Draft", applicable_taxes: [gst, food] },
        { category_name: "Draft", applicable_taxes: [food, gst] },
        { category_name: "Draft", applicable_taxes: [gst] },
        { category_name: "Kegs", applicable_taxes: [gst] },
        { category_name: "Cans", applicable_taxes: null },
        { category_name: null, applicable_taxes: [gst] },
      ]),
    ).toEqual({ Draft: ["General Sales Tax", "Prepared Food & Beverage Tax"], Kegs: ["General Sales Tax"] });
  });
});
