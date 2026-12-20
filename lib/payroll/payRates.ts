/**
 * Pay rates (employee_pay_rates) and the wage a rate implies for one pay
 * period. Pure — the table is read only by the payroll:manage routes.
 *
 * amount_cents is per HOUR for "hourly" and per YEAR for "salary".
 */

export type PayBasis = "hourly" | "salary";

export interface EmployeePayRate {
  id: string;
  employee_id: string;
  effective_from: string; // YYYY-MM-DD
  pay_basis: PayBasis;
  amount_cents: number;
}

/** The rate in force on `date`: the latest row effective on or before it.
 *  Before an employee's first rate, that first rate applies — so setting a
 *  rate today prices the periods already on the books. */
export function rateOn(
  rates: EmployeePayRate[],
  employeeId: string,
  date: string,
): EmployeePayRate | null {
  let best: EmployeePayRate | null = null;
  let earliest: EmployeePayRate | null = null;
  for (const r of rates) {
    if (r.employee_id !== employeeId) continue;
    if (!earliest || r.effective_from < earliest.effective_from) earliest = r;
    if (r.effective_from > date) continue;
    if (!best || r.effective_from > best.effective_from) best = r;
  }
  return best ?? earliest;
}

const PERIODS_PER_YEAR = { weekly: 52, biweekly: 26 } as const;

export interface PeriodHours {
  regular: number;
  overtime: number;
  doubleOvertime: number;
}

/**
 * Wages for one pay period, before tips and bonus.
 *  hourly  regular × rate + overtime × 1.5 × rate + double overtime × 2 × rate
 *  salary  annual ÷ pay periods per year — hours don't change it
 */
export function periodWagesCents(
  rate: Pick<EmployeePayRate, "pay_basis" | "amount_cents">,
  hours: PeriodHours,
  frequency: "weekly" | "biweekly",
): number {
  if (rate.pay_basis === "salary") {
    return Math.round(rate.amount_cents / PERIODS_PER_YEAR[frequency]);
  }
  return Math.round(
    rate.amount_cents * (hours.regular + hours.overtime * 1.5 + hours.doubleOvertime * 2),
  );
}

export function describeRate(rate: Pick<EmployeePayRate, "pay_basis" | "amount_cents">): string {
  const dollars = (rate.amount_cents / 100).toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: rate.pay_basis === "salary" && rate.amount_cents % 100 === 0 ? 0 : 2,
  });
  return rate.pay_basis === "salary" ? `${dollars}/yr` : `${dollars}/hr`;
}
