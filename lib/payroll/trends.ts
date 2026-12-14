/**
 * Per-period trend points for Finance → Payroll → Trends, derived from the same
 * PayPeriodSummary rows the periods table shows — so a bar here and a cell there
 * can never disagree.
 *
 * Only periods that are locked AND have a Gusto report are charted: an open
 * period has no hours snapshot and only part of its sales, and a period without
 * a report has no cost. Drawing either would show a dip that isn't one.
 */
import type { PayPeriodSummary } from "./types";

export interface TrendPoint {
  id: string;
  /** Axis label — the period's start, e.g. "Jun 1". */
  label: string;
  /** Tooltip label — "Jun 1 – Jun 14". */
  range: string;
  // Cost partition, dollars. The four add up to totalCost (= the table's Total).
  taproomWages: number;
  salariedWages: number;
  tips: number;
  employerTax: number;
  totalCost: number;
  hours: number;
  staff: number;
  /** Taproom sales, dollars; null when unavailable. */
  sales: number | null;
  /** Taproom wages ÷ taproom sales, percent. Tips are the guests' money and
   *  employer tax isn't split by department, so neither is in the numerator. */
  labourPct: number | null;
  /** Taproom sales ÷ hours worked, dollars. */
  salesPerHour: number | null;
  /** Everything a shift pays (base + paycheck tips + cash tips + bonus) ÷ hours. */
  hourlyEarnings: number | null;
  /** Paycheck + cash tips ÷ hours — both from the locked snapshot, so the
   *  tips are the ones those hours earned. */
  tipsPerHour: number | null;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-06-01" → "Jun 1". Parsed by hand: `new Date("YYYY-MM-DD")` is UTC
 *  midnight, which is the previous day in the brewery's timezone. */
export function shortDate(iso: string): string {
  const [, m, d] = iso.split("-").map(Number);
  return `${MONTHS[m - 1]} ${d}`;
}

const dollars = (cents: number | null) => (cents ?? 0) / 100;
const ratio = (num: number, den: number | null) => (den !== null && den > 0 ? num / den : null);

export function buildTrendPoints(summaries: PayPeriodSummary[]): TrendPoint[] {
  return summaries
    .filter((p) => p.status === "locked" && p.gustoTotalCents !== null && p.appHours !== null)
    .sort((a, b) => a.start_date.localeCompare(b.start_date))
    .map((p) => {
      const hours = p.appHours ?? 0;
      const taproomLabourCents = (p.gustoTaproomWagesCents ?? 0) + (p.gustoOffAccountBonusCents ?? 0);
      const sales = p.taproomSalesCents !== null && p.taproomSalesCents > 0 ? p.taproomSalesCents : null;
      const pct = ratio(taproomLabourCents, sales);
      return {
        id: p.id,
        label: shortDate(p.start_date),
        range: `${shortDate(p.start_date)} – ${shortDate(p.end_date)}`,
        taproomWages: dollars(p.gustoTaproomWagesCents),
        salariedWages: dollars(p.gustoSalariedWagesCents),
        tips: dollars(p.gustoTipsCents),
        employerTax: dollars(p.gustoEmployerTaxCents),
        totalCost: dollars(p.gustoTotalCents),
        hours,
        staff: p.appStaffCount ?? 0,
        sales: sales === null ? null : sales / 100,
        labourPct: pct === null ? null : pct * 100,
        salesPerHour: sales === null ? null : ratio(sales / 100, hours),
        hourlyEarnings: ratio(dollars(p.appBasisCents), hours),
        tipsPerHour: ratio(dollars(p.appTipsCents), hours),
      };
    });
}

export interface TrendStat {
  latest: number | null;
  /** latest − the period before it; null when either is missing. */
  change: number | null;
  /** Mean over every charted period that has the value. */
  average: number | null;
}

/** Latest value, its change on the prior period, and the all-period average. */
export function trendStat(points: TrendPoint[], pick: (p: TrendPoint) => number | null): TrendStat {
  const values = points.map(pick);
  const latest = values.at(-1) ?? null;
  const prior = values.at(-2) ?? null;
  const present = values.filter((v): v is number => v !== null);
  return {
    latest,
    change: latest !== null && prior !== null ? latest - prior : null,
    average: present.length > 0 ? present.reduce((s, v) => s + v, 0) / present.length : null,
  };
}
