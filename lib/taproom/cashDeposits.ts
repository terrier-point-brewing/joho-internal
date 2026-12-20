/**
 * The taproom cash deposit log: cash counted out of the drawer every two weeks
 * and taken to the bank.
 *
 * A LOG, not a ledger entry. Nothing is booked from a row here — the deposit
 * reaches the books as a line on the Chase feed, the way it always has. What
 * this adds is the half nobody could see: that the cash was counted, how it
 * compared with what Square says was taken, and whether it has landed.
 *
 * "Landed" is derived on every read by matching a row to a bank line of the
 * same amount, never stored, so it cannot disagree with the feed.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { addDaysStr, dayEndUtc, dayStartUtc } from "@/lib/utils/datetime";

/** Cash goes to the bank every two weeks. */
export const CASH_DEPOSIT_INTERVAL_DAYS = 14;
/** Days past the fortnight before a missing count turns urgent. */
export const CASH_DEPOSIT_GRACE_DAYS = 3;
/** Counted cash should not sit in the building longer than this. */
export const CASH_UNDEPOSITED_DAYS = 3;
/** How long after the deposit date a matching bank line is looked for. */
export const BANK_MATCH_WINDOW_DAYS = 7;

export interface CashDeposit {
  id: string;
  covers_from: string;
  covers_through: string;
  counted_cents: number;
  expected_cents: number | null;
  deposited_on: string | null;
  notes: string | null;
  recorded_by: string | null;
  created_at: string;
}

export interface BankDepositLine {
  id: string;
  transaction_date: string;
  amount_cents: number;
  description: string | null;
}

export type CashDepositStatus = "counted" | "deposited" | "in_bank";

export interface CashDepositView extends CashDeposit {
  status: CashDepositStatus;
  /** The bank line this deposit landed as, once one of the same amount exists. */
  bank: { date: string; description: string | null } | null;
}

/**
 * Pair each deposited row with a bank line: same amount to the cent, dated on
 * or up to a week after the deposit. Exact only — a near amount is a different
 * deposit, and a loose match would tick off cash that never arrived. Oldest
 * rows claim first, and a line is claimed once.
 */
export function matchBankLines(deposits: CashDeposit[], lines: BankDepositLine[]): CashDepositView[] {
  const used = new Set<string>();
  const matched = new Map<string, BankDepositLine>();
  const oldestFirst = [...deposits]
    .filter((d) => d.deposited_on)
    .sort((a, b) => a.deposited_on!.localeCompare(b.deposited_on!));
  for (const d of oldestFirst) {
    const latest = addDaysStr(d.deposited_on!, BANK_MATCH_WINDOW_DAYS);
    const line = lines
      .filter((l) => !used.has(l.id) && l.amount_cents === d.counted_cents && l.transaction_date >= d.deposited_on! && l.transaction_date <= latest)
      .sort((a, b) => a.transaction_date.localeCompare(b.transaction_date))[0];
    if (line) {
      used.add(line.id);
      matched.set(d.id, line);
    }
  }
  return deposits.map((d) => {
    const line = matched.get(d.id);
    return {
      ...d,
      status: line ? "in_bank" : d.deposited_on ? "deposited" : "counted",
      bank: line ? { date: line.transaction_date, description: line.description } : null,
    };
  });
}

/**
 * The days the next count should cover: from the day after the last one,
 * through yesterday. `from` after `through` means there is nothing to count
 * yet — the last count already runs through yesterday.
 */
export function nextWindow(deposits: Pick<CashDeposit, "covers_through">[], today: string): { from: string; through: string } {
  const last = deposits.map((d) => d.covers_through).sort().at(-1);
  const from = last ? addDaysStr(last, 1) : addDaysStr(today, -CASH_DEPOSIT_INTERVAL_DAYS);
  return { from, through: addDaysStr(today, -1) };
}

export type CashAttention =
  /** Two weeks of takings with no count on record. `since` is null when nothing was ever recorded. */
  | { kind: "count_due"; since: string | null; dueOn: string | null; urgent: boolean }
  /** Counted and still in the building. */
  | { kind: "not_deposited"; deposit: CashDepositView; urgent: boolean }
  /** Taken to the bank and never seen on the feed. */
  | { kind: "not_in_bank"; deposit: CashDepositView };

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** Everything about the cash that needs somebody, oldest concern first. */
export function cashAttention(deposits: CashDepositView[], today: string): CashAttention[] {
  const out: CashAttention[] = [];

  for (const d of [...deposits].sort((a, b) => a.covers_through.localeCompare(b.covers_through))) {
    if (d.status === "counted") {
      const waited = daysBetween(d.created_at.slice(0, 10), today);
      out.push({ kind: "not_deposited", deposit: d, urgent: waited >= CASH_UNDEPOSITED_DAYS });
    } else if (d.status === "deposited" && daysBetween(d.deposited_on!, today) > BANK_MATCH_WINDOW_DAYS) {
      out.push({ kind: "not_in_bank", deposit: d });
    }
  }

  const last = deposits.map((d) => d.covers_through).sort().at(-1) ?? null;
  if (!last) {
    out.push({ kind: "count_due", since: null, dueOn: null, urgent: false });
  } else {
    const dueOn = addDaysStr(last, CASH_DEPOSIT_INTERVAL_DAYS);
    if (today > dueOn) {
      out.push({ kind: "count_due", since: last, dueOn, urgent: daysBetween(dueOn, today) > CASH_DEPOSIT_GRACE_DAYS });
    }
  }
  return out;
}

const COLUMNS = "id, covers_from, covers_through, counted_cents, expected_cents, deposited_on, notes, recorded_by, created_at";

/** The log, newest first, each row carrying whether it has landed in the bank. */
export async function loadCashDeposits(admin: SupabaseClient, limit = 52): Promise<CashDepositView[]> {
  const { data, error } = await admin
    .from("cash_deposits")
    .select(COLUMNS)
    .order("covers_through", { ascending: false })
    .limit(limit);
  if (error) throw new Error(error.message);
  const deposits = (data ?? []) as CashDeposit[];

  const earliest = deposits.map((d) => d.deposited_on).filter((d): d is string => !!d).sort()[0];
  if (!earliest) return matchBankLines(deposits, []);

  // Money arriving in the operating account. The Chase feed is `plaid`.
  const { data: lines, error: linesError } = await admin
    .from("bank_ledger")
    .select("id, transaction_date, amount_cents, description")
    .eq("source", "plaid")
    .gt("amount_cents", 0)
    .gte("transaction_date", earliest)
    .in("amount_cents", Array.from(new Set(deposits.map((d) => d.counted_cents))));
  if (linesError) throw new Error(linesError.message);
  return matchBankLines(deposits, (lines ?? []) as BankDepositLine[]);
}

/** What Square says was taken in cash over a run of brewery days, inclusive. */
export async function squareCashSalesCents(admin: SupabaseClient, from: string, through: string, tz: string): Promise<number> {
  const { data, error } = await admin.rpc("square_cash_sales_cents", {
    p_from: dayStartUtc(from, tz),
    p_to: dayEndUtc(through, tz),
  });
  if (error) throw new Error(error.message);
  return Number(data ?? 0);
}
