/**
 * GL 1010's two halves. Figures are shaped from production: November 2026 took
 * $471.17 in cash over 68 orders, and $1,039.87 arrived in Chase on 11/5 as a
 * transfer from the account the till cash is deposited through.
 */
import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { cashTaken, sumCashTenders, cashMovedByBankLines } from "./cashOnHand";
import "../methods";
import { getMethod } from "../methods/registry";
import type { BalanceContext } from "../registry";

function ctx(supabase: SupabaseClient, periodEnd = "2026-11-30"): BalanceContext {
  return { supabase, periodEnd, coaId: "coa-1010", config: {} } as BalanceContext;
}

function recordingClient(rows: unknown[]) {
  const calls: { method: string; args: unknown[] }[] = [];
  const chain: Record<string, unknown> = {
    select: (...args: unknown[]) => { calls.push({ method: "select", args }); return chain; },
    eq: (...args: unknown[]) => { calls.push({ method: "eq", args }); return chain; },
    lt: (...args: unknown[]) => { calls.push({ method: "lt", args }); return chain; },
    contains: (...args: unknown[]) => { calls.push({ method: "contains", args }); return chain; },
    order: () => chain,
    range: async (from: number, to: number) => ({ data: rows.slice(from, to + 1), error: null }),
  };
  // The database functions that sum these are absent here, so every test
  // above the "summed by the database" block exercises the paged fallback.
  const rpc = async () => ({ data: null, error: { code: "PGRST202", message: "Could not find the function" } });
  return { client: { from: () => chain, rpc } as unknown as SupabaseClient, calls };
}

const order = (...tenders: [string, number][]) => ({
  raw_data: { tenders: tenders.map(([type, amount]) => ({ type, amount_money: { amount } })) },
});

describe("sumCashTenders", () => {
  it("counts only the cash part of a split ticket", () => {
    expect(sumCashTenders([order(["CASH", 1200]), order(["CASH", 500], ["CARD", 2500])])).toBe(1700);
  });

  it("ignores orders with no tenders or no payload", () => {
    expect(sumCashTenders([{ raw_data: null }, { raw_data: {} }, order(["CARD", 900])])).toBe(0);
  });
});

describe("cashMovedByBankLines", () => {
  /**
   * The reason this is not a postings step. A bank line is signed from the
   * bank's side, and the generic roll-up passes that through for a "bank"
   * account, which would ADD the deposit to the till it was taken out of.
   */
  it("reads money arriving at the bank as cash leaving the till", () => {
    expect(cashMovedByBankLines([{ amount_cents: 103987 }])).toBe(-103987);
  });

  it("reads a withdrawal for the float as cash coming back", () => {
    expect(cashMovedByBankLines([{ amount_cents: 103987 }, { amount_cents: -20000 }])).toBe(-83987);
  });

  it("is zero, not negative zero, for nothing", () => {
    expect(Object.is(cashMovedByBankLines([]), 0)).toBe(true);
  });
});

describe("cashTaken", () => {
  it("is a positive asset", async () => {
    const { client } = recordingClient([order(["CASH", 40000]), order(["CASH", 7117])]);
    expect(await cashTaken.compute(ctx(client))).toBe(47117);
  });

  it("only reads completed orders up to the month end", async () => {
    const { client, calls } = recordingClient([order(["CASH", 100])]);
    await cashTaken.compute(ctx(client));
    expect(calls).toContainEqual({ method: "eq", args: ["status", "COMPLETED"] });
    expect(calls).toContainEqual({ method: "lt", args: ["transaction_date", "2026-12-01T05:00:00.000Z"] });
  });

  it("contributes nothing before the first cash sale", async () => {
    const { client } = recordingClient([]);
    expect(await cashTaken.compute(ctx(client))).toBeNull();
  });
});

describe("the cashOnHand method", () => {
  it("pairs takings with bankings and has no postings step", () => {
    const steps = getMethod("cashOnHand")?.steps.map((s) => s.providerKey);
    expect(steps).toEqual(["cashTaken", "cashBanked", "manualCorrections"]);
  });
});

describe("cashTaken — summed by the database", () => {
  function client(refunds: { amount_cents: number }[]) {
    const asked: Record<string, unknown>[] = [];
    const filters: string[] = [];
    const chain: Record<string, unknown> = {};
    for (const m of ["select", "eq", "lt", "order"]) {
      chain[m] = (...args: unknown[]) => (filters.push(`${m}(${args.join(",")})`), chain);
    }
    chain.range = async () => ({ data: refunds, error: null });
    const supabase = {
      from: (table: string) => {
        if (table !== "square_refunds") throw new Error(`the paged fallback must not read ${table} when the function answers`);
        return chain;
      },
      rpc: async (_fn: string, args: Record<string, unknown>) => {
        asked.push(args);
        return { data: 554725, error: null };
      },
    } as unknown as SupabaseClient;
    return { supabase, asked, filters };
  }
  const ctx = (supabase: SupabaseClient) =>
    ({ supabase, periodEnd: "2026-11-30", coaId: "coa-1010", config: {} }) as BalanceContext;

  it("takes the till total from the cash tender sum and never pages orders", async () => {
    const { supabase, asked } = client([]);
    expect(await cashTaken.compute(ctx(supabase))).toBe(554725);
    expect(asked).toEqual([{ p_end: "2026-12-01T05:00:00.000Z", p_type: "CASH" }]);
  });

  it("takes cash refunds back out of the till", async () => {
    const { supabase, filters } = client([{ amount_cents: 650 }, { amount_cents: 24738 }, { amount_cents: 1299 }]);
    expect(await cashTaken.compute(ctx(supabase))).toBe(554725 - 26687);
    // Only refunds that went back as cash, and only finished ones.
    expect(filters).toContain("eq(raw_data->>destination_type,CASH)");
    expect(filters).toContain("eq(status,COMPLETED)");
    expect(filters).toContain("lt(refunded_at,2026-12-01T05:00:00.000Z)");
  });
});
