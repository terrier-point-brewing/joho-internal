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
// ── The starting point ───────────────────────────────────────────────────────
// "Everything already recorded" needs a first value, and the app cannot read
// QuickBooks. Through 2026 QuickBooks received only what Ramp's sync sent (card
// charges and bills), so it does not match the app, and assuming it did would
// have left every 2026 sale, pay run and depreciation charge out for good.
//
// So the first value is QuickBooks' own trial balance at 31 December 2026,
// exported there and uploaded here. The starting entry is the app's position
// minus that, and it is imported like any month's. An account QuickBooks has
// and the app's chart does not is emptied by that entry, under QuickBooks' own
// name for it. After the import QuickBooks equals the app, whatever Ramp sent
// and whenever its connection is switched off.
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
import { coaAccountRefsOf } from "@/lib/finance/financials/statementCommon";
import { fetchInventoryValueSeries } from "@/lib/finance/inventoryRelief";
import { currentBreweryMonth, dayStartUtc, saleCutoffUtc } from "@/lib/utils/datetime";
import { monthsThroughPeriodEnd } from "@/lib/finance/balances/providers/retainedEarnings";
import { fetchBalances } from "@/lib/finance/balances/snapshot";
import { debitCredit } from "@/lib/finance/export/postings";
import { monthEnd } from "@/lib/finance/manualEntries";

type AdminClient = SupabaseClient;

/** How far back a month closed here but not in QuickBooks is still chased. */
export const QUICKBOOKS_CLOSE_LOOKBACK_DAYS = 62;

/** The first ordinary month that goes to QuickBooks as an uploaded journal. */
export const QUICKBOOKS_UPLOAD_FIRST_PERIOD = "2027-01-31";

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

/**
 * Does this month have something to upload? The starting month and every month
 * after it. Earlier months are inside the starting entry: it is taken from
 * QuickBooks' own balances at the end of the starting month, so everything
 * before then is already counted, once.
 */
export function closesByUpload(periodEnd: string): boolean {
  return periodEnd >= BASELINE_PERIOD;
}

/** The month whose upload is the starting entry and not a month's catch-up. */
export function isStartingPeriod(periodEnd: string): boolean {
  return periodEnd === BASELINE_PERIOD;
}

export function previousPeriodEnd(periodEnd: string): string {
  const [y, m] = periodEnd.split("-").map(Number);
  const prev = m === 1 ? `${y - 1}-12-01` : `${y}-${String(m - 1).padStart(2, "0")}-01`;
  return monthEnd(prev);
}

/** The starting month: QuickBooks is brought level with the app as of its last day. */
export const BASELINE_PERIOD = previousPeriodEnd(QUICKBOOKS_UPLOAD_FIRST_PERIOD);

export function journalKindFor(periodEnd: string): JournalKind {
  return isStartingPeriod(periodEnd) ? "baseline" : "month";
}

export type JournalKind = "baseline" | "month";
export type JournalStatus = "prepared" | "uploaded" | "voided";

export interface JournalLine {
  /** null on the balancing line and on a QuickBooks-only line: neither is an account in the app's chart. */
  coaId: string | null;
  /** Full QuickBooks account path, "Parent:Child", as the chart was uploaded. */
  account: string;
  accountNumber: string | null;
  kind: "pl" | "balance_sheet" | "balancing" | "quickbooks_only";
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
  /** Starting entry only: lines that empty accounts QuickBooks has and the chart does not. */
  quickbooksOnly?: JournalLine[];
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

  lines.push(...(input.quickbooksOnly ?? []));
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

// ── QuickBooks' trial balance ────────────────────────────────────────────────

/** One account as QuickBooks reported it. Exactly one of the two sides is non-zero, or neither. */
export interface TrialBalanceRow {
  name: string;
  accountNumber: string | null;
  debitCents: number;
  creditCents: number;
}

/** A reported account after matching to the chart. */
export interface TrialBalanceLine extends TrialBalanceRow {
  /** The chart account it is, or null when the chart has none. */
  coaId: string | null;
  /** Its balance in the app's convention; 0 when unmatched or ignored. */
  signedCents: number;
  /** Matched, and deliberately left alone: retained earnings and suspense, which the entry never posts to. */
  ignored: boolean;
}

function splitCsvRow(row: string): string[] {
  const cells: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < row.length; i++) {
    const ch = row[i];
    if (quoted) {
      if (ch === '"' && row[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { cells.push(cell.trim()); cell = ""; }
    else cell += ch;
  }
  cells.push(cell.trim());
  return cells;
}

/** "$1,234.56", "(1,234.56)", "-12" -> cents; "" -> 0; anything else -> null. */
function moneyCents(cell: string): number | null {
  const t = cell.replace(/[$,\s]/g, "");
  if (t === "") return 0;
  const negative = /^\(.*\)$/.test(t) || t.startsWith("-");
  const digits = t.replace(/[()\-]/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(digits)) return null;
  const cents = Math.round(Number(digits) * 100);
  return negative ? -cents : cents;
}

/**
 * An account label as QuickBooks prints it, into its name and its own number.
 * With account numbers on, QuickBooks puts the number in front of the whole
 * path ("1020 Cash & Bank Accounts:Chase") or in front of every part of it
 * ("1000 Cash & Bank Accounts:1020 Chase"). Either way the account's own
 * number is the one on its last part when that has one, else the leading one.
 * Reading the leading number alone would book every sub-account to its parent.
 */
export function splitNumberedName(label: string): { name: string; accountNumber: string | null } {
  const parts = label.split(":").map((p) => p.trim());
  const numbered = parts.map((p) => /^(\d{3,6})\s+(.+)$/.exec(p));
  const own = numbered[numbered.length - 1] ?? numbered[0];
  return { name: parts.map((p, i) => numbered[i]?.[2].trim() ?? p).join(":"), accountNumber: own?.[1] ?? null };
}

/**
 * Reads QuickBooks' Trial Balance report as exported to CSV: a few title rows,
 * then one row per account as name, debit, credit, then a total. Rows that are
 * not an account with an amount (titles, the column header, the total, the
 * footer) are skipped rather than guessed at.
 *
 * Throws, in words a bookkeeper can act on, when the file is not that report:
 * no account rows, or debits that do not equal credits.
 */
export function parseTrialBalance(csv: string): TrialBalanceRow[] {
  const rows: TrialBalanceRow[] = [];
  for (const raw of csv.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const cells = splitCsvRow(raw);
    if (cells.length < 3) continue;
    const label = cells[0];
    if (label === "" || /^total\b/i.test(label)) continue;
    const debit = moneyCents(cells[1]);
    const credit = moneyCents(cells[2]);
    if (debit === null || credit === null) continue;
    if (debit === 0 && credit === 0 && cells[1] === "" && cells[2] === "") continue;
    // A negative figure in a column is a balance on the other side.
    const net = debit - credit;
    rows.push({
      ...splitNumberedName(label),
      debitCents: net > 0 ? net : 0,
      creditCents: net < 0 ? -net : 0,
    });
  }
  if (rows.length === 0) {
    throw new Error("No accounts were found in that file. Export the Trial Balance report from QuickBooks as CSV and upload that.");
  }
  const debits = rows.reduce((sum, r) => sum + r.debitCents, 0);
  const credits = rows.reduce((sum, r) => sum + r.creditCents, 0);
  if (debits !== credits) {
    throw new Error(
      `That file's debits (${(debits / 100).toFixed(2)}) and credits (${(credits / 100).toFixed(2)}) are not equal, so it is not a complete trial balance. Export it again without filters.`,
    );
  }
  return rows;
}

/**
 * Matches each reported account to the chart: by account number, then by full
 * name, then by the last part of the name when only one chart account has it.
 * `leaveAlone` are chart accounts the entry never posts to.
 */
export function matchTrialBalance(rows: TrialBalanceRow[], accounts: AccountRef[], leaveAlone: Set<string>): TrialBalanceLine[] {
  const norm = (v: string) => v.trim().toLowerCase().replace(/\s+/g, " ");
  const leaf = (v: string) => norm(v.split(":").pop() ?? v);
  // Two chart accounts can share a number (4999 does). A number only settles
  // the match when it is one account's alone; otherwise the name decides.
  const byNumber = new Map<string, AccountRef[]>();
  for (const a of accounts) if (a.accountNumber) byNumber.set(a.accountNumber, [...(byNumber.get(a.accountNumber) ?? []), a]);
  const byName = new Map(accounts.map((a) => [norm(a.accountName), a]));
  const byLeaf = new Map<string, AccountRef[]>();
  for (const a of accounts) byLeaf.set(leaf(a.accountName), [...(byLeaf.get(leaf(a.accountName)) ?? []), a]);

  return rows.map((row) => {
    const leafHits = byLeaf.get(leaf(row.name)) ?? [];
    const numberHits = row.accountNumber ? byNumber.get(row.accountNumber) ?? [] : [];
    const sameNumber = numberHits.length === 1 ? numberHits[0] : numberHits.find((a) => norm(a.accountName) === norm(row.name)) ?? numberHits.find((a) => leaf(a.accountName) === leaf(row.name));
    const account = sameNumber ?? byName.get(norm(row.name)) ?? (leafHits.length === 1 ? leafHits[0] : undefined);
    if (!account) return { ...row, coaId: null, signedCents: 0, ignored: false };
    if (leaveAlone.has(account.id)) return { ...row, coaId: account.id, signedCents: 0, ignored: true };
    const net = row.debitCents - row.creditCents;
    // A debit balance is positive on a balance-sheet account and negative (a cost) on a P&L one.
    const signedCents = isIncomeStatementSection(account.statementSection) ? -net : net;
    return { ...row, coaId: account.id, signedCents: signedCents === 0 ? 0 : signedCents, ignored: false };
  });
}

/** What QuickBooks holds, by chart account, from a matched trial balance. */
export function trialBalanceRecorded(lines: TrialBalanceLine[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const l of lines) {
    if (!l.coaId || l.ignored || l.signedCents === 0) continue;
    out.set(l.coaId, (out.get(l.coaId) ?? 0) + l.signedCents);
  }
  return out;
}

/** The lines that empty accounts QuickBooks has and the chart does not: each balance, reversed. */
export function quickbooksOnlyLines(lines: TrialBalanceLine[]): JournalLine[] {
  return lines
    .filter((l) => !l.coaId && (l.debitCents !== 0 || l.creditCents !== 0))
    .map((l) => ({
      coaId: null,
      account: l.name,
      accountNumber: l.accountNumber,
      kind: "quickbooks_only" as const,
      signedCents: l.creditCents - l.debitCents,
      debitCents: l.creditCents,
      creditCents: l.debitCents,
    }));
}

function csvCell(value: string): string {
  return /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

function money(cents: number): string {
  return cents === 0 ? "" : (cents / 100).toFixed(2);
}

/**
 * QuickBooks will not take a journal line on Accounts Receivable without a
 * customer, or on Accounts Payable without a supplier: the import stops on the
 * line. The entry carries one balance for each, not who owes it, so both get a
 * stand-in that has to exist in QuickBooks before the import. Two names,
 * because QuickBooks will not let a customer and a supplier share one.
 */
export const CLOSE_CUSTOMER_NAME = "TPB Close Customer";
export const CLOSE_VENDOR_NAME = "TPB Close Vendor";

/** The stand-in a line needs in QuickBooks' Name column; "" for every other account. */
export function partyNameFor(line: Pick<JournalLine, "coaId" | "account">, sectionById: Map<string, string>): string {
  const section = line.coaId ? sectionById.get(line.coaId) : undefined;
  // A QuickBooks-only line has no chart account to ask, so its name is all there is to go on.
  if (section === "ar" || (!section && /accounts receivable/i.test(line.account))) return CLOSE_CUSTOMER_NAME;
  if (section === "ap" || (!section && /accounts payable/i.test(line.account))) return CLOSE_VENDOR_NAME;
  return "";
}

/**
 * An account as QuickBooks' journal import will take it: the account's own
 * number, a space, then its full path -- "1020 Cash & Bank Accounts:Chase
 * Operating Account". QuickBooks has account numbers switched on, and with
 * them on it refuses the bare name, the last part alone, and a path with a
 * number on each part. Found by importing each spelling on 2026-12-24; this was
 * the only one it accepted, for a top-level account and a nested one alike.
 */
export function quickbooksAccountName(line: Pick<JournalLine, "account" | "accountNumber">): string {
  return line.accountNumber ? `${line.accountNumber} ${line.account}` : line.account;
}

/** QuickBooks Online's journal-entry import layout: one row per line, one journal number throughout. */
export function journalCsv(journal: Journal, accounts: Pick<AccountRef, "id" | "statementSection">[] = []): string {
  const [y, m, d] = journal.periodEnd.split("-");
  const date = `${m}/${d}/${y}`;
  const memo = `Month-end close ${journal.periodEnd.slice(0, 7)} from TPB Internal`;
  const sectionById = new Map(accounts.map((a) => [a.id, a.statementSection]));
  const rows = journal.lines.map((l) =>
    [journal.journalNo, date, quickbooksAccountName(l), money(l.debitCents), money(l.creditCents), memo, partyNameFor(l, sectionById)].map(csvCell).join(","),
  );
  return ["Journal No,Journal Date,Account Name,Debits,Credits,Description,Name", ...rows].join("\n") + "\n";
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
    {
      startDateStr: from,
      start: `${from}T00:00:00Z`,
      endDateStr: to,
      end: `${addDays(to, 1)}T00:00:00Z`,
      saleStart: dayStartUtc(from),
      saleEnd: saleCutoffUtc(to),
    },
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

export interface StoredTrialBalance {
  periodEnd: string;
  fileName: string | null;
  uploadedAt: string;
  lines: TrialBalanceLine[];
}

/** QuickBooks' trial balance at the starting month, if one has been uploaded. */
export async function readTrialBalance(admin: AdminClient): Promise<StoredTrialBalance | null> {
  const { data, error } = await admin
    .from("quickbooks_trial_balances")
    .select("period_end, file_name, uploaded_at, lines")
    .eq("period_end", BASELINE_PERIOD)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return null;
  const row = data as { period_end: string; file_name: string | null; uploaded_at: string; lines: TrialBalanceLine[] };
  return { periodEnd: row.period_end, fileName: row.file_name, uploadedAt: row.uploaded_at, lines: row.lines ?? [] };
}

/** The chart as the journal sees it, without building a statement. */
export async function loadAccounts(admin: AdminClient): Promise<AccountRef[]> {
  return coaAccountRefsOf(await fetchCoa(admin));
}

/**
 * Stores QuickBooks' trial balance as the starting point, matched to the chart
 * as it is now. Replaces an earlier upload, and throws away a starting entry
 * drafted from it: that draft was measured against figures that have just gone.
 */
export async function saveTrialBalance(admin: AdminClient, csv: string, fileName: string | null, actorId: string): Promise<StoredTrialBalance> {
  const [accounts, retained] = await Promise.all([loadAccounts(admin), retainedEarningsAccounts(admin)]);
  const suspense = accounts.find((a) => a.accountNumber === SUSPENSE_ACCOUNT_NUMBER);
  if (suspense) retained.add(suspense.id);
  return storeStartingPoint(admin, matchTrialBalance(parseTrialBalance(csv), accounts, retained), fileName, actorId);
}

/**
 * Records that QuickBooks holds nothing at the starting month: it was reset, or
 * a new company was opened. Stored as a trial balance with no accounts, so the
 * starting entry is the app's whole position and everything after reads it the
 * same way as an uploaded file.
 */
export async function saveEmptyStartingPoint(admin: AdminClient, actorId: string): Promise<StoredTrialBalance> {
  return storeStartingPoint(admin, [], null, actorId);
}

async function storeStartingPoint(admin: AdminClient, lines: TrialBalanceLine[], fileName: string | null, actorId: string): Promise<StoredTrialBalance> {
  const { error } = await admin
    .from("quickbooks_trial_balances")
    .upsert({ period_end: BASELINE_PERIOD, file_name: fileName, lines, uploaded_by: actorId, uploaded_at: new Date().toISOString() }, { onConflict: "period_end" });
  if (error) throw new Error(error.message);

  const { error: clearError } = await admin.from("quickbooks_journals").delete().eq("period_end", BASELINE_PERIOD).eq("kind", "baseline").eq("status", "prepared");
  if (clearError) throw new Error(clearError.message);
  return (await readTrialBalance(admin))!;
}

/**
 * Signed amounts by account for everything QuickBooks holds: its own trial
 * balance at the starting month, plus every entry uploaded since (the starting
 * entry included).
 */
export async function loadRecorded(admin: AdminClient): Promise<{ byAccount: Map<string, number>; unmappedCents: number }> {
  const [{ data: journals, error }, trialBalance] = await Promise.all([
    admin.from("quickbooks_journals").select("id, unmapped_cents").eq("status", "uploaded"),
    readTrialBalance(admin),
  ]);
  if (error) throw new Error(error.message);
  const rows = (journals ?? []) as { id: string; unmapped_cents: number }[];
  const ids = rows.map((j) => j.id);
  const unmappedCents = rows.reduce((sum, j) => sum + j.unmapped_cents, 0);
  const held = trialBalance ? trialBalanceRecorded(trialBalance.lines) : new Map<string, number>();
  if (ids.length === 0) return { byAccount: held, unmappedCents };
  // A handful of entries a year, so one `.in()` stays far below the URL limit
  // that makes long id lists need chunking.
  const { data: lines, error: lineError } = await admin
    .from("quickbooks_journal_lines")
    .select("chart_of_accounts_id, signed_cents")
    .in("journal_id", ids)
    .limit(20000);
  if (lineError) throw new Error(lineError.message);
  const byAccount = sumRecorded(((lines ?? []) as { chart_of_accounts_id: string | null; signed_cents: number }[]).map((l) => ({ coaId: l.chart_of_accounts_id, signedCents: l.signed_cents })));
  for (const [coaId, cents] of held) byAccount.set(coaId, (byAccount.get(coaId) ?? 0) + cents);
  return { byAccount, unmappedCents };
}

/** Month-ends whose entry is recorded as uploaded: the starting month's and each month's since. */
export async function loadUploadedPeriods(admin: AdminClient): Promise<Set<string>> {
  const { data, error } = await admin.from("quickbooks_journals").select("period_end").eq("status", "uploaded");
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
    .sort((a, b) => Number(a.kind === "balancing") - Number(b.kind === "balancing") || Number(a.kind === "quickbooks_only") - Number(b.kind === "quickbooks_only") || (a.accountNumber ?? "~").localeCompare(b.accountNumber ?? "~") || a.account.localeCompare(b.account));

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
 * Builds the starting entry: the app's position at the end of the starting
 * month, minus what QuickBooks' own trial balance says it holds, plus a line
 * emptying each account QuickBooks has and the chart does not. Stored as the
 * draft to download. Throws when no trial balance has been uploaded.
 */
export async function prepareStartingEntry(admin: AdminClient, actorId: string): Promise<Journal> {
  const trialBalance = await readTrialBalance(admin);
  if (!trialBalance) throw new Error("Upload QuickBooks' trial balance first.");
  const { standing, accounts } = await loadStanding(admin, BASELINE_PERIOD);
  const journal = buildCatchUpJournal({
    periodEnd: BASELINE_PERIOD,
    kind: "baseline",
    standing,
    recorded: trialBalanceRecorded(trialBalance.lines),
    accounts,
    quickbooksOnly: quickbooksOnlyLines(trialBalance.lines),
  });
  await storeJournal(admin, journal, "prepared", actorId);
  return journal;
}

/** Builds the month's catch-up entry from the books as they stand now and stores it as the draft to download. */
export async function prepareJournal(admin: AdminClient, periodEnd: string, actorId: string): Promise<Journal> {
  const [{ standing, accounts }, recorded] = await Promise.all([loadStanding(admin, periodEnd), loadRecorded(admin)]);
  const journal = buildCatchUpJournal({ periodEnd, kind: "month", standing, recorded: recorded.byAccount, recordedUnmappedCents: recorded.unmappedCents, accounts });
  // New money with no account has no line to go on; storing the entry without
  // it would record a month as caught up when it is not.
  if (journal.unmappedCents === 0) await storeJournal(admin, journal, "prepared", actorId);
  return journal;
}
