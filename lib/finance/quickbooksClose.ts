// Closing a month in QuickBooks: one prepared journal entry, uploaded by hand.
//
// QuickBooks is a second set of books the app cannot see into. Ramp can post
// card charges and bills there, but not the debits vendors pull straight from
// the Ramp account (payroll, insurance, tax payments, utilities) -- its API can
// neither code those nor mark them ready -- and nothing Ramp never saw (taproom
// sales, invoices, depreciation, inventory relief, excise) goes that way at
// all. Two routes into one ledger means two things to check every month and a
// standing double count. So there is one route: a journal entry per month.
//
// ── Why the entry is a catch-up and not "this month's figures" ───────────────
// The obvious entry -- this month's P&L plus this month's balance movements --
// was built first and measured against real months. It left $880, $9,064 and
// $1,008 unplaced for September to November 2026, because the app's books are
// not additive month by month: a fix made in October to a July line moves
// October's balances (retained earnings is recomputed from inception) but
// appears in July's P&L, which a month-only entry never looks at again.
//
// So the entry is defined by where every account should stand, not by what
// happened this month:
//
//     line for an account  =  where it stands through this month
//                             −  everything already recorded for it
//
// "Where it stands" is the month-end balance for a balance-sheet account and
// the running total from inception for a P&L account. "Already recorded" is
// the sum of every stored entry: the baseline taken when uploading began, and
// each month uploaded since. A late correction to an old month therefore
// arrives in the next entry, on its real account, without anyone finding it.
//
// Retained earnings (GL 3300) is left out: it is the running total of the P&L
// lines already in the entry, and QuickBooks rolls it up itself. What is then
// left over is the app's own balancing difference, and only the CHANGE in it
// since the last entry. It goes on one named line, never spread or hidden.
//
// ── Wages earned and not yet paid ────────────────────────────────────────────
// The P&L counts a pay run across the days worked, so a run covering late
// October and paid in November puts most of its cost in October. Nothing on
// the app's balance sheet holds the other side of that at 31 October: the cash
// has not left, and retained earnings only counts runs dated by then. Left
// alone it lands on the leftover line and reverses a month later ($4,604,
// $5,660 and $6,443 at September to November 2026, traced to the cent).
//
// It is a liability, so the entry gives it its own account, Accrued Wages
// (GL 2330): the cost already in the P&L through the month, from pay runs
// dated after it. The leftover line is then only the balancing difference.
//
// ── Stock that was on the shelves when tracking began ────────────────────────
// The first value a shelf ever had is an opening balance, not a month's cost:
// the P&L leaves it out, and the app's retained earnings absorbs it so its own
// balance sheet ties. The entry carries the P&L and not retained earnings, so
// that value ($35,887.33, the July 2026 shelves) had no other side and sat on
// the leftover line. It is equity the business started with, and it goes where
// QuickBooks keeps exactly that: Opening Balance Equity (GL 3400).
//
// ── What is stored ───────────────────────────────────────────────────────────
// Every entry is stored line by line when it is prepared, and the file a
// person downloads is that stored entry, not a recomputation. The P&L under a
// closed month keeps moving (a remap, a late sync); a file rebuilt on Thursday
// would not be the one imported on Tuesday, and the next month's catch-up would
// then be measured against something QuickBooks never received.
import type { SupabaseClient } from "@supabase/supabase-js";
import { buildFinancials } from "@/lib/finance/financials/buildFinancials";
import { aggregateRows } from "@/lib/finance/financials/aggregateRows";
import type { CoaRecord, ExpenseRecord } from "@/lib/finance/financials/aggregateRows";
import { fetchCoa, fetchExpenses } from "@/lib/finance/financials/fetchSources";
import { fetchInventoryValueSeries } from "@/lib/finance/inventoryRelief";
import { currentBreweryMonth } from "@/lib/utils/datetime";
import { monthsThroughPeriodEnd } from "@/lib/finance/balances/providers/retainedEarnings";
import { fetchBalances } from "@/lib/finance/balances/snapshot";
import { debitCredit } from "@/lib/finance/export/postings";
import { monthEnd } from "@/lib/finance/manualEntries";

type AdminClient = SupabaseClient;

/** How far back a month closed here but not in QuickBooks is still chased. */
export const QUICKBOOKS_CLOSE_LOOKBACK_DAYS = 62;

/**
 * The first month that goes to QuickBooks as an uploaded journal. Every month
 * before it reached QuickBooks through Ramp's own sync, line by line, so a
 * journal for one of those would enter the same spending a second time. The
 * journal is refused for them, not merely discouraged.
 */
export const QUICKBOOKS_UPLOAD_FIRST_PERIOD = "2027-01-31";

/** The first day whose spending is no longer Ramp's to send. */
export const QUICKBOOKS_UPLOAD_FIRST_DAY = `${QUICKBOOKS_UPLOAD_FIRST_PERIOD.slice(0, 8)}01`;

/** The year the app's books begin; the P&L running total is summed from here. */
export const FIRST_BOOK_YEAR = 2026;

/**
 * The account the leftover goes to: a suspense account (GL 2900), the usual
 * name for money held until someone works out where it belongs. It is a real
 * row in the chart so its name and number come from one place, and it must
 * exist in QuickBooks under the same name before the first import.
 */
export const SUSPENSE_ACCOUNT_NUMBER = "2900";

/** The name used if the chart row is ever missing; the same as the row's own. */
export const BALANCING_ACCOUNT_NAME = "Suspense";

/** Wages and payroll taxes earned by month end and paid after it. Under Payroll Liabilities (2300). */
export const ACCRUED_WAGES_ACCOUNT_NUMBER = "2330";

/** Where stock already on the shelves when tracking began is recognised. Already in QuickBooks' chart. */
export const OPENING_BALANCE_EQUITY_ACCOUNT_NUMBER = "3400";

/**
 * The value each shelf had the first month it was ever valued, for shelves
 * first valued by `month`. Positive: an asset the business already owned.
 */
export function openingInventoryCents(series: { valueByMonth: Record<string, number> }[], month: string): number {
  let total = 0;
  for (const s of series) {
    const first = Object.keys(s.valueByMonth).sort()[0];
    if (first && first <= month) total += s.valueByMonth[first];
  }
  return total;
}

/** How far past a month end a pay run that began inside it can be dated. A pay period plus the wait for payday is under a month; this is double that. */
const PAY_RUN_LOOKAHEAD_DAYS = 62;

const INCOME_STATEMENT_SECTIONS: ReadonlySet<string> = new Set(["revenue", "other_income", "cogs", "expenses", "other_expense", "unmapped"]);

export function isIncomeStatementSection(section: string): boolean {
  return INCOME_STATEMENT_SECTIONS.has(section);
}

export function closesByUpload(periodEnd: string): boolean {
  return periodEnd >= QUICKBOOKS_UPLOAD_FIRST_PERIOD;
}

export function previousPeriodEnd(periodEnd: string): string {
  const [y, m] = periodEnd.split("-").map(Number);
  const prev = m === 1 ? `${y - 1}-12-01` : `${y}-${String(m - 1).padStart(2, "0")}-01`;
  return monthEnd(prev);
}

/** The month whose close is the baseline: the last one Ramp's sync carried. */
export const BASELINE_PERIOD = previousPeriodEnd(QUICKBOOKS_UPLOAD_FIRST_PERIOD);

export type JournalKind = "baseline" | "month";
export type JournalStatus = "prepared" | "uploaded" | "voided";

export interface JournalLine {
  /** null on the balancing line, which belongs to no account in the app's chart. */
  coaId: string | null;
  /** Full QuickBooks account path, "Parent:Child", as the chart was uploaded. */
  account: string;
  accountNumber: string | null;
  kind: "pl" | "balance_sheet" | "balancing";
  /**
   * The amount in the app's own convention (income and assets positive, costs
   * and liabilities negative). This is what the next catch-up subtracts.
   */
  signedCents: number;
  debitCents: number;
  creditCents: number;
}

export interface Journal {
  periodEnd: string;
  kind: JournalKind;
  journalNo: string;
  lines: JournalLine[];
  totalCents: number;
  /** What the balancing line carries; 0 when the entry ties on its own. */
  balancingCents: number;
  /**
   * P&L money with no account that has appeared (or gone) since the last
   * recorded entry. It has no line to go on, so it ends up inside the balancing
   * figure. A month's entry is refused while this is not zero; the baseline
   * simply records what was already unplaced when uploading began (one invoice
   * is left without an account on purpose).
   */
  unmappedCents: number;
}

export interface StoredJournal extends Journal {
  id: string;
  status: JournalStatus;
  preparedAt: string;
  uploadedAt: string | null;
  uploadedByEmail: string | null;
}

export interface AccountRef {
  id: string;
  accountName: string;
  accountNumber: string | null;
  statementSection: string;
}

/** Where every account stands through a month, in the app's convention. */
export interface Standing {
  /** coaId -> signed cents. P&L accounts carry their running total; balance-sheet accounts their balance. */
  byAccount: Map<string, number>;
  unmappedCents: number;
}

// ── pure ────────────────────────────────────────────────────────────────────

/**
 * The entry that moves QuickBooks from what has been recorded to where the app
 * stands. `recorded` is the sum of every stored entry's signed amounts, by
 * account. With nothing recorded this is the baseline: the whole position.
 */
export function buildCatchUpJournal(input: {
  periodEnd: string;
  kind: JournalKind;
  standing: Standing;
  recorded: Map<string, number>;
  /** Unplaced P&L money already inside recorded entries' balancing figures. */
  recordedUnmappedCents?: number;
  accounts: AccountRef[];
}): Journal {
  const byId = new Map(input.accounts.map((a) => [a.id, a]));
  const lines: JournalLine[] = [];

  // An account that was recorded before and has since vanished from the
  // standing (its last line remapped away) still needs reversing to zero.
  const suspense = input.accounts.find((a) => a.accountNumber === SUSPENSE_ACCOUNT_NUMBER);
  const ids = new Set([...input.standing.byAccount.keys(), ...input.recorded.keys()]);
  for (const coaId of ids) {
    const account = byId.get(coaId);
    // Suspense only ever receives the leftover below; it has no standing of its own.
    if (!account || account.id === suspense?.id) continue;
    const signedCents = (input.standing.byAccount.get(coaId) ?? 0) - (input.recorded.get(coaId) ?? 0);
    if (signedCents === 0) continue;
    lines.push({
      coaId,
      account: account.accountName,
      accountNumber: account.accountNumber,
      kind: isIncomeStatementSection(account.statementSection) ? "pl" : "balance_sheet",
      signedCents,
      ...debitCredit(signedCents, account.statementSection),
    });
  }

  lines.sort((a, b) => (a.accountNumber ?? "~").localeCompare(b.accountNumber ?? "~") || a.account.localeCompare(b.account));

  const debits = lines.reduce((sum, l) => sum + l.debitCents, 0);
  const credits = lines.reduce((sum, l) => sum + l.creditCents, 0);
  const balancingCents = debits - credits;
  if (balancingCents !== 0) {
    lines.push({
      coaId: null,
      account: suspense?.accountName ?? BALANCING_ACCOUNT_NAME,
      accountNumber: suspense?.accountNumber ?? null,
      kind: "balancing",
      // Recorded on the debit-positive side, like a balance-sheet account.
      signedCents: -balancingCents,
      debitCents: balancingCents < 0 ? -balancingCents : 0,
      creditCents: balancingCents > 0 ? balancingCents : 0,
    });
  }

  const month = input.periodEnd.slice(0, 7);
  return {
    periodEnd: input.periodEnd,
    kind: input.kind,
    journalNo: input.kind === "baseline" ? `TPB-${month}-BASE` : `TPB-${month}`,
    lines,
    totalCents: Math.max(debits, credits),
    balancingCents,
    unmappedCents: input.standing.unmappedCents - (input.recordedUnmappedCents ?? 0),
  };
}

/** Sum of stored entries' signed amounts by account. Balancing lines have no account and are skipped. */
export function sumRecorded(lines: Pick<JournalLine, "coaId" | "signedCents">[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const l of lines) {
    if (l.coaId) out.set(l.coaId, (out.get(l.coaId) ?? 0) + l.signedCents);
  }
  return out;
}

function csvCell(value: string): string {
  return /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

function money(cents: number): string {
  return cents === 0 ? "" : (cents / 100).toFixed(2);
}

/** QuickBooks Online's journal-entry import layout: one row per line, one journal number throughout. */
export function journalCsv(journal: Journal): string {
  const [y, m, d] = journal.periodEnd.split("-");
  const date = `${m}/${d}/${y}`;
  const memo = `Month-end close ${journal.periodEnd.slice(0, 7)} from TPB Internal`;
  const rows = journal.lines.map((l) =>
    [journal.journalNo, date, l.account, money(l.debitCents), money(l.creditCents), memo].map(csvCell).join(","),
  );
  return ["Journal No,Journal Date,Account Name,Debits,Credits,Description", ...rows].join("\n") + "\n";
}

interface StateEvent { period_end: string; action: "closed" | "reopened"; created_at: string }

/** The periods whose newest event is a close. */
export function closedPeriods(events: StateEvent[]): Set<string> {
  const latest = new Map<string, StateEvent>();
  for (const e of events) {
    const seen = latest.get(e.period_end);
    if (!seen || e.created_at > seen.created_at) latest.set(e.period_end, e);
  }
  return new Set(Array.from(latest.values()).filter((e) => e.action === "closed").map((e) => e.period_end));
}

/**
 * Months closed in the app and not yet uploaded to QuickBooks, oldest first.
 * Never one from before the upload began, and only recent ones: an old month
 * nobody uploaded is caught up by the next entry anyway.
 */
export function quickbooksCloseDue(appEvents: StateEvent[], uploadedPeriods: Set<string>, today: string): string[] {
  const cutoff = new Date(Date.parse(`${today}T00:00:00Z`) - QUICKBOOKS_CLOSE_LOOKBACK_DAYS * 86_400_000).toISOString().slice(0, 10);
  return Array.from(closedPeriods(appEvents))
    .filter((p) => p >= cutoff && closesByUpload(p) && !uploadedPeriods.has(p))
    .sort();
}

/**
 * The earliest month that must be uploaded before `periodEnd` can be. Entries
 * go in order: a catch-up would quietly absorb a skipped month's figures and
 * date them a month late.
 */
export function earlierMonthOwed(periodEnd: string, closedHere: Set<string>, uploadedPeriods: Set<string>): string | null {
  const owed = Array.from(closedHere)
    .filter((p) => closesByUpload(p) && p < periodEnd && !uploadedPeriods.has(p))
    .sort();
  return owed[0] ?? null;
}

/** P&L amounts by account (and those with none), in the app's convention. */
export interface Slices {
  byAccount: Map<string, number>;
  unmappedCents: number;
}

/**
 * The P&L cost that falls in months through `periodEnd` from pay runs dated
 * AFTER it. Runs through the statement's own aggregation, so the split between
 * months is the one the P&L shows and cannot drift from it.
 */
export function payrollEarnedBy(expenses: ExpenseRecord[], coa: CoaRecord[], periodEnd: string): Slices {
  const out: Slices = { byAccount: new Map(), unmappedCents: 0 };
  const late = expenses.filter(
    (e) => e.payrollPeriod && e.accountingDate && e.accountingDate > periodEnd && e.payrollPeriod.start <= periodEnd,
  );
  if (late.length === 0) return out;

  const months = monthsThroughPeriodEnd(late.map((e) => e.payrollPeriod?.start), periodEnd);
  const rows = aggregateRows({ pos: [], invoiceLines: [], expenses: late, bank: [], refunds: [], tipAccruals: [], taxAccruals: [], coa, months });
  for (const row of rows) {
    if (!isIncomeStatementSection(row.statementSection)) continue;
    let cents = 0;
    for (const m of months) cents += row.amountCentsByMonth[m] ?? 0;
    if (cents === 0) continue;
    if (row.coaId) out.byAccount.set(row.coaId, (out.byAccount.get(row.coaId) ?? 0) + cents);
    else out.unmappedCents += cents;
  }
  return out;
}

export function slicesTotal(slices: Slices): number {
  let total = slices.unmappedCents;
  for (const cents of slices.byAccount.values()) total += cents;
  return total;
}

// ── loaders ─────────────────────────────────────────────────────────────────

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

async function loadPayrollEarnedBy(admin: AdminClient, periodEnd: string, coa: CoaRecord[]): Promise<Slices> {
  const from = addDays(periodEnd, 1);
  const to = addDays(periodEnd, PAY_RUN_LOOKAHEAD_DAYS);
  const expenses = await fetchExpenses(
    admin,
    { startDateStr: from, start: `${from}T00:00:00Z`, endDateStr: to, end: `${addDays(to, 1)}T00:00:00Z` },
    false,
  );
  return payrollEarnedBy(expenses, coa, periodEnd);
}

async function retainedEarningsAccounts(admin: AdminClient): Promise<Set<string>> {
  const { data, error } = await admin
    .from("balance_sheet_account_sources")
    .select("chart_of_accounts_id")
    .eq("active", true)
    .eq("provider_key", "retainedEarnings");
  if (error) throw new Error(error.message);
  return new Set(((data ?? []) as { chart_of_accounts_id: string }[]).map((r) => r.chart_of_accounts_id));
}

/** Where every account stands through `periodEnd`, and the chart to name them with. */
export async function loadStanding(admin: AdminClient, periodEnd: string): Promise<{ standing: Standing; accounts: AccountRef[] }> {
  const month = periodEnd.slice(0, 7);
  const lastYear = Number(month.slice(0, 4));
  const years: number[] = [];
  for (let y = FIRST_BOOK_YEAR; y <= lastYear; y++) years.push(y);

  // One year at a time: each statement is itself a fan-out of paged reads, and
  // the API layer stalls under a burst.
  const statements: { year: number; pl: Awaited<ReturnType<typeof buildFinancials>> }[] = [];
  for (const year of years) statements.push({ year, pl: await buildFinancials({ statement: "pl", year }) });
  const [balances, skip, coa] = await Promise.all([fetchBalances(admin, [month]), retainedEarningsAccounts(admin), fetchCoa(admin)]);
  const accounts = statements[statements.length - 1].pl.coaAccounts;

  // Pay runs dated after a cut-off, for the month end itself and for every
  // year end behind it (see below). Small reads, one at a time.
  const yearEnds = years.map((y) => `${y}-12-31`).filter((d) => d <= periodEnd);
  const earnedBy = new Map<string, Slices>();
  for (const cutoff of new Set([...yearEnds, periodEnd])) earnedBy.set(cutoff, await loadPayrollEarnedBy(admin, cutoff, coa));

  const byAccount = new Map<string, number>();
  let unmappedCents = 0;
  const add = (coaId: string | null, cents: number) => {
    if (cents === 0) return;
    if (coaId) byAccount.set(coaId, (byAccount.get(coaId) ?? 0) + cents);
    else unmappedCents += cents;
  };

  for (const { year, pl } of statements) {
    // The current year's statement is a trailing twelve months and reaches
    // back into last year. Each month is counted once, from its own year.
    const own = pl.months.filter((m) => m.startsWith(`${year}-`) && m <= month);
    for (const row of pl.rows) {
      // Only income-statement rows. The same response carries spending coded to
      // balance-sheet accounts (a tax payment against its payable, malt into
      // inventory); those are in the balances below and are no part of net income.
      if (!isIncomeStatementSection(row.statementSection)) continue;
      let cents = 0;
      for (const m of own) cents += row.amountCentsByMonth[m] ?? 0;
      add(row.coaId, cents);
    }
  }
  // A finished year's statement stops reading at 31 December, so the December
  // share of a pay run dated in January is in neither year's own months.
  // Retained earnings does count it, from January on; so does this.
  for (const yearEnd of yearEnds) {
    const slices = earnedBy.get(yearEnd)!;
    for (const [coaId, cents] of slices.byAccount) add(coaId, cents);
    add(null, slices.unmappedCents);
  }

  // The other side of wages counted and not yet paid. Costs are negative here
  // and so are liabilities, so the figure carries over as it is.
  const accrued = accounts.find((a) => a.accountNumber === ACCRUED_WAGES_ACCOUNT_NUMBER);
  if (accrued) {
    // Set here and nowhere else: if the account is ever given a balance of its
    // own in the app, that must replace this, not add to it.
    skip.add(accrued.id);
    const owed = slicesTotal(earnedBy.get(periodEnd)!);
    if (owed !== 0) byAccount.set(accrued.id, owed);
  }

  for (const [coaId, byMonth] of balances) {
    if (skip.has(coaId)) continue;
    const cents = byMonth[month] ?? 0;
    if (cents !== 0) byAccount.set(coaId, (byAccount.get(coaId) ?? 0) + cents);
  }

  // Opening stock, on top of whatever Opening Balance Equity already holds.
  // Equity is negative in this convention, so an asset brought in counts down.
  const openingEquity = accounts.find((a) => a.accountNumber === OPENING_BALANCE_EQUITY_ACCOUNT_NUMBER);
  if (openingEquity) {
    const opening = openingInventoryCents(await fetchInventoryValueSeries(admin, [month], currentBreweryMonth()), month);
    if (opening !== 0) byAccount.set(openingEquity.id, (byAccount.get(openingEquity.id) ?? 0) - opening);
  }

  return { standing: { byAccount, unmappedCents }, accounts };
}

interface JournalRow {
  id: string;
  period_end: string;
  kind: JournalKind;
  status: JournalStatus;
  journal_no: string;
  prepared_at: string;
  uploaded_at: string | null;
  uploaded_by: string | null;
}

interface LineRow {
  journal_id: string;
  chart_of_accounts_id: string | null;
  account_name: string;
  account_number: string | null;
  kind: JournalLine["kind"];
  signed_cents: number;
  debit_cents: number;
  credit_cents: number;
}

const JOURNAL_COLUMNS = "id, period_end, kind, status, journal_no, prepared_at, uploaded_at, uploaded_by";
const LINE_COLUMNS = "journal_id, chart_of_accounts_id, account_name, account_number, kind, signed_cents, debit_cents, credit_cents";

function toLine(r: LineRow): JournalLine {
  return {
    coaId: r.chart_of_accounts_id,
    account: r.account_name,
    accountNumber: r.account_number,
    kind: r.kind,
    signedCents: r.signed_cents,
    debitCents: r.debit_cents,
    creditCents: r.credit_cents,
  };
}

/** Signed amounts by account across every entry that counts as recorded: the baseline and each uploaded month. */
export async function loadRecorded(admin: AdminClient): Promise<{ byAccount: Map<string, number>; unmappedCents: number }> {
  const { data: journals, error } = await admin.from("quickbooks_journals").select("id, unmapped_cents").eq("status", "uploaded");
  if (error) throw new Error(error.message);
  const rows = (journals ?? []) as { id: string; unmapped_cents: number }[];
  const ids = rows.map((j) => j.id);
  const unmappedCents = rows.reduce((sum, j) => sum + j.unmapped_cents, 0);
  if (ids.length === 0) return { byAccount: new Map(), unmappedCents };
  // A handful of entries a year, so one `.in()` stays far below the URL limit
  // that makes long id lists need chunking.
  const { data: lines, error: lineError } = await admin
    .from("quickbooks_journal_lines")
    .select("chart_of_accounts_id, signed_cents")
    .in("journal_id", ids)
    .limit(20000);
  if (lineError) throw new Error(lineError.message);
  const byAccount = sumRecorded(((lines ?? []) as { chart_of_accounts_id: string | null; signed_cents: number }[]).map((l) => ({ coaId: l.chart_of_accounts_id, signedCents: l.signed_cents })));
  return { byAccount, unmappedCents };
}

/** Month-ends that have an uploaded month entry. */
export async function loadUploadedPeriods(admin: AdminClient): Promise<Set<string>> {
  const { data, error } = await admin.from("quickbooks_journals").select("period_end").eq("kind", "month").eq("status", "uploaded");
  if (error) throw new Error(error.message);
  return new Set(((data ?? []) as { period_end: string }[]).map((r) => r.period_end));
}

/** The live entry for a month: its uploaded one if there is one, else the prepared draft. */
export async function readJournal(admin: AdminClient, periodEnd: string, kind: JournalKind = "month"): Promise<StoredJournal | null> {
  const { data, error } = await admin
    .from("quickbooks_journals")
    .select(JOURNAL_COLUMNS)
    .eq("period_end", periodEnd)
    .eq("kind", kind)
    .in("status", ["prepared", "uploaded"])
    .order("prepared_at", { ascending: false });
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as JournalRow[];
  const row = rows.find((r) => r.status === "uploaded") ?? rows[0];
  if (!row) return null;

  const { data: lineRows, error: lineError } = await admin.from("quickbooks_journal_lines").select(LINE_COLUMNS).eq("journal_id", row.id).limit(5000);
  if (lineError) throw new Error(lineError.message);
  const lines = ((lineRows ?? []) as LineRow[])
    .map(toLine)
    .sort((a, b) => Number(a.kind === "balancing") - Number(b.kind === "balancing") || (a.accountNumber ?? "~").localeCompare(b.accountNumber ?? "~") || a.account.localeCompare(b.account));

  let uploadedByEmail: string | null = null;
  if (row.uploaded_by) {
    const { data: profile } = await admin.from("profiles").select("email").eq("id", row.uploaded_by).maybeSingle();
    uploadedByEmail = (profile as { email: string | null } | null)?.email ?? null;
  }

  const debits = lines.reduce((s, l) => s + l.debitCents, 0);
  const balancing = lines.find((l) => l.kind === "balancing");
  return {
    id: row.id,
    periodEnd: row.period_end,
    kind: row.kind,
    status: row.status,
    journalNo: row.journal_no,
    lines,
    totalCents: debits,
    balancingCents: balancing ? balancing.creditCents - balancing.debitCents : 0,
    unmappedCents: 0,
    preparedAt: row.prepared_at,
    uploadedAt: row.uploaded_at,
    uploadedByEmail,
  };
}

async function storeJournal(admin: AdminClient, journal: Journal, status: JournalStatus, actorId: string): Promise<void> {
  // A fresh draft replaces the old one; an uploaded entry is never replaced.
  const { error: clearError } = await admin
    .from("quickbooks_journals")
    .delete()
    .eq("period_end", journal.periodEnd)
    .eq("kind", journal.kind)
    .eq("status", "prepared");
  if (clearError) throw new Error(clearError.message);

  const now = new Date().toISOString();
  const { data, error } = await admin
    .from("quickbooks_journals")
    .insert({
      period_end: journal.periodEnd,
      kind: journal.kind,
      status,
      journal_no: journal.journalNo,
      unmapped_cents: journal.unmappedCents,
      prepared_by: actorId,
      prepared_at: now,
      uploaded_by: status === "uploaded" ? actorId : null,
      uploaded_at: status === "uploaded" ? now : null,
    })
    .select("id")
    .single();
  if (error) throw new Error(error.message);
  const id = (data as { id: string }).id;

  if (journal.lines.length === 0) return;
  const { error: lineError } = await admin.from("quickbooks_journal_lines").insert(
    journal.lines.map((l) => ({
      journal_id: id,
      chart_of_accounts_id: l.coaId,
      account_name: l.account,
      account_number: l.accountNumber,
      kind: l.kind,
      signed_cents: l.signedCents,
      debit_cents: l.debitCents,
      credit_cents: l.creditCents,
    })),
  );
  if (lineError) {
    // Lines and header are two writes; a header with no lines would read as an
    // entry that recorded nothing, so it is taken back out.
    await admin.from("quickbooks_journals").delete().eq("id", id);
    throw new Error(lineError.message);
  }
}

/**
 * Takes the baseline if there is none: where every account stood at the end of
 * the last month Ramp's sync carried. It is recorded, not uploaded -- it stands
 * for what QuickBooks is taken to hold already -- and every later entry is
 * measured from it.
 */
export async function ensureBaseline(admin: AdminClient, actorId: string): Promise<void> {
  const { data, error } = await admin.from("quickbooks_journals").select("id").eq("kind", "baseline").eq("status", "uploaded").limit(1);
  if (error) throw new Error(error.message);
  if ((data ?? []).length > 0) return;
  const { standing, accounts } = await loadStanding(admin, BASELINE_PERIOD);
  const journal = buildCatchUpJournal({ periodEnd: BASELINE_PERIOD, kind: "baseline", standing, recorded: new Map(), accounts });
  await storeJournal(admin, journal, "uploaded", actorId);
}

/** Builds the month's catch-up entry from the books as they stand now and stores it as the draft to download. */
export async function prepareJournal(admin: AdminClient, periodEnd: string, actorId: string): Promise<Journal> {
  await ensureBaseline(admin, actorId);
  const [{ standing, accounts }, recorded] = await Promise.all([loadStanding(admin, periodEnd), loadRecorded(admin)]);
  const journal = buildCatchUpJournal({ periodEnd, kind: "month", standing, recorded: recorded.byAccount, recordedUnmappedCents: recorded.unmappedCents, accounts });
  // New money with no account has no line to go on; storing the entry without
  // it would record a month as caught up when it is not.
  if (journal.unmappedCents === 0) await storeJournal(admin, journal, "prepared", actorId);
  return journal;
}
