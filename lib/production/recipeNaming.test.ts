import { describe, it, expect } from "vitest";
import { distinctStyles, nameKey, resolveRecipeNaming, snapStyle } from "./recipeNaming";

function fakeDb(rows: { id: string; beer_name: string; style: string | null }[], error: string | null = null) {
  return {
    from: () => ({ select: async () => ({ data: error ? null : rows, error: error ? { message: error } : null }) }),
  } as never;
}

const rows = [
  { id: "a", beer_name: "Epic Hazy IPA", style: "Hazy IPA" },
  { id: "b", beer_name: "Oktoberfest ", style: "Märzen Lager" },
];

describe("nameKey", () => {
  it("ignores case and stray whitespace", () => {
    expect(nameKey("  Epic  HAZY ipa ")).toBe("epic hazy ipa");
  });
});

describe("snapStyle", () => {
  it("reuses an existing style that differs only in case or spacing", () => {
    expect(snapStyle(" hazy  ipa ", ["Hazy IPA", null])).toBe("Hazy IPA");
  });
  it("keeps a new style, cleaned", () => {
    expect(snapStyle("  Smoked  Helles ", ["Hazy IPA"])).toBe("Smoked Helles");
  });
  it("is null when empty", () => {
    expect(snapStyle("   ", ["Hazy IPA"])).toBeNull();
    expect(snapStyle(null, [])).toBeNull();
  });
});

describe("distinctStyles", () => {
  it("dedupes ignoring case, cleans and sorts", () => {
    expect(distinctStyles(["Pilsner", "Fruit Tea Pilsner ", "pilsner", null, "", "Hazy IPA"]))
      .toEqual(["Fruit Tea Pilsner", "Hazy IPA", "Pilsner"]);
  });
});

describe("resolveRecipeNaming", () => {
  it("cleans the name and snaps the style", async () => {
    const r = await resolveRecipeNaming(fakeDb(rows), { beer_name: "  Shadow   Forge ", style: "hazy ipa" });
    expect(r).toEqual({ ok: true, beer_name: "Shadow Forge", style: "Hazy IPA" });
  });

  it("rejects an empty name", async () => {
    const r = await resolveRecipeNaming(fakeDb(rows), { beer_name: "   ", style: null });
    expect(r).toMatchObject({ ok: false, status: 400 });
  });

  it("rejects a name another recipe has, ignoring case and trailing space", async () => {
    const r = await resolveRecipeNaming(fakeDb(rows), { beer_name: "oktoberfest", style: null });
    expect(r).toMatchObject({ ok: false, status: 409 });
    expect((r as { error: string }).error).toContain('"Oktoberfest"');
  });

  it("lets a recipe keep its own name on edit", async () => {
    const r = await resolveRecipeNaming(fakeDb(rows), { beer_name: "Oktoberfest", style: "Märzen Lager", excludeId: "b" });
    expect(r).toEqual({ ok: true, beer_name: "Oktoberfest", style: "Märzen Lager" });
  });

  it("surfaces a read failure rather than guessing the name is free", async () => {
    const r = await resolveRecipeNaming(fakeDb([], "boom"), { beer_name: "New Beer", style: null });
    expect(r).toEqual({ ok: false, status: 500, error: "boom" });
  });
});
