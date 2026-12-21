import { describe, it, expect } from "vitest";
import { buildSetupSheet, matchTemplate, templateItemName, templateVariationName } from "./catalogTemplate";

const draft = { packaging: "draft" as const, volumeFlOz: null, format: null };
const half = { packaging: "keg" as const, volumeFlOz: 1984, format: "loose" };
const sixth = { packaging: "keg" as const, volumeFlOz: 661, format: "loose" };
const can = { packaging: "can" as const, volumeFlOz: 16, format: "loose" };
const fourPack = { packaging: "can" as const, volumeFlOz: 16, format: "4-pack" };
const caseOf = { packaging: "can" as const, volumeFlOz: 16, format: "case" };

describe("template names", () => {
  it("names the three items the way the live catalog does", () => {
    expect(templateItemName(" Shadow  Forge ", "draft")).toBe("Shadow Forge");
    expect(templateItemName("Shadow Forge", "keg")).toBe("Shadow Forge (Keg)");
    expect(templateItemName("Shadow Forge", "can")).toBe("Shadow Forge (Cans)");
  });

  it("names every variation the app links", () => {
    expect(templateVariationName(draft)).toBe("Draft");
    expect(templateVariationName(half)).toBe("1/2 Keg");
    expect(templateVariationName(sixth)).toBe("1/6 Keg");
    expect(templateVariationName(can)).toBe("Regular");
    expect(templateVariationName(fourPack)).toBe("Regular - 16oz 4-Pack");
    expect(templateVariationName(caseOf)).toBe("Regular - 16oz Case");
    expect(templateVariationName({ packaging: "can", volumeFlOz: 12, format: "6-pack" })).toBe("Regular - 12oz 6-Pack");
  });

  it("has no name for a size the template does not know", () => {
    expect(templateVariationName({ packaging: "keg", volumeFlOz: 1234, format: "loose" })).toBeNull();
    expect(templateVariationName({ packaging: "can", volumeFlOz: null, format: "case" })).toBeNull();
  });
});

describe("matchTemplate", () => {
  const sq = [
    { id: "d", itemName: "Shadow Forge", variationName: "Draft", categoryName: "Draft" },
    { id: "d10", itemName: "Shadow Forge", variationName: "Draft - 10oz", categoryName: "Draft" },
    { id: "k2", itemName: "shadow forge (keg)", variationName: "1/2 keg", categoryName: "Kegs" },
    { id: "c4", itemName: "Shadow Forge (Cans)", variationName: "Regular - 16oz 4-Pack", categoryName: "Cans" },
    { id: "other", itemName: "Shadow Forge Reserve (Keg)", variationName: "1/2 Keg", categoryName: "Kegs" },
  ];

  it("links the stock variation of a draft item, never a pour", () => {
    expect(matchTemplate("Shadow Forge", draft, sq)?.id).toBe("d");
  });

  it("ignores case and stray spaces, nothing else", () => {
    expect(matchTemplate("Shadow Forge", half, sq)?.id).toBe("k2");
    expect(matchTemplate("Shadow  Forge ", fourPack, sq)?.id).toBe("c4");
    expect(matchTemplate("Shadow", half, sq)).toBeNull();
  });

  it("does not match the right name in the wrong category", () => {
    expect(matchTemplate("Shadow Forge", draft, [{ itemName: "Shadow Forge", variationName: "Draft", categoryName: "Merch" }])).toBeNull();
  });

  it("refuses to choose between two identically named items", () => {
    const twice = [
      { id: "a", itemName: "Winter Porter", variationName: "Draft", categoryName: "Draft" },
      { id: "b", itemName: "Winter Porter", variationName: "Draft", categoryName: "Draft" },
    ];
    expect(matchTemplate("Winter Porter", draft, twice)).toBeNull();
  });
});

describe("buildSetupSheet", () => {
  const taxes = { Draft: ["General Sales Tax", "Prepared Food & Beverage Tax"], Kegs: ["General Sales Tax"] };

  it("lists one item per packaging with its variations in order", () => {
    const sheet = buildSetupSheet("Shadow Forge", [caseOf, sixth, draft, half, can, fourPack], taxes);
    expect(sheet.map((i) => i.itemName)).toEqual(["Shadow Forge", "Shadow Forge (Keg)", "Shadow Forge (Cans)"]);
    expect(sheet[0].category).toBe("Beer › Draft");
    expect(sheet[0].taxes).toEqual(taxes.Draft);
    expect(sheet[0].variations.map((v) => v.name)).toEqual(["Draft", "Draft - 5oz", "Draft - 10oz", "Draft - 16oz", "Draft - 34oz"]);
    expect(sheet[0].variations[0]).toMatchObject({ price: "no price", linked: true });
    expect(sheet[0].variations[1]).toMatchObject({ price: "set the price", linked: false });
    expect(sheet[1].variations.map((v) => v.name)).toEqual(["1/2 Keg", "1/6 Keg"]);
    expect(sheet[2].variations.map((v) => v.name)).toEqual(["Regular", "Regular - 16oz 4-Pack", "Regular - 16oz Case"]);
    expect(sheet[2].taxes).toEqual([]);
  });

  it("leaves out a packaging with nothing to set up", () => {
    expect(buildSetupSheet("Oatmeal Stout", [half]).map((i) => i.packaging)).toEqual(["keg"]);
  });

  it("lists a variation once when two labels share a slot", () => {
    const sheet = buildSetupSheet("Epic Hazy IPA", [fourPack, fourPack]);
    expect(sheet[0].variations.map((v) => v.name)).toEqual(["Regular - 16oz 4-Pack"]);
  });
});
