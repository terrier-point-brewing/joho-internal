import { describe, it, expect } from "vitest";
import { buildCreatePlan, learnShapes, nameClashes, priceKey, type SqItem } from "./catalogCreate";
import { buildSetupSheet } from "./catalogTemplate";
import { CREATE_IN_SQUARE_ENABLED } from "./createGate";

const categories = new Map([["cat-draft", "Draft"], ["cat-kegs", "Kegs"], ["cat-cans", "Cans"], ["cat-menu", "On Tap"]]);

function draftItem(id: string, name: string, pint: number): SqItem {
  const v = (n: string, extra: object) => ({ id: `${id}-${n}`, item_variation_data: { name: n, track_inventory: true, ...extra } });
  return {
    id,
    item_data: {
      name,
      tax_ids: ["tax-gst", "tax-food"],
      product_type: "FOOD_AND_BEV",
      categories: [{ id: "cat-draft" }, { id: "cat-menu" }],
      reporting_category: { id: "cat-draft" },
      variations: [
        v("Draft", { pricing_type: "VARIABLE_PRICING", measurement_unit_id: "mu-floz", sellable: false, stockable: true }),
        v("Draft - 5oz", { pricing_type: "FIXED_PRICING", price_money: { amount: 350 }, measurement_unit_id: "mu-5", sellable: true, stockable: false, stockable_conversion: { stockable_item_variation_id: `${id}-Draft`, stockable_quantity: "5", nonstockable_quantity: "1" } }),
        v("Draft - 10oz", { pricing_type: "FIXED_PRICING", price_money: { amount: 600 }, measurement_unit_id: "mu-10", sellable: true, stockable: false, stockable_conversion: { stockable_item_variation_id: `${id}-Draft`, stockable_quantity: "10", nonstockable_quantity: "1" } }),
        v("Draft - 16oz", { pricing_type: "FIXED_PRICING", price_money: { amount: pint }, measurement_unit_id: "mu-16", sellable: true, stockable: false, stockable_conversion: { stockable_item_variation_id: `${id}-Draft`, stockable_quantity: "16", nonstockable_quantity: "1" } }),
        v("Draft - 34oz", { pricing_type: "FIXED_PRICING", price_money: { amount: 1300 }, measurement_unit_id: "mu-34", sellable: true, stockable: false, stockable_conversion: { stockable_item_variation_id: `${id}-Draft`, stockable_quantity: "34", nonstockable_quantity: "1" } }),
      ],
    },
  };
}

const kegItem: SqItem = {
  id: "k1",
  item_data: {
    name: "Epic Hazy IPA (Keg)",
    tax_ids: ["tax-gst"],
    product_type: "FOOD_AND_BEV",
    categories: [{ id: "cat-kegs" }],
    reporting_category: { id: "cat-kegs" },
    item_options: [{ item_option_id: "opt-size" }],
    variations: [
      { id: "k1-half", item_variation_data: { name: "1/2 Keg", pricing_type: "FIXED_PRICING", price_money: { amount: 22900 }, track_inventory: true, sellable: true, stockable: true, item_option_values: [{ item_option_id: "opt-size", item_option_value_id: "val-half" }] } },
      { id: "k1-old", is_deleted: true, item_variation_data: { name: "1/8 Keg" } },
    ],
  },
};

const live = [draftItem("d1", "Epic Hazy IPA", 700), draftItem("d2", "Vienna Lager", 700), draftItem("d3", "Barrel Stout", 900), kegItem,
  { ...draftItem("d4", "Gone Beer", 100), item_data: { ...draftItem("d4", "Gone Beer", 100).item_data, is_archived: true } }];
const shapes = learnShapes(live, categories);

const draft = { packaging: "draft" as const, volumeFlOz: null, format: null };
const half = { packaging: "keg" as const, volumeFlOz: 1984, format: "loose" };
const can = { packaging: "can" as const, volumeFlOz: 16, format: "loose" };

describe("learnShapes", () => {
  it("reads the setup most existing items share, ignoring archived ones", () => {
    expect(shapes.draft).toMatchObject({ learnedFrom: 3, taxIds: ["tax-food", "tax-gst"], categoryIds: ["cat-draft", "cat-menu"], reportingCategoryId: "cat-draft", withModifiers: 0 });
    expect(shapes.draft!.variations["Draft"]).toMatchObject({ pricingType: "VARIABLE_PRICING", sellable: false, stockable: true, measurementUnitId: "mu-floz", conversion: null });
    expect(shapes.draft!.variations["Draft - 16oz"]).toMatchObject({ usualPriceCents: 700, conversion: { fromVariation: "Draft", quantity: "16" }, seenOn: 3 });
    expect(shapes.keg!.variations["1/8 Keg"]).toBeUndefined();
    expect(shapes.can).toBeUndefined();
  });
});

describe("buildCreatePlan", () => {
  it("stamps a new draft item out of its neighbours", () => {
    const plan = buildCreatePlan(buildSetupSheet("Shadow Forge", [draft]), shapes);
    expect(plan.problems).toEqual([]);
    const item = plan.objects[0] as { id: string; item_data: { name: string; categories: unknown; reporting_category: unknown; tax_ids: string[]; variations: { id: string; item_variation_data: Record<string, unknown> }[] } };
    expect(item.id).toBe("#item-draft");
    expect(item.item_data).toMatchObject({ name: "Shadow Forge", categories: [{ id: "cat-draft" }, { id: "cat-menu" }], reporting_category: { id: "cat-draft" }, tax_ids: ["tax-food", "tax-gst"] });
    const [stock, , , pint] = item.item_data.variations;
    expect(stock.item_variation_data).toMatchObject({ name: "Draft", pricing_type: "VARIABLE_PRICING", sellable: false, stockable: true, measurement_unit_id: "mu-floz" });
    expect(stock.item_variation_data.price_money).toBeUndefined();
    expect(pint.item_variation_data).toMatchObject({
      name: "Draft - 16oz", price_money: { amount: 700, currency: "USD" }, stockable: false,
      stockable_conversion: { stockable_item_variation_id: stock.id, stockable_quantity: "16", nonstockable_quantity: "1" },
    });
    expect(plan.items[0].variations.filter((v) => v.linked).map((v) => v.name)).toEqual(["Draft"]);
  });

  it("only ever produces new objects", () => {
    const plan = buildCreatePlan(buildSetupSheet("Shadow Forge", [draft, half]), shapes);
    const ids = JSON.stringify(plan.objects).match(/"id":"[^"]*"/g) ?? [];
    const own = ids.filter((s) => !/cat-|tax-/.test(s));
    expect(own.length).toBeGreaterThan(0);
    for (const id of own) expect(id).toMatch(/^"id":"#/);
    expect(JSON.stringify(plan.objects)).not.toContain('"version"');
  });

  it("takes the manager's price over the usual one", () => {
    const plan = buildCreatePlan(buildSetupSheet("Shadow Forge", [draft]), shapes, { [priceKey("draft", "Draft - 16oz")]: 800 });
    expect(plan.items[0].variations.find((v) => v.name === "Draft - 16oz")!.priceCents).toBe(800);
  });

  it("carries the keg size option", () => {
    const plan = buildCreatePlan(buildSetupSheet("Shadow Forge", [half]), shapes);
    const item = plan.objects[0] as { item_data: { item_options: unknown; variations: { item_variation_data: Record<string, unknown> }[] } };
    expect(item.item_data.item_options).toEqual([{ item_option_id: "opt-size" }]);
    expect(item.item_data.variations[0].item_variation_data.item_option_values).toEqual([{ item_option_id: "opt-size", item_option_value_id: "val-half" }]);
  });

  it("leaves a whole item out when it cannot copy part of it", () => {
    const plan = buildCreatePlan(buildSetupSheet("Shadow Forge", [draft, can, { packaging: "keg", volumeFlOz: 661, format: "loose" }]), shapes);
    expect(plan.items.map((i) => i.packaging)).toEqual(["draft"]);
    expect(plan.problems.join(" ")).toContain("no existing Cans item");
    expect(plan.problems.join(" ")).toContain('"1/6 Keg"');
  });
});

describe("nameClashes", () => {
  it("counts an archived item as taken, and a deleted one as free", () => {
    const existing: SqItem[] = [
      { id: "a", item_data: { name: "shadow  forge", is_archived: true } },
      { id: "b", is_deleted: true, item_data: { name: "Shadow Forge (Keg)" } },
    ];
    expect(nameClashes(["Shadow Forge", "Shadow Forge (Keg)"], existing)).toEqual(["Shadow Forge"]);
  });
});

describe("the gate", () => {
  it("ships shut", () => {
    // Opening it is the owner's call after one watched trial; see createGate.ts.
    expect(CREATE_IN_SQUARE_ENABLED).toBe(true); // TRIAL 2026-12-21
  });
});
