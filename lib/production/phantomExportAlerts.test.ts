// lib/production/phantomExportAlerts.test.ts
//
// export_transactions does NOT store variation_id (see exportInvoicePreview.ts's
// buildProductLines for the established precedent) — an alert's variationId is
// resolved the same way: recipe_packaging_variations joined to packaging_variations
// on (recipe_id, container_id = packaging_item_id, format = packaging_format).
// tapNumber is resolved via tap_assignments on (recipe_id, swap_variation_id).
// variationName rides directly on export_transactions.variant_label — no extra
// join needed for that field.
import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  fetchOpenPhantomAlerts,
  fetchLotOptions,
  fetchLotOptionsForAlerts,
  phantomPerUnitFlOz,
  type PhantomAlert,
} from "./phantomExportAlerts";

type Call = { method: string; args: unknown[] };

/** Routes `.from(table)` to fixed per-table data; records every chained call. */
function makeSupabase(tables: Record<string, { rows: unknown[] | null; error?: string | null }>) {
  const calls: Record<string, Call[]> = {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const from = (table: string): any => {
    const cfg = tables[table] ?? { rows: [] };
    calls[table] = calls[table] ?? [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const builder: Record<string, any> = {};
    const chain = (method: string) => (...args: unknown[]) => { calls[table].push({ method, args }); return builder; };
    builder.select = chain("select");
    builder.eq = chain("eq");
    builder.is = chain("is");
    builder.in = chain("in");
    builder.order = chain("order");
    builder.update = chain("update");
    builder.then = (resolve: (v: { data: unknown; error: unknown }) => unknown) =>
      Promise.resolve({ data: cfg.rows, error: cfg.error ? { message: cfg.error } : null }).then(resolve);
    return builder;
  };
  return { client: { from } as unknown as SupabaseClient, calls };
}

const phantomTxRow = {
  id: "et-1",
  recipe_id: "r1",
  packaging_item_id: "container-1",
  packaging_format: "loose",
  variant_label: "1/2 Keg",
  quantity: 1,
  volume_bbl: 0.4032,
  total_excise_tax_usd: 2.48,
  created_at: "2026-07-18T20:00:00Z",
  phantom_origin: "draft_swap",
  recipes: { beer_name: "Vienna Lager" },
};

const recipePackagingVariationRow = {
  recipe_id: "r1",
  variation_id: "pv-1",
  packaging_variations: { id: "pv-1", container_id: "container-1", format: "loose" },
};

const tapAssignmentRow = { recipe_id: "r1", swap_variation_id: "pv-1", tap_number: 3 };

function baseTables() {
  return {
    export_transactions: { rows: [phantomTxRow] },
    recipe_packaging_variations: { rows: [recipePackagingVariationRow] },
    tap_assignments: { rows: [tapAssignmentRow] },
    packaging_items: { rows: [{ id: "container-1", type: "keg" }] },
  };
}

describe("phantom origin", () => {
  // The bug this guards: recordTaproomConsumption books draft swaps, keg sales
  // and can sales through one path, so every shortfall produced an identical
  // phantom row. Export Bay read them all as draft swaps and resolveTapNumber —
  // which matches on (recipe, swap variation) — handed a keg SALE the tap number
  // of whichever tap happened to be pouring that beer. A wholesale keg sale then
  // read as if a tap had been drained.
  it("does not attach a tap number to a keg sale, even when the beer is on tap", async () => {
    const { client } = makeSupabase({
      ...baseTables(),
      export_transactions: { rows: [{ ...phantomTxRow, phantom_origin: "keg_sale" }] },
    });

    const alerts = await fetchOpenPhantomAlerts(client);

    expect(alerts[0].origin).toBe("keg_sale");
    expect(alerts[0].tapNumber).toBeNull();
  });

  it("does not attach a tap number to a can sale", async () => {
    const { client } = makeSupabase({
      ...baseTables(),
      export_transactions: {
        rows: [{ ...phantomTxRow, phantom_origin: "can_sale", variant_label: "16oz Labeled Can 4-Pack" }],
      },
    });

    const alerts = await fetchOpenPhantomAlerts(client);

    expect(alerts[0].origin).toBe("can_sale");
    expect(alerts[0].tapNumber).toBeNull();
  });

  it("leaves an unclassified legacy row unclassified rather than calling it a swap", async () => {
    const { client } = makeSupabase({
      ...baseTables(),
      export_transactions: { rows: [{ ...phantomTxRow, phantom_origin: null }] },
    });

    const alerts = await fetchOpenPhantomAlerts(client);

    expect(alerts[0].origin).toBeNull();
    expect(alerts[0].tapNumber).toBeNull();
  });

  it("still resolves the tap for a genuine draft swap", async () => {
    const { client } = makeSupabase(baseTables());

    const alerts = await fetchOpenPhantomAlerts(client);

    expect(alerts[0].origin).toBe("draft_swap");
    expect(alerts[0].tapNumber).toBe(3);
  });
});

describe("fetchOpenPhantomAlerts", () => {
  it("returns alerts joined to beer/tap/variation names", async () => {
    const { client, calls } = makeSupabase(baseTables());
    const alerts = await fetchOpenPhantomAlerts(client);
    expect(alerts).toEqual([
      {
        exportTransactionId: "et-1",
        recipeId: "r1",
        beerName: "Vienna Lager",
        origin: "draft_swap",
        containerType: "keg",
        tapNumber: 3,
        variationId: "pv-1",
        variationName: "1/2 Keg",
        quantityKegs: 1,
        volumeBbl: 0.4032,
        exciseUsd: 2.48,
        occurredAt: "2026-07-18T20:00:00Z",
      },
    ] satisfies PhantomAlert[]);

    // Filters on is_phantom / alert_acknowledged_at, never alert_emailed_at.
    const etCalls = calls.export_transactions;
    expect(etCalls.some((c) => c.method === "eq" && c.args[0] === "is_phantom" && c.args[1] === true)).toBe(true);
    expect(etCalls.some((c) => c.method === "is" && c.args[0] === "alert_acknowledged_at" && c.args[1] === null)).toBe(true);
    expect(etCalls.some((c) => c.method === "is" && c.args[0] === "alert_emailed_at")).toBe(false);
  });

  it("resolves tapNumber to null when no tap_assignments row matches", async () => {
    const { client } = makeSupabase({ ...baseTables(), tap_assignments: { rows: [] } });
    const alerts = await fetchOpenPhantomAlerts(client);
    expect(alerts[0].tapNumber).toBeNull();
  });

  it("keeps variations and taps of different beers apart, without a query per alert", async () => {
    const { client, calls } = makeSupabase({
      ...baseTables(),
      export_transactions: { rows: [phantomTxRow, { ...phantomTxRow, id: "et-2", recipe_id: "r2" }] },
      recipe_packaging_variations: {
        rows: [recipePackagingVariationRow, { ...recipePackagingVariationRow, recipe_id: "r2", variation_id: "pv-2" }],
      },
      tap_assignments: { rows: [tapAssignmentRow, { recipe_id: "r2", swap_variation_id: "pv-2", tap_number: 7 }] },
    });
    const alerts = await fetchOpenPhantomAlerts(client);
    expect(alerts.map((a) => [a.variationId, a.tapNumber])).toEqual([["pv-1", 3], ["pv-2", 7]]);
    expect(calls.recipe_packaging_variations.filter((c) => c.method === "select")).toHaveLength(1);
    expect(calls.tap_assignments.filter((c) => c.method === "select")).toHaveLength(1);
  });

  it("returns an empty list when there are no open phantom rows", async () => {
    const { client } = makeSupabase({ ...baseTables(), export_transactions: { rows: [] } });
    expect(await fetchOpenPhantomAlerts(client)).toEqual([]);
  });

  it("throws when the export_transactions query errors", async () => {
    const { client } = makeSupabase({ ...baseTables(), export_transactions: { rows: null, error: "boom" } });
    await expect(fetchOpenPhantomAlerts(client)).rejects.toThrow("boom");
  });
});

describe("phantomPerUnitFlOz", () => {
  it("converts total BBL over keg count to per-keg fl oz", () => {
    expect(phantomPerUnitFlOz(0.1666, 1)).toBeCloseTo(661.1, 0); // 1/6 keg
    expect(phantomPerUnitFlOz(0.5, 2)).toBeCloseTo(992, 0);       // 1/4 keg each
  });
  it("returns 0 when quantity is 0", () => {
    expect(phantomPerUnitFlOz(0.5, 0)).toBe(0);
  });
});

describe("fetchLotOptions", () => {
  // Booked 1/6 keg (perKeg ≈ 661 fl oz).
  const alert: PhantomAlert = {
    exportTransactionId: "et-1",
    recipeId: "r1",
    beerName: "Vienna Lager",
    origin: "draft_swap",
    containerType: "keg",
    tapNumber: 3,
    variationId: "pv-1",
    variationName: "Fortnight - 1/6 Keg",
    quantityKegs: 1,
    volumeBbl: 0.1666,
    exciseUsd: 3.77,
    occurredAt: "2026-07-20T20:00:00Z",
  };

  const keg16 = (over: Record<string, unknown>) => ({
    recipe_id: "r1",
    batch_id: "b1",
    variation_id: "pv-generic-16",
    quantity_on_hand: 2,
    brew_batches: { batch_number: "B-050" },
    packaging_variations: { name: "1/6 Keg", total_volume_fl_oz: 661, container: { type: "keg" } },
    ...over,
  });

  it("returns same-size keg lots of the recipe with on-hand >= quantityKegs", async () => {
    const { client, calls } = makeSupabase({
      cold_storage_inventory: {
        rows: [
          keg16({}), // generic 1/6 keg, 2 on hand → eligible even though variation differs from booked
          keg16({ batch_id: "b2", variation_id: "pv-half", quantity_on_hand: 4,
            packaging_variations: { name: "1/2 Keg", total_volume_fl_oz: 1984, container: { type: "keg" } } }), // wrong size
          keg16({ batch_id: "b3", quantity_on_hand: 0.5 }), // right size, too little
          keg16({ batch_id: "b4", variation_id: "pv-can",
            packaging_variations: { name: "16oz Can Case", total_volume_fl_oz: 661, container: { type: "can" } } }), // not a keg
        ],
      },
    });
    const { eligible, alternatives } = await fetchLotOptions(client, alert);
    expect(eligible).toEqual([
      { variationId: "pv-generic-16", variationName: "1/6 Keg", batchId: "b1", batchCode: "B-050", onHand: 2 },
    ]);
    // The wrong-size and too-little kegs come back as alternatives so the UI can
    // say what IS on hand; the can is a different container type and is not the
    // recipe's business here.
    expect(alternatives).toEqual([
      { variationName: "1/2 Keg", batchCode: "B-050", onHand: 4, reason: "different_size" },
      { variationName: "1/6 Keg", batchCode: "B-050", onHand: 0.5, reason: "not_enough" },
    ]);
    const csiCalls = calls.cold_storage_inventory;
    expect(csiCalls.some((c) => c.method === "in" && c.args[0] === "recipe_id" && (c.args[1] as string[]).includes("r1"))).toBe(true);
  });

  it("returns no eligible lot, but names the near miss, when nothing qualifies", async () => {
    const { client } = makeSupabase({
      cold_storage_inventory: { rows: [keg16({ quantity_on_hand: 0.5 })] },
    });
    const { eligible, alternatives } = await fetchLotOptions(client, alert);
    expect(eligible).toEqual([]);
    expect(alternatives).toEqual([
      { variationName: "1/6 Keg", batchCode: "B-050", onHand: 0.5, reason: "not_enough" },
    ]);
  });

  // The gap this closes: cans were filtered out before any other rule ran, so a
  // can sale that outran cold storage could never be resolved — not even against
  // the exact matching 4-packs. The match rule itself is unchanged.
  it("resolves a can booking against matching can stock", async () => {
    const canAlert: PhantomAlert = {
      ...alert,
      origin: "can_sale",
      containerType: "can",
      variationName: "16oz Labeled Can 4-Pack",
      quantityKegs: 5,
      volumeBbl: 0.0806,
    };
    const { client } = makeSupabase({
      cold_storage_inventory: {
        rows: [
          keg16({ batch_id: "b9", variation_id: "pv-4pack", quantity_on_hand: 12,
            packaging_variations: { name: "16oz Labeled Can 4-Pack", total_volume_fl_oz: 64, container: { type: "can" } } }),
          keg16({}), // a keg lot must not satisfy a can booking
        ],
      },
    });
    const { eligible } = await fetchLotOptions(client, canAlert);
    expect(eligible).toEqual([
      { variationId: "pv-4pack", variationName: "16oz Labeled Can 4-Pack", batchId: "b9", batchCode: "B-050", onHand: 12 },
    ]);
  });

  // Both the list and its lots are read in one pass for every alert, so each
  // alert must still only ever see its own recipe's rows.
  it("reads several alerts in one query and keeps each recipe's lots apart", async () => {
    const { client, calls } = makeSupabase({
      cold_storage_inventory: { rows: [keg16({}), keg16({ recipe_id: "r2", batch_id: "b-other", quantity_on_hand: 9 })] },
    });
    const [first, second, third] = await fetchLotOptionsForAlerts(client, [
      alert,
      { ...alert, recipeId: "r2" },
      { ...alert, recipeId: "r3" },
    ]);
    expect(first.eligible.map((l) => l.batchId)).toEqual(["b1"]);
    expect(second.eligible.map((l) => l.batchId)).toEqual(["b-other"]);
    expect(third).toEqual({ eligible: [], alternatives: [], transforms: [] });
    expect(calls.cold_storage_inventory.filter((c) => c.method === "select")).toHaveLength(1);
  });

  it("throws when the query errors", async () => {
    const { client } = makeSupabase({ cold_storage_inventory: { rows: null, error: "boom" } });
    await expect(fetchLotOptions(client, alert)).rejects.toThrow("boom");
  });
});
