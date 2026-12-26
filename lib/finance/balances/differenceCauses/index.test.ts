import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { explainBalancingDifference } from "../differenceBreakdown";
import { CAUSE_DETECTORS } from "./index";

/** A client whose three functions answer with the given rows, recording what was asked. */
function client(answers: Record<string, unknown[] | { error: string }>, sources: { provider_key: string; config: Record<string, unknown> }[] = []) {
  const asked: { fn: string; args: Record<string, unknown> }[] = [];
  const configChain: Record<string, unknown> = {};
  for (const m of ["select", "in"]) configChain[m] = () => configChain;
  configChain.eq = async () => ({ data: sources, error: null });
  const supabase = {
    from: () => configChain,
    rpc: async (fn: string, args: Record<string, unknown>) => {
      asked.push({ fn, args });
      const a = answers[fn] ?? [];
      return Array.isArray(a) ? { data: a, error: null } : { data: null, error: { message: a.error } };
    },
  } as unknown as SupabaseClient;
  return { supabase, asked };
}

// October 2026 as the database returned it when this was written.
const OCTOBER = {
  balancing_causes_square_orders: [
    { order_id: "o-may", transaction_date: "2026-05-16T20:00:00+00:00", cause: "unmapped", cents: 8347, items: "Pale Ale 6-pack" },
    { order_id: "o-gift", transaction_date: "2026-10-08T20:00:00+00:00", cause: "gift_comp", cents: -17000, items: "eGift Card" },
    { order_id: "o-dup", transaction_date: "2026-10-17T20:00:00+00:00", cause: "duplicated", cents: -5000, items: "Pump Deposit" },
  ],
  balancing_causes_money_out: [
    { id: "b-1", date: "2026-10-01", cause: "unbooked", description: "REMOTE ONLINE DEPOSIT # 1", cents: 16728, needs_match: false },
  ],
  balancing_causes_square_timing: [
    { id: "r-1", date: "2026-10-30", cause: "refund_dated_late", description: "Refund", cents: -36583 },
    { id: "f-1", date: "2026-05-20", cause: "gift_card_load_fee", description: "Gift card load", cents: -427 },
  ],
};

describe("the known causes of a balancing difference", () => {
  it("explains October 2026 to the cent", async () => {
    const { supabase } = client(OCTOBER);
    const out = await explainBalancingDifference(supabase, "2026-10-31", -33935, CAUSE_DETECTORS);

    expect(out.errors).toEqual([]);
    expect(out.unexplainedCents).toBe(0);
    expect(out.causes.map((c) => [c.key, c.cents])).toEqual([
      ["refund_dated_late", -36583],
      ["gift_comp", -17000],
      ["unbooked", 16728],
      ["unmapped", 8347],
      ["duplicated", -5000],
      ["gift_card_load_fee", -427],
    ]);
  });

  it("reads each database function once, however many causes share it", async () => {
    const { supabase, asked } = client(OCTOBER);
    await explainBalancingDifference(supabase, "2026-10-31", -7248, CAUSE_DETECTORS);

    expect(asked.map((a) => a.fn).sort()).toEqual([
      "balancing_causes_money_out",
      "balancing_causes_square_orders",
      "balancing_causes_square_timing",
    ]);
    // Order lines are cut where the sales side cuts them; the others by day.
    expect(asked.find((a) => a.fn === "balancing_causes_square_orders")?.args).toEqual({ p_end: "2026-11-01T04:00:00.000Z" });
    expect(asked.find((a) => a.fn === "balancing_causes_money_out")?.args).toEqual({ p_end: "2026-10-31" });
  });

  it("keeps a paid bill with no bank payment found apart from the bills whose cash date is known", async () => {
    const { supabase } = client({
      balancing_causes_money_out: [
        { id: "known", date: "2026-09-29", cause: "bill_timing", description: "R.H. Barringer", cents: -14632, needs_match: false },
        { id: "guess", date: "2026-09-30", cause: "bill_timing", description: "Somebody Else", cents: -500, needs_match: true },
      ],
    });
    const out = await explainBalancingDifference(supabase, "2026-09-30", -15132, CAUSE_DETECTORS);

    expect(out.causes.map((c) => [c.key, c.cents])).toEqual([
      ["bill_timing", -14632],
      ["bill_unmatched", -500],
    ]);
  });

  it("loses only one function's causes when that function fails, and says which", async () => {
    const { supabase } = client({ ...OCTOBER, balancing_causes_square_timing: { error: "statement timeout" } });
    const out = await explainBalancingDifference(supabase, "2026-10-31", -7248, CAUSE_DETECTORS);

    expect(out.causes.map((c) => c.key)).toEqual(["gift_comp", "unbooked", "unmapped", "duplicated"]);
    expect(out.errors).toHaveLength(3);
    expect(out.errors[0]).toMatch(/statement timeout/);
  });

  it("stops listing gift card giveaways and load fees once an account is named for them", async () => {
    const { supabase } = client(OCTOBER, [
      { provider_key: "giftCardLiability", config: { discountsCoaId: "coa-4910" } },
      { provider_key: "squareStoredBalance", config: { processingFeesCoaId: "coa-6430" } },
    ]);
    const out = await explainBalancingDifference(supabase, "2026-10-31", 0, CAUSE_DETECTORS);
    expect(out.causes.map((c) => c.key)).not.toContain("gift_comp");
    expect(out.causes.map((c) => c.key)).not.toContain("gift_card_load_fee");
    expect(out.causes.map((c) => c.key)).toContain("unmapped");
  });

  it("gives every cause its own key", () => {
    const keys = CAUSE_DETECTORS.map((d) => d.key);
    expect(new Set(keys).size).toBe(keys.length);
  });
});
