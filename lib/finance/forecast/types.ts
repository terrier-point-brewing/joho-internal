// Shared shapes for the Financials forecast.
//
// The forecast is a READING of a statement, never part of one. It is computed
// in the browser from the statement rows already on screen plus the small
// `ForecastDrivers` payload below, so nothing here can change what the P&L,
// cash flow or balance sheet report for a month that has happened. Everything
// in this folder except drivers.server.ts is pure and client-safe.

import type { FinancialsRow } from "@/lib/finance/financials/types";

/** The channels beer leaves the brewery through, as export_transactions names them. */
export type DrawdownChannel = "contract_brewing" | "distribution" | "taproom";

export const DRAWDOWN_CHANNELS: DrawdownChannel[] = ["contract_brewing", "distribution", "taproom"];

/** One brewed batch: when it was brewed, how big, and how much has already left. */
export interface DrawdownBatch {
  brewDate: string; // YYYY-MM-DD
  bbl: number;
  shippedBbl: number;
}

export interface ForecastPartner {
  id: string;
  name: string;
  /** This partner's share (0..1) of trailing invoiced revenue in each channel. */
  shareByChannel: Partial<Record<DrawdownChannel, number>>;
}

/**
 * One income-statement line of a bill an operator has spread over the months it
 * covers (lib/finance/servicePeriod.ts). All amounts are in the statements' own
 * sign: a cost is negative.
 */
export interface ForecastSpreadBill {
  coaId: string;
  /** The whole line. */
  amountCents: number;
  /** What one fully covered month costs. */
  monthlyCents: number;
  /** How long the bill covers, in whole months — the interval it is assumed to renew at. */
  periodMonths: number;
  periodStartMonth: string; // YYYY-MM
  periodEndMonth: string; // YYYY-MM
  /** When each cent reaches the P&L, "YYYY-MM" → cents, months still to come included. */
  recognitionCentsByMonth: Record<string, number>;
  /** The month the money left, or null while the bill is unpaid. */
  paidMonth: string | null;
}

/** What the server knows that the statement rows do not. Built by drivers.server.ts. */
export interface ForecastDrivers {
  asOf: string; // today, brewery-local YYYY-MM-DD
  openMonth: string; // YYYY-MM
  /** Day spacing of the `curves` arrays. */
  curveStepDays: number;
  /**
   * Per channel: cumulative share of a batch's eventual shipments in that
   * channel that had left by day `i * curveStepDays` after brew day. Starts at
   * 0, ends at 1. Measured on mature batches only, so beer that has not had
   * time to ship cannot make the curve look faster than it is.
   */
  curves: Record<DrawdownChannel, number[]>;
  /** Per channel: shipped bbl ÷ brewed bbl across mature batches. */
  shipFraction: Record<DrawdownChannel, number>;
  /** Batches recent enough to still have beer to ship. */
  batches: DrawdownBatch[];
  /** Brewed bbl per month over the last three ended months. */
  brewPaceBblPerMonth: number;
  /** Actual shipped bbl by channel by month ("YYYY-MM"). */
  shippedBblByMonth: Record<DrawdownChannel, Record<string, number>>;
  /** Accounts a payroll report posts to. */
  payrollCoaIds: string[];
  exciseAccountNumber: string;
  partners: ForecastPartner[];
  cashOnHandCents: number | null;
  /** How many batches the drawdown curve was measured on. */
  matureBatchCount: number;
  /**
   * Bills spread over the months they cover. Forecast from their own schedule
   * rather than from the account's recent history, where a yearly bill is one
   * large month that an average would smear across every month after it.
   */
  spreadBills: ForecastSpreadBill[];
}

export interface ScenarioItem {
  id: string;
  label: string;
  /** Monthly cost in cents. Negative is extra income. */
  amountCents: number;
  startMonth: string; // YYYY-MM
  recurring: boolean;
}

/** Every lever a reader can move. All percentages are plain percent units; 0 means "as history". */
export interface ForecastAssumptions {
  horizonMonths: 3 | 6 | 12;
  /** null = keep brewing at the historical pace. */
  brewBblPerMonth: number | null;
  /** +20 = beer leaves 20% faster than history. */
  drawdownSpeedPct: number;
  /** +5 = 5% more of each batch is lost before it ships. */
  yieldLossPct: number;
  contractPricePct: number;
  distributionPricePct: number;
  /** Compounding month over month. */
  taproomGrowthPctPerMonth: number;
  ingredientCostPct: number;
  payrollPct: number;
  otherOpexPct: number;
  pausedPartnerIds: string[];
  /** Cash flow only: invoices take this many more days to be paid. */
  extraDaysToCollect: number;
  items: ScenarioItem[];
}

export const BASE_ASSUMPTIONS: ForecastAssumptions = {
  horizonMonths: 3,
  brewBblPerMonth: null,
  drawdownSpeedPct: 0,
  yieldLossPct: 0,
  contractPricePct: 0,
  distributionPricePct: 0,
  taproomGrowthPctPerMonth: 0,
  ingredientCostPct: 0,
  payrollPct: 0,
  otherOpexPct: 0,
  pausedPartnerIds: [],
  extraDaysToCollect: 0,
  items: [],
};

export interface ForecastResult {
  /** The months the forecast is extrapolated from. */
  trailingMonths: string[];
  /** The month in progress. */
  openMonth: string;
  /**
   * The key every row carries the REST of the open month under, or null when
   * the statement does not show the open month. On a flow statement it is an
   * amount still to come (actual so far + this = the month); on the balance
   * sheet it is the projected balance at month end.
   */
  restKey: string | null;
  daysLeftInOpenMonth: number;
  forecastMonths: string[];
  /** The statement's rows with the forecast months added, plus any scenario rows. */
  rows: FinancialsRow[];
  /** How each line was forecast, keyed by `methodKey`. */
  methodByKey: Record<string, string>;
  revenueCentsByMonth: Record<string, number>;
  /** Revenue less cost of goods sold and operating expenses — the statement's Operating Income line. Other income and other expenses sit below it. */
  operatingCentsByMonth: Record<string, number>;
  netCentsByMonth: Record<string, number>;
  /** Projected shipped bbl, all channels. */
  shippedBblByMonth: Record<string, number>;
  /** Cash flow only: projected cash at the end of the open month and of each forecast month. Null when cash on hand is unknown. */
  cashEndCentsByMonth: Record<string, number> | null;
  /** Cash flow only: the projected-cash line, shaped like a statement row so the table can draw it. */
  cashRow: FinancialsRow | null;
}

/** The headline of a cash projection, for the runway callout. */
export interface CashOutlook {
  todayCents: number;
  endMonth: string;
  endCents: number;
  lowMonth: string;
  lowCents: number;
  /** First month cash ends below zero, if any inside the horizon. */
  runsOutMonth: string | null;
  /** Months the ending cash lasts at the forecast's average monthly burn. Null when not burning. */
  runwayMonthsAfter: number | null;
}

/** One saved forecast figure: what was expected for `targetMonth`, as it stood in `madeMonth`. */
export interface ForecastSnapshot {
  madeMonth: string;
  targetMonth: string;
  statement: "pl" | "cash_flow";
  revenueCents: number;
  netCents: number;
  shippedBbl: number;
  madeOn: string;
}
