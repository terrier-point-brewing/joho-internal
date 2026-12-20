export type JobTitle = "Bartender" | "Brewer" | "Taproom Manager";
export type EmploymentType =
  | "salary_no_overtime"
  | "salary_overtime_eligible"
  | "hourly";
export type TipDistributionModel = "proportional_hours";
export type TipPoolFrequency = "daily" | "weekly" | "biweekly";
export type PayPeriodStatus = "open" | "locked";

export interface PayrollConfig {
  id: string;
  effective_from: string;
  base_rate_cents: number;
  guaranteed_rate_cents: number;
  reported_cash_tips_divisor: number;
  tip_distribution_model: TipDistributionModel;
  tip_pool_frequency: TipPoolFrequency;
  guaranteed_min_frequency: TipPoolFrequency;
  pay_period_frequency: 'weekly' | 'biweekly';
  due_date_days_after_end: number;
  created_at: string;
}

export interface Employee {
  id: string;
  first_name: string;
  last_name: string;
  email: string;
  phone_number: string | null;
  job_title: JobTitle;
  employment_type: EmploymentType;
  receives_tips: boolean;
  square_team_member_id: string | null;
  gusto_employee_id: string | null;
  /** The employee this person reports to — drives who sees whose payroll
   *  (lib/payroll/visibility.ts). */
  manager_id?: string | null;
  active: boolean;
  created_at: string;
}

export interface PayPeriod {
  id: string;
  start_date: string;
  end_date: string;
  due_date: string | null;
  status: PayPeriodStatus;
  locked_at: string | null;
  locked_by: string | null;
  /** Σ excluded card tips frozen at lock (payroll_tip_day_exclusions); null while
   *  open. Pooled by Square but deliberately never paid through payroll — it
   *  stays in GL 2310 Undistributed Tips until finance reclasses it. */
  excluded_tips_cents?: number | null;
  created_at: string;
}

/** A pay period enriched with the per-period rollups shown in the Finance →
 *  Payroll periods table (computed in lib/payroll/periodSummary.ts, no Square).
 *
 *  The four `gusto*` money fields are a partition of the uploaded report —
 *  taproom + salaried + tips + employer tax = gustoTotalCents — so the table
 *  can show the arithmetic instead of asking the reader to trust it. The two
 *  variances each compare like with like:
 *    taproomVarianceCents  app's expectation ↔ Gusto, for shift-tracked staff only
 *    reconciliationCents   Gusto's total cost ↔ what actually left the bank
 *
 *  Nullable money fields are `null` (not 0) when the underlying source is
 *  absent: app basis is null until the period is locked; Gusto figures are
 *  null until a report is uploaded; reconciliation until expenses are matched. */
export interface PayPeriodSummary extends PayPeriod {
  entryCount: number;
  /** Total comp basis (wages + cash tips) from the lock-time snapshot; null if not locked. */
  appBasisCents: number | null;
  /** Wage-only basis (base + paycheck tips + bonus, excludes cash tips); null if not locked. */
  appWagesCents: number | null;
  /** Cash tips portion of appBasisCents — kept by staff directly, never disbursed by Gusto. appWagesCents + appCashTipsCents = appBasisCents. */
  appCashTipsCents: number | null;
  /** Σ of the active Gusto report's GL totals (wages + tips + employer taxes); null if no report. */
  gustoTotalCents: number | null;
  /** Wages posted to the configured taproom account — the only wage bucket the
   *  app has shift data to check. Null if no report or no taproom account configured. */
  gustoTaproomWagesCents: number | null;
  /** Every other wage bucket (salaried brewers, admin). Displayed so the total
   *  adds up, never compared — the app has no independent basis for it. */
  gustoSalariedWagesCents: number | null;
  /** Paycheck tips from the active Gusto report — a balance-sheet pass-through,
   *  but real money in the bank debit, so it belongs in the total. */
  gustoTipsCents: number | null;
  /** Bonus Gusto booked under a non-taproom department for a bartender-table
   *  employee (a salaried manager who also pulls shifts). Lives inside
   *  gustoSalariedWagesCents but the app expects it, so the taproom check adds
   *  it back. Null if no report. */
  gustoOffAccountBonusCents: number | null;
  /** Employer payroll-tax total from the active Gusto report; null if no report or no taxes account configured. */
  gustoEmployerTaxCents: number | null;
  reportUploadedAt: string | null;
  reportFilename: string | null;
  /** appWagesCents − (gustoTaproomWagesCents + gustoTipsCents + gustoOffAccountBonusCents); null if either
   *  side is missing. Tips count on both sides — they're disbursed through the
   *  paycheck and the app has its own tip-pool expectation for them. */
  taproomVarianceCents: number | null;
  matchedCount: number;
  /** Σ|amount| of matched bank withdrawals. */
  matchedSumCents: number;
  /** matchedSumCents − gustoTotalCents; null if no report or no matches. */
  reconciliationCents: number | null;
  splitStatus: "split" | "awaiting" | "none";
  /** Σ snapshot hours across the period's entries; null if not locked. */
  appHours: number | null;
  /** Paycheck + cash tips from the snapshot — the tips those hours earned; null if not locked. */
  appTipsCents: number | null;
  /** Staff with hours in the snapshot; null if not locked. */
  appStaffCount: number | null;
  /** Taproom net sales over the period's days (POS net − refunds + manual
   *  taproom entries); null when sales couldn't be loaded. For an open period
   *  this is sales so far, not the period's total. */
  taproomSalesCents: number | null;
}

export interface PayrollEntry {
  id: string;
  pay_period_id: string;
  employee_id: string;
  hours_worked: number | null;
  paycheck_tips_cents: number | null;
  cash_tips_cents: number | null;
  reported_cash_tips_cents: number | null;
  bonus_cents: number | null;
  adj_hours_worked: number | null;
  adj_paycheck_tips_cents: number | null;
  adj_cash_tips_cents: number | null;
  adj_reported_cash_tips_cents: number | null;
  adj_bonus_cents: number | null;
  admin_notes: string | null;
  created_at: string;
  updated_at: string;
}

/** Values computed fresh from Square data each preview request. */
export interface PayrollEntryComputed {
  employee_id: string;
  hours_worked: number;
  paycheck_tips_cents: number;
  cash_tips_cents: number;
  reported_cash_tips_cents: number;
  bonus_cents: number;
  base_pay_cents: number;
  total_compensation_cents: number;
}

/** Computed values merged with any admin adjustments. Effective_* are final. */
export interface PayrollEntryMerged extends PayrollEntryComputed {
  adj_hours_worked: number | null;
  adj_paycheck_tips_cents: number | null;
  adj_cash_tips_cents: number | null;
  adj_reported_cash_tips_cents: number | null;
  adj_bonus_cents: number | null;
  admin_notes: string | null;
  effective_hours: number;
  /** round(effective_hours × base_rate_cents) — base pay follows the ADJUSTED hours.
   *  Must be used (not the computed `base_pay_cents`) anywhere a total is shown,
   *  because the lock route snapshots `effective_hours` and periodSummary's
   *  `computePeriodBasis` re-derives base pay from that same adjusted figure. */
  effective_base_pay_cents: number;
  effective_paycheck_tips_cents: number;
  effective_cash_tips_cents: number;
  effective_reported_cash_tips_cents: number;
  effective_bonus_cents: number;
  effective_total_compensation_cents: number;
  /** True if this employee has any stored day-level override (payroll_shift_overrides)
   *  in this period. Spec §3: when a period-level adj_* also exists, the period-level
   *  value wins and masks the day override — the Summary row must flag that conflict.
   *  Optional (not set by `mergeAdjustments` itself) — `buildPayrollPreview` attaches
   *  it after merging so `mergeAdjustments`'s frozen-test-covered signature is untouched. */
  has_day_overrides?: boolean;
}

// ── Gusto GL-split upload (payroll_gl_reports / _employees / _totals) ──────

export interface PayrollGlReport {
  id: string;
  pay_period_id: string;
  storage_path: string;
  original_filename: string;
  uploaded_at: string;
  uploaded_by: string;
  superseded_at: string | null;
  /** What this report says will leave the bank, as Gusto's two ACH pulls —
   *  see gustoParser's ExpectedDebits. NULL on reports parsed before amount
   *  matching existed; the matcher skips those periods rather than guessing. */
  expected_net_pay_cents: number | null;
  expected_tax_cents: number | null;
  expected_reimbursements_cents: number | null;
}

export interface PayrollGlReportEmployee {
  id: string;
  report_id: string;
  last_name: string;
  first_name: string;
  department: string;
  job: string | null;
  pay_type: string | null;
  gross_amount_cents: number;
  employer_tax_cents: number;
  /** Gusto "Bonus" sub-rows for this employee; already inside gross_amount_cents. */
  bonus_cents: number;
}

export interface PayrollGlReportTotal {
  id: string;
  report_id: string;
  chart_of_accounts_id: string;
  amount_cents: number;
  bucket_kind: "wages" | "employer_tax" | "tips";
}

export interface TipBucketSummary {
  label: string;
  days: string[];
  tipsPooledCents: number;
  /** What actually landed on employees. Below tipsPooledCents means the day
   *  took tips with nobody eligible on shift; the lock route gates on it. */
  tipsAttributedCents: number;
  /** Pool of days excluded from payroll on the record — not in tipsPooledCents. */
  tipsExcludedCents: number;
  /** Card tips on event tickets — carved out of the pool, settled from the Events tab. */
  tipsEventCents: number;
  exclusions: Array<{ date: string; reason: string; snapshotCents: number; liveCents: number }>;
}

/** Full preview response from /api/payroll/periods/[id]/preview */
export interface PayrollPreview {
  period: PayPeriod;
  config: PayrollConfig;
  entries: PayrollEntryMerged[];
  /** Hourly tip-eligible employees that correspond to `entries`, by index/id. */
  employees: Employee[];
  salaried_employees: Employee[];
  total_pooled_tips_cents: number;
  /** Card tips Square pooled that payroll deliberately leaves in GL 2310. */
  total_excluded_tips_cents: number;
  /** Card tips on event tickets, never in the taproom pool (settled from the Events tab). */
  total_event_tips_cents: number;
  /** Event tips settled THROUGH payroll — already inside the entries' paycheck tips. */
  total_event_payout_cents: number;
  /** Per-bucket tip totals (1 for biweekly, 2 for weekly, N for daily). */
  tip_buckets: TipBucketSummary[];
}
