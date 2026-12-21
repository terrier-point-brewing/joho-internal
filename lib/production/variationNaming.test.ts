import { describe, it, expect } from "vitest";
import { deriveVariationName, normalizeName } from "./variationNaming";

const blank16 = { type: "can", name: "16oz Blank", volume_fl_oz: 16 };
const blank12 = { type: "can", name: "12oz Blank", volume_fl_oz: 12 };
const printed16 = { type: "can", name: "CBC Epic Hazy IPA 16oz Can", volume_fl_oz: 16 };

describe("normalizeName", () => {
  it("trims and collapses whitespace", () => {
    expect(normalizeName("  Oktoberfest ")).toBe("Oktoberfest");
    expect(normalizeName("CBC Carolina Pale Ale  - 16oz")).toBe("CBC Carolina Pale Ale - 16oz");
    expect(normalizeName("a\t b\n c")).toBe("a b c");
  });
  it("turns a non-string into an empty name", () => {
    expect(normalizeName(null)).toBe("");
    expect(normalizeName(undefined)).toBe("");
    expect(normalizeName(42)).toBe("");
  });
});

describe("deriveVariationName", () => {
  it("names a labeled can after its label, in every format", () => {
    const base = { container: blank16, labelName: "CBC Epic Hazy IPA Label" };
    expect(deriveVariationName({ ...base, format: "loose" })).toBe("CBC Epic Hazy IPA - 16oz Labeled Can");
    expect(deriveVariationName({ ...base, format: "4-pack" })).toBe("CBC Epic Hazy IPA - 16oz Labeled Can 4-Pack");
    expect(deriveVariationName({ ...base, format: "6-pack" })).toBe("CBC Epic Hazy IPA - 16oz Labeled Can 6-Pack");
    expect(deriveVariationName({ ...base, format: "case" })).toBe("CBC Epic Hazy IPA - 16oz Labeled Can Case");
  });

  it("names a printed can after the can itself", () => {
    expect(deriveVariationName({ container: printed16, labelName: null, format: "loose" }))
      .toBe("CBC Epic Hazy IPA - 16oz Printed Can");
    expect(deriveVariationName({ container: printed16, labelName: null, format: "case" }))
      .toBe("CBC Epic Hazy IPA - 16oz Printed Can Case");
  });

  it("takes the size from the container's volume, never from how someone typed it", () => {
    expect(deriveVariationName({ container: blank12, labelName: "CBC Wiggo! IPA Label", format: "6-pack" }))
      .toBe("CBC Wiggo! IPA - 12oz Labeled Can 6-Pack");
    // The hand-typed "16 oz" that put a space into Shadow Forge's 4-pack and case.
    expect(deriveVariationName({
      container: { type: "can", name: "16 oz Blank", volume_fl_oz: 16 },
      labelName: "CBC Shadow Forge Label",
      format: "4-pack",
    })).toBe("CBC Shadow Forge - 16oz Labeled Can 4-Pack");
  });

  it("falls back to the size in the name when the container has no volume", () => {
    expect(deriveVariationName({
      container: { type: "can", name: "19.2 oz Blank", volume_fl_oz: null },
      labelName: "Tall Boy Label",
      format: "loose",
    })).toBe("Tall Boy - 19.2oz Labeled Can");
  });

  it("cannot produce a doubled space or a doubled suffix from a messy label", () => {
    expect(deriveVariationName({ container: blank16, labelName: "  CBC Carolina  Pale Ale  Label ", format: "loose" }))
      .toBe("CBC Carolina Pale Ale - 16oz Labeled Can");
  });

  it("keeps a label whose whole name is the word Label", () => {
    expect(deriveVariationName({ container: blank16, labelName: "Label", format: "loose" }))
      .toBe("Label - 16oz Labeled Can");
  });

  it("names an unlabeled blank can by its size alone", () => {
    expect(deriveVariationName({ container: blank16, labelName: null, format: "6-pack" })).toBe("16oz Blank Can 6-Pack");
    expect(deriveVariationName({ container: blank16, labelName: null, format: "loose" })).toBe("16oz Blank Can");
  });

  it("names a keg after the keg", () => {
    expect(deriveVariationName({ container: { type: "keg", name: "1/2 Keg", volume_fl_oz: 1984 }, labelName: null, format: "loose" }))
      .toBe("1/2 Keg");
    expect(deriveVariationName({ container: { type: "keg", name: " Fortnight  1/6 Keg", volume_fl_oz: 661 }, labelName: null, format: "loose" }))
      .toBe("Fortnight 1/6 Keg");
  });
});
