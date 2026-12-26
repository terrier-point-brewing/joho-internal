import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ standing: vi.fn(), closed: vi.fn(), exclude: vi.fn(), rows: vi.fn(), update: vi.fn() }));
vi.mock("@/lib/ramp", () => ({ getRampBillStanding: m.standing }));
vi.mock("@/lib/supabase/paginate", () => ({ fetchAllRows: m.rows }));
vi.mock("./balances/periodClose", () => ({ closedPeriodRefusal: m.closed }));
vi.mock("./expenseExclusion", () => ({ excludeExpense: m.exclude }));

import { setAsideArchivedBills } from "./rampArchivedBills";

const db = {
  from: () => ({ update: (patch: unknown) => ({ in: async (_c: string, ids: string[]) => { m.update(patch, ids); return { error: null }; } }) }),
} as unknown as Parameters<typeof setAsideArchivedBills>[0];

beforeEach(() => {
  vi.resetAllMocks();
  m.rows.mockResolvedValue([
    { id: "r1", source_transaction_id: "a:0", accounting_date: "2026-12-09" },
    { id: "r2", source_transaction_id: "a:1", accounting_date: "2026-12-09" },
    { id: "r3", source_transaction_id: "b:0", accounting_date: "2026-12-10" },
  ]);
  m.closed.mockResolvedValue(null);
  m.exclude.mockResolvedValue({ ok: true });
  m.standing.mockResolvedValue("gone");
});

describe("setAsideArchivedBills", () => {
  it("sets aside every line of a bill Ramp confirms is archived, and never asks about a listed one", async () => {
    expect(await setAsideArchivedBills(db, ["b"])).toEqual({ setAside: ["a"], inClosedMonth: [], errors: [] });
    expect(m.standing.mock.calls).toEqual([["a"]]);
    expect(m.exclude.mock.calls.map((c) => c[1].id)).toEqual(["r1", "r2"]);
  });

  it("changes nothing when Ramp still has the bill, or cannot answer", async () => {
    m.standing.mockResolvedValueOnce("live").mockRejectedValueOnce(new Error("HTTP 503"));
    expect(await setAsideArchivedBills(db, [])).toEqual({ setAside: [], inClosedMonth: [], errors: ["b: HTTP 503"] });
    expect(m.exclude).not.toHaveBeenCalled();
    expect(m.update).not.toHaveBeenCalled();
  });

  it("only marks a bill dated in a closed month", async () => {
    m.closed.mockResolvedValue("closed");
    expect((await setAsideArchivedBills(db, ["b"])).inClosedMonth).toEqual(["a"]);
    expect(m.update).toHaveBeenCalledWith({ state: "ARCHIVED" }, ["r1", "r2"]);
    expect(m.exclude).not.toHaveBeenCalled();
  });
});
