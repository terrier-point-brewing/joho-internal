// The nightly inventory capture. What matters: the day's FIRST reading is the
// one that stands, and one account's failure does not cost the others theirs.
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

const valueInventoryPoolCents = vi.fn();
vi.mock("@/lib/finance/inventoryValuation", async (orig) => ({
  ...(await orig<typeof import("@/lib/finance/inventoryValuation")>()),
  valueInventoryPoolCents: (...args: unknown[]) => valueInventoryPoolCents(...args),
}));

import { captureInventoryValues, dayBefore } from "./inventoryCapture";

function fakeClient(opts: { sources: Record<string, unknown>[]; existing: string[] }) {
  const upserts: Record<string, unknown>[] = [];
  const supabase = {
    from: (table: string) => {
      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: () => chain,
        in: () => chain,
        upsert: (row: Record<string, unknown>) => {
          upserts.push(row);
          return Promise.resolve({ error: null });
        },
        then: (resolve: (v: unknown) => void) =>
          resolve(
            table === "balance_sheet_account_sources"
              ? { data: opts.sources, error: null }
              : { data: opts.existing.map((id) => ({ chart_of_accounts_id: id })), error: null },
          ),
      };
      return chain;
    },
  } as unknown as SupabaseClient;
  return { supabase, upserts };
}

const SOURCES = [
  { chart_of_accounts_id: "raw", config: { inventoryPool: "rawMaterials" } },
  { chart_of_accounts_id: "fg", config: { inventoryPool: "finishedGoods" } },
  { chart_of_accounts_id: "unset", config: {} },
];

describe("captureInventoryValues", () => {
  beforeEach(() => valueInventoryPoolCents.mockReset());

  it("records each shelf under the given day", async () => {
    valueInventoryPoolCents.mockImplementation((_s, pool) => Promise.resolve(pool === "rawMaterials" ? 100 : 200));
    const { supabase, upserts } = fakeClient({ sources: SOURCES, existing: [] });

    const outcome = await captureInventoryValues(supabase, "2026-11-30");

    expect(outcome).toMatchObject({ asOfDate: "2026-11-30", captured: 2, alreadyCaptured: 0, errors: [] });
    expect(upserts).toEqual([
      expect.objectContaining({ chart_of_accounts_id: "raw", as_of_date: "2026-11-30", balance_cents: 100 }),
      expect.objectContaining({ chart_of_accounts_id: "fg", as_of_date: "2026-11-30", balance_cents: 200 }),
    ]);
  });

  it("never overwrites a day already captured, so a daytime re-run cannot replace the closing figure", async () => {
    valueInventoryPoolCents.mockResolvedValue(999);
    const { supabase, upserts } = fakeClient({ sources: SOURCES, existing: ["raw", "fg"] });

    const outcome = await captureInventoryValues(supabase, "2026-11-30");

    expect(outcome).toMatchObject({ captured: 0, alreadyCaptured: 2 });
    expect(upserts).toEqual([]);
    expect(valueInventoryPoolCents).not.toHaveBeenCalled();
  });

  it("reports one shelf failing and still records the other", async () => {
    valueInventoryPoolCents.mockImplementation((_s, pool) =>
      pool === "rawMaterials" ? Promise.reject(new Error("boom")) : Promise.resolve(200),
    );
    const { supabase, upserts } = fakeClient({ sources: SOURCES, existing: [] });

    const outcome = await captureInventoryValues(supabase, "2026-11-30");

    expect(outcome.captured).toBe(1);
    expect(outcome.errors).toHaveLength(1);
    expect(upserts).toHaveLength(1);
  });
});

describe("dayBefore", () => {
  it("steps back across a month and a year end", () => {
    expect(dayBefore("2026-12-01")).toBe("2026-11-30");
    expect(dayBefore("2027-01-01")).toBe("2026-12-31");
  });
});
