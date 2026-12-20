import { describe, it, expect } from "vitest";
import { rateOn, periodWagesCents, describeRate, type EmployeePayRate } from "./payRates";

const rate = (o: Partial<EmployeePayRate>): EmployeePayRate => ({
  id: "r", employee_id: "e1", effective_from: "2026-01-01", pay_basis: "hourly", amount_cents: 2000, ...o,
});

describe("rateOn", () => {
  const rates = [
    rate({ id: "a", effective_from: "2026-01-01", amount_cents: 2000 }),
    rate({ id: "b", effective_from: "2026-07-01", amount_cents: 2200 }),
    rate({ id: "c", employee_id: "e2", effective_from: "2026-03-01" }),
  ];
  it("picks the latest row on or before the date", () => {
    expect(rateOn(rates, "e1", "2026-06-30")?.id).toBe("a");
    expect(rateOn(rates, "e1", "2026-07-01")?.id).toBe("b");
  });
  it("applies the first rate to earlier dates; null for an unknown employee", () => {
    expect(rateOn(rates, "e1", "2025-12-31")?.id).toBe("a");
    expect(rateOn(rates, "nobody", "2026-12-01")).toBeNull();
  });
});

describe("periodWagesCents", () => {
  const none = { regular: 0, overtime: 0, doubleOvertime: 0 };
  it("salary is annual over the periods in a year, whatever the hours", () => {
    const r = rate({ pay_basis: "salary", amount_cents: 5_200_000 });
    expect(periodWagesCents(r, none, "biweekly")).toBe(200_000);
    expect(periodWagesCents(r, { ...none, regular: 80 }, "weekly")).toBe(100_000);
  });
  it("hourly pays overtime at 1.5× and double overtime at 2×", () => {
    expect(periodWagesCents(rate({}), { regular: 40, overtime: 2, doubleOvertime: 1 }, "biweekly")).toBe(
      2000 * 40 + 3000 * 2 + 4000,
    );
  });
  it("rounds fractional hours to the cent", () => {
    expect(periodWagesCents(rate({ amount_cents: 700 }), { ...none, regular: 24.3667 }, "biweekly")).toBe(17057);
  });
});

describe("describeRate", () => {
  it("formats both bases", () => {
    expect(describeRate(rate({}))).toBe("$20.00/hr");
    expect(describeRate(rate({ pay_basis: "salary", amount_cents: 5_200_000 }))).toBe("$52,000/yr");
  });
});
