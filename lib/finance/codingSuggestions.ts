/**
 * Which account an uncoded Ramp row most likely belongs to, from how the same
 * vendor has been coded before.
 *
 * Pure: history in, a guess out. Nothing here writes anything, and a guess is
 * only ever a prefill until a person (or a caller that has decided to trust the
 * strong tier) acts on it.
 *
 * ── The rules, and how they did ──────────────────────────────────────────────
 * Replayed on 2026-12-20 over the 524 Ramp rows coded between May and December
 * 2026, in date order, each row guessed only from the rows before it and scored
 * against the account it ended up with:
 *
 *   strong — the vendor has been coded three or more times, always to one
 *            account; or the same vendor AND the same memo have been coded
 *            twice or more, always to one account.
 *            Cards: offered on 68 of 276, right on all 68.
 *            Bill lines: offered on 62 of 237, right on 56 (90%).
 *   likely — the same vendor and memo seen once; or the vendor seen once or
 *            twice, always to one account.
 *            Cards: offered on 63, right on 49 (78%). Bill lines: 42 of 43.
 *
 * So about half of all rows get a guess, and a strong guess on a card is the
 * only kind a caller should act on without a person looking (spendReview's
 * `isTrusted`). A strong guess on a bill line is still a prefill.
 *
 * A vendor that has gone to more than one account (Amazon, Harris Teeter,
 * Walmart, Lowe's) gets a guess only when the memo matches, because the memo is
 * the one thing that tells its purchases apart. A first-time vendor gets
 * nothing; no rule reaches those.
 */

export type SuggestionTier = "strong" | "likely";

export interface CodedHistoryRow {
  merchant_name:        string | null;
  memo:                 string | null;
  chart_of_accounts_id: string;
}

export interface CodingSuggestion {
  chart_of_accounts_id: string;
  tier:                 SuggestionTier;
  /** One plain sentence on what the guess rests on, for the reviewer. */
  reason:               string;
}

/** Vendor names and memos compared loosely: case, spacing and punctuation are noise. */
export function normalizeForMatch(value: string | null | undefined): string {
  return (value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/** How many times each account was used, most-used first. */
function tally(accountIds: string[]): { id: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const id of accountIds) counts.set(id, (counts.get(id) ?? 0) + 1);
  return [...counts.entries()].map(([id, count]) => ({ id, count })).sort((a, b) => b.count - a.count);
}

const times = (n: number) => (n === 1 ? "once" : n === 2 ? "twice" : `${n} times`);

/**
 * Index the coded history once, then ask it about any number of rows.
 * `history` is every row that already has an account; the row being asked
 * about must not be in it.
 */
export function buildSuggester(history: CodedHistoryRow[]): (row: { merchant_name: string | null; memo: string | null }) => CodingSuggestion | null {
  const byVendor     = new Map<string, string[]>();
  const byVendorMemo = new Map<string, string[]>();
  for (const h of history) {
    const vendor = normalizeForMatch(h.merchant_name);
    if (!vendor) continue;
    byVendor.set(vendor, [...(byVendor.get(vendor) ?? []), h.chart_of_accounts_id]);
    const memo = normalizeForMatch(h.memo);
    if (memo) {
      const key = `${vendor}\u0000${memo}`;
      byVendorMemo.set(key, [...(byVendorMemo.get(key) ?? []), h.chart_of_accounts_id]);
    }
  }

  return (row) => {
    const vendor = normalizeForMatch(row.merchant_name);
    if (!vendor) return null;
    const name = row.merchant_name?.trim() || "This vendor";

    const memo      = normalizeForMatch(row.memo);
    const sameMemo  = memo ? tally(byVendorMemo.get(`${vendor}\u0000${memo}`) ?? []) : [];
    const allVendor = tally(byVendor.get(vendor) ?? []);
    const vendorTotal = allVendor.reduce((n, a) => n + a.count, 0);

    // Same vendor, same memo, one account every time.
    if (sameMemo.length === 1) {
      const { id, count } = sameMemo[0];
      return {
        chart_of_accounts_id: id,
        tier:   count >= 2 ? "strong" : "likely",
        reason: `${name} with this same memo was coded here ${times(count)} before.`,
      };
    }

    // The vendor alone, but only when it has never gone anywhere else.
    if (allVendor.length === 1) {
      return {
        chart_of_accounts_id: allVendor[0].id,
        tier:   vendorTotal >= 3 ? "strong" : "likely",
        reason: vendorTotal >= 3
          ? `${name} has been coded here all ${vendorTotal} times.`
          : `${name} was coded here ${times(vendorTotal)} before.`,
      };
    }

    return null;
  };
}
