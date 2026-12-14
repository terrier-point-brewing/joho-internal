import { describe, it, expect } from "vitest";
import { buildTrendPoints, shortDate, trendStat } from "./trends";
import { taproomSalesCents } from "./periodSales";
import type { PayPeriodSummary } from "./types";

function period(over: Partial<PayPeriodSummary>): PayPeriodSummary {
  return {
    id: "p", start_date: "2026-06-01", end_date: "2026-06-14", due_date: null, status: "locked",
    locked_at: null, locked_by: null, created_at: "x",
    entryCount: 2, appBasisCents: 200000, appWagesCents: 180000, appCashTipsCents: 20000,
    gustoTotalCents: 700000, gustoTaproomWagesCents: 100000, gustoSalariedWagesCents: 470000,
    gustoTipsCents: 80000, gustoOffAccountBonusCents: 0, gustoEmployerTaxCents: 50000,
    reportUploadedAt: null, reportFilename: null, taproomVarianceCents: 0,
    matchedCount: 0, matchedSumCents: 0, reconciliationCents: null, splitStatus: "none",
    appHours: 100, appTipsCents: 100000, appStaffCount: 5, taproomSalesCents: 800000,
    ...over,
  };
}

describe("shortDate", () => {
  it("labels a date without shifting it across a timezone", () => {
    expect(shortDate("2026-06-01")).toBe("Jun 1");
    expect(shortDate("2026-12-31")).toBe("Dec 31");
  });
});

describe("buildTrendPoints", () => {
  it("derives every ratio from the summary row", () => {
    const [pt] = buildTrendPoints([period({})]);
    expect(pt).toMatchObject({
      label: "Jun 1", range: "Jun 1 – Jun 14",
      taproomWages: 1000, salariedWages: 4700, tips: 800, employerTax: 500, totalCost: 7000,
      hours: 100, staff: 5, sales: 8000,
      labourPct: 12.5,        // 1,000 ÷ 8,000
      salesPerHour: 80,       // 8,000 ÷ 100
      hourlyEarnings: 20,     // 2,000 ÷ 100
      tipsPerHour: 10,        // 1,000 snapshot tips ÷ 100
    });
    // the cost parts add up to the table's Total
    expect(pt.taproomWages + pt.salariedWages + pt.tips + pt.employerTax).toBe(pt.totalCost);
  });

  it("counts an off-account bonus as taproom labour", () => {
    const [pt] = buildTrendPoints([period({ gustoOffAccountBonusCents: 20000 })]);
    expect(pt.labourPct).toBe(15); // (1,000 + 200) ÷ 8,000
  });

  it("leaves out open periods and periods with no Gusto report, oldest first", () => {
    const pts = buildTrendPoints([
      period({ id: "open", start_date: "2026-07-13", status: "open", appHours: null }),
      period({ id: "noReport", start_date: "2026-06-29", gustoTotalCents: null }),
      period({ id: "b", start_date: "2026-06-15" }),
      period({ id: "a", start_date: "2026-06-01" }),
    ]);
    expect(pts.map((p) => p.id)).toEqual(["a", "b"]);
  });

  it("shows no labour % rather than a wild one when sales are missing or zero", () => {
    expect(buildTrendPoints([period({ taproomSalesCents: null })])[0]).toMatchObject({ sales: null, labourPct: null, salesPerHour: null });
    expect(buildTrendPoints([period({ taproomSalesCents: 0 })])[0].labourPct).toBeNull();
    expect(buildTrendPoints([period({ appHours: 0 })])[0]).toMatchObject({ hourlyEarnings: null, tipsPerHour: null });
  });
});

describe("trendStat", () => {
  it("gives latest, change on the prior period, and the average of what exists", () => {
    const pts = buildTrendPoints([
      period({ id: "a", start_date: "2026-06-01", taproomSalesCents: null }),
      period({ id: "b", start_date: "2026-06-15", taproomSalesCents: 1000000 }), // 10%
      period({ id: "c", start_date: "2026-06-29", taproomSalesCents: 500000 }),  // 20%
    ]);
    expect(trendStat(pts, (p) => p.labourPct)).toEqual({ latest: 20, change: 10, average: 15 });
    expect(trendStat(pts.slice(0, 1), (p) => p.labourPct)).toEqual({ latest: null, change: null, average: null });
  });
});

describe("taproomSalesCents", () => {
  it("is POS net less refunds plus prorated manual taproom entries", () => {
    const manual = [
      { startDate: "2026-06-01", endDate: "2026-06-28", amountCents: 28000, accountNumber: "4000" }, // half lands
      { startDate: "2026-06-01", endDate: "2026-06-14", amountCents: 99999, accountNumber: "6110" }, // not taproom sales
    ];
    const pos = { pay_period_id: "p", pos_net_cents: "500000", refund_cents: "1000" };
    expect(taproomSalesCents(pos, manual, "2026-06-01", "2026-06-14")).toBe(500000 - 1000 + 14000);
    expect(taproomSalesCents(undefined, [], "2026-06-01", "2026-06-14")).toBe(0);
  });
});
