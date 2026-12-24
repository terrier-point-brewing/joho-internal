// Balance-sheet monthly snapshot service. For a given period_end, resolves
// every active balance_sheet_account_sources row through the registered
// provider (lib/finance/balances/registry.ts), sums each account's
// non-null provider results, and upserts gl_account_balances.
//
// An account can have SEVERAL providers (composite PK on
// balance_sheet_account_sources) -- e.g. GL 2220 is taxAccrual PLUS
// transactionPostings -- so this sums every active provider's non-null
// result per account and records each contribution by provider key.
//
// All-null (every provider for an account returns null) writes NO ROW AT
// ALL: the account must read as unsourced, not as a spurious $0.
//
// Unlike lib/finance/autoMap.ts's fill-nulls-only convention, a derived
// balance stays recomputable while the month is open -- an existing
// non-frozen row is updated in place. A frozen row (is_frozen = true) is
// NEVER rewritten.
//
// A month somebody has CLOSED is refused whole, before any of that: see
// periodClose.ts. is_frozen is per row, so on its own it would let an account
// configured after the close acquire a brand-new row inside a month already
// called final.
//
// The decision logic lives entirely in the pure resolveSnapshotWrites; the
// IO wrapper (snapshotPeriod) only fetches, calls providers, and writes.
import type { SupabaseClient } from "@supabase/supabase-js";
import type { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { monthEnd } from "@/lib/finance/manualEntries";
import { todayLocalDate } from "@/lib/utils/datetime";
import { getProvider, createSharedComputeCache } from "./registry";
import { mapWithLimit } from "@/lib/utils/mapWithLimit";
import type { BalanceContext } from "./registry";
import { getMethod, runMethod } from "./methods/registry";
import { STATED_BALANCE_KEY } from "./statedBalanceKey";
import { readStatedBalanceCents } from "./providers/manualBalance";
import { mostRecentlyEndedMonthEnd } from "./periods";
import { readPeriodClose } from "./periodCloseState";

type AdminClient = ReturnType<typeof createSupabaseAdminClient>;

export interface SnapshotResult {
  written: number;
  skipped: number;
  errors: string[];
  /**
   * Accounts deliberately left out because this is an older month and one of
   * their steps can only answer about today. Not errors -- see
   * `dependsOnCurrentState` in registry.ts -- but reported so a blank row on a
   * backfilled month reads as "we declined to guess" rather than "nothing was
   * configured".
   */
  excluded: string[];
  /**
   * The period's Balancing Difference AFTER this run: every stored row's
   * balance, with this run's computed values replacing the rows they (would)
   * overwrite. Computed identically whether or not the run persisted
   * (`dryRun`), so a preview and the close it precedes cannot disagree. Null
   * when the period is closed (nothing was computed) or holds no rows at all.
   */
  balancingDifferenceCents: number | null;
}

interface SourceRow {
  chart_of_accounts_id: string;
  provider_key: string;
  config: Record<string, unknown> | null;
}

interface ExistingRow {
  chart_of_accounts_id: string;
  is_frozen: boolean;
  balance_cents: number | null;
}

/**
 * Pure. `sources` names every active (coaId, providerKey) pair for the
 * period; `results` carries each pair's already-computed provider result,
 * keyed `${coaId}:${providerKey}` (a missing key -- e.g. an unregistered
 * provider the IO layer skipped calling -- is treated exactly like a null
 * result: no contribution, never a thrown error). `existing` carries the
 * current gl_account_balances row (if any) per coaId for this period.
 */
export function resolveSnapshotWrites(
  sources: { coaId: string; providerKey: string }[],
  results: Map<string, number | null>,
  existing: Map<string, { isFrozen: boolean }>,
): { coaId: string; balanceCents: number; contributions: Record<string, number> }[] {
  const byCoa = new Map<string, { coaId: string; providerKey: string }[]>();
  for (const source of sources) {
    const bucket = byCoa.get(source.coaId);
    if (bucket) bucket.push(source);
    else byCoa.set(source.coaId, [source]);
  }

  const writes: { coaId: string; balanceCents: number; contributions: Record<string, number> }[] = [];

  for (const [coaId, coaSources] of byCoa) {
    if (existing.get(coaId)?.isFrozen) continue;

    const contributions: Record<string, number> = {};
    let total = 0;
    let hasContribution = false;

    for (const source of coaSources) {
      const value = results.get(`${source.coaId}:${source.providerKey}`);
      if (value === null || value === undefined) continue;
      contributions[source.providerKey] = value;
      total += value;
      hasContribution = true;
    }

    if (!hasContribution) continue;
    writes.push({ coaId, balanceCents: total, contributions });
  }

  return writes;
}

/** One declared source, as stored in balance_sheet_account_sources. */
export interface DeclaredSource {
  coaId: string;
  /** A METHOD key, or -- for rows written before the method migration -- a bare provider key. */
  providerKey: string;
  config: Record<string, unknown>;
}

/**
 * Everything resolveSnapshotWrites needs, with every method already expanded
 * into its individual steps.
 */
export interface ExpandedSources {
  /** One entry per STEP, keyed the way contributions are keyed. */
  sources: { coaId: string; providerKey: string }[];
  results: Map<string, number | null>;
  /** Accounts that must not be written at all this run. */
  failedAccounts: Set<string>;
  errors: string[];
  /** Accounts left out because a step of theirs cannot answer about a past month. */
  excluded: string[];
}

/**
 * Pure. Does this method reach for something only today can answer?
 *
 * Asked of the whole method rather than the failing step, because excluding
 * just the step would write the surviving half as if it were the whole balance
 * -- the exact GL 2220 failure this file's per-account rule exists to stop. The
 * inventory accounts are the live case: `inventoryOnHand` plus
 * `transactionPostings`, and dropping only the first would report a historical
 * stock value of whatever happened to be posted directly, which is usually
 * nothing. (GL 1100 was the original case, until invoices gained a paid date.)
 */
function stepsDependOnCurrentState(stepKeys: string[]): boolean {
  return stepKeys.some((key) => getProvider(key)?.dependsOnCurrentState === true);
}

/** How many accounts one calculation works out at the same time. */
const ACCOUNTS_AT_ONCE = 4;

/**
 * Resolves each declared source and flattens it to per-step values.
 *
 * ── Why methods expand into steps rather than replacing them ─────────────────
 * A method (methods/registry.ts) is the unit a USER selects; a step is the unit
 * a CONTRIBUTION is stored under. Expanding here means resolveSnapshotWrites --
 * which is pure, well covered, and load-bearing -- needs no change at all, and
 * gl_account_balances.contributions keeps exactly the keys it already has. See
 * __fixtures__/goldenBalanceSheet.ts on why those keys are a contract.
 *
 * ── Legacy fallback, and why it makes deploy order irrelevant ────────────────
 * A source row naming something that is not a registered method falls through
 * to the provider registry. That is what lets the code ship before or after the
 * data migration with identical results: pre-migration, GL 2220 still carries
 * two rows ("taxAccrual", "transactionPostings") which resolve as one legacy
 * provider and one single-step method; post-migration it carries one row
 * ("salesTaxPayable") whose two steps produce the very same pair of
 * contributions. Neither ordering has a window where the statement goes blank.
 *
 * ── Failure is per-account ───────────────────────────────────────────────────
 * A step that throws, or a key matching neither a method nor a provider, marks
 * the whole ACCOUNT failed. resolveSnapshotWrites cannot distinguish "returned
 * null" from "blew up", so letting a failure through would write the surviving
 * half as if it were the whole balance -- GL 2220 stored as -297,509 rather
 * than 97,974, with nothing on screen to say it is half an answer. A
 * stale-but-correct row beats a fresh-but-partial one.
 *
 * ── Accounts resolve concurrently ────────────────────────────────────────────
 * They used to resolve one after another, and the balance sheet took six
 * seconds to draw because of it: thirteen accounts, no two of which read each
 * other's output, queued behind one another for 6.2s of the ~6.9s the whole
 * statement cost. Each account's answer depends only on its own declared
 * source, so they run side by side and are folded together below -- a few at a
 * time, because all of them at once is over a hundred queries on a small
 * database, and everybody else's saves waited behind them.
 */
export async function expandSources(
  supabase: AdminClient,
  periodEnd: string,
  declared: DeclaredSource[],
  /** True when `periodEnd` is older than the month currently being closed. */
  historical = false,
  /**
   * Accounts that already hold a figure for a month that has ENDED. A method
   * that can only answer for today (the inventory shelf) is not asked again
   * for these: see resolveDeclaredSource. Only the snapshot passes it.
   */
  captured: ReadonlySet<string> = new Set(),
): Promise<ExpandedSources> {
  // One cache for the whole pass. Running the accounts concurrently is what
  // makes it necessary as well as possible: taxAccrual's collections scan is
  // the same 9.7k rows for GL 2220 and GL 2250, and without this both would now
  // run that scan simultaneously rather than merely twice.
  const shared = createSharedComputeCache();

  const outcomes = await mapWithLimit(declared, ACCOUNTS_AT_ONCE, (source) =>
    resolveDeclaredSource(
      { supabase, periodEnd, coaId: source.coaId, config: source.config, shared },
      source,
      historical,
      captured.has(source.coaId),
    ),
  );

  // Folded in DECLARATION order, never completion order. `sources` fixes the
  // key order of gl_account_balances.contributions, and `errors`/`excluded` are
  // compared verbatim by expandSources.test.ts -- all three would otherwise
  // reshuffle with whichever provider happened to answer first.
  const sources: { coaId: string; providerKey: string }[] = [];
  const results = new Map<string, number | null>();
  const failedAccounts = new Set<string>();
  const errors: string[] = [];
  const excluded: string[] = [];

  declared.forEach((source, i) => {
    const outcome = outcomes[i];
    switch (outcome.kind) {
      case "excluded":
        excluded.push(source.coaId);
        failedAccounts.add(source.coaId);
        break;
      case "kept":
        // Not written, so the stored row stands; and not reported, because
        // nothing is missing -- the account has its month-end figure.
        failedAccounts.add(source.coaId);
        break;
      case "failed":
        errors.push(...outcome.errors);
        failedAccounts.add(source.coaId);
        break;
      case "empty":
        break;
      case "steps":
        for (const step of outcome.steps) {
          sources.push({ coaId: source.coaId, providerKey: step.providerKey });
          results.set(`${source.coaId}:${step.providerKey}`, step.cents);
        }
        break;
    }
  });

  return { sources, results, failedAccounts, errors, excluded: Array.from(new Set(excluded)) };
}

/** One declared source's verdict, in the shape expandSources folds. */
type SourceOutcome =
  | { kind: "steps"; steps: { providerKey: string; cents: number | null }[] }
  | { kind: "empty" }
  | { kind: "excluded" }
  | { kind: "kept" }
  | { kind: "failed"; errors: string[] };

/**
 * Resolves ONE declared source. Never rejects: `Promise.all` fails fast, so a
 * rejection here would throw away the twelve healthy accounts that finished
 * alongside the broken one -- which is the opposite of the per-account
 * isolation the caller's doc promises.
 */
async function resolveDeclaredSource(
  ctx: BalanceContext,
  source: DeclaredSource,
  historical: boolean,
  /**
   * The month has ended and this account already holds a figure for it.
   *
   * A current-state method asked again would answer with TODAY's shelf and
   * overwrite the figure captured just after the month end. Closing November
   * again on 23 December did exactly that: November's inventory became the
   * 23 December shelf, three weeks of December stock movement landed in
   * November's profit, and -- because retained earnings reads the stored
   * inventory rows, which that same run was about to replace -- the month
   * closed $143.70 out of balance. The first capture after a month end is the
   * closest this method ever gets to that month end, so it is kept. A count
   * corrected afterwards is entered as a stated balance, which still wins.
   */
  captured: boolean,
): Promise<SourceOutcome> {
  try {
    const method = getMethod(source.providerKey);
    if (method) {
      // Checked before the method runs, not after: the point is not to ask.
      if ((historical || captured) && stepsDependOnCurrentState(method.steps.map((s) => s.providerKey))) {
        // The exclusion refuses to GUESS about an older month; it must not
        // also refuse an operator's stated month-end figure. The close
        // checklist collects exactly these balances (a 1040 task for May asks
        // for May 31's Square balance), and dropping the answer here is how a
        // completed task and an unmoved snapshot came to coexist. Only the
        // exact period end counts -- readStatedBalanceCents's own rule.
        const stated = await readStatedBalanceCents(ctx.supabase, ctx.coaId, ctx.periodEnd);
        if (stated !== null) {
          return { kind: "steps", steps: [{ providerKey: STATED_BALANCE_KEY, cents: stated }] };
        }
        return { kind: historical ? "excluded" : "kept" };
      }
      const outcome = await runMethod(method, ctx);
      if (outcome.status === "failed") {
        return { kind: "failed", errors: outcome.errors.map((e) => `${e} (account ${source.coaId})`) };
      }
      if (outcome.status === "empty") return { kind: "empty" };
      return {
        kind: "steps",
        steps: Object.entries(outcome.breakdown).map(([providerKey, cents]) => ({ providerKey, cents })),
      };
    }

    // Legacy: a bare provider key from before the method migration.
    const provider = getProvider(source.providerKey);
    if (!provider) {
      return {
        kind: "failed",
        errors: [`Unknown balance method or provider "${source.providerKey}" for account ${source.coaId}`],
      };
    }
    if ((historical || captured) && provider.dependsOnCurrentState) {
      // Same stated-balance fallback as the method branch above.
      const stated = await readStatedBalanceCents(ctx.supabase, ctx.coaId, ctx.periodEnd);
      if (stated !== null) {
        return { kind: "steps", steps: [{ providerKey: STATED_BALANCE_KEY, cents: stated }] };
      }
      return { kind: historical ? "excluded" : "kept" };
    }

    const value = await provider.compute(ctx);
    return { kind: "steps", steps: [{ providerKey: source.providerKey, cents: value }] };
  } catch (err) {
    return {
      kind: "failed",
      errors: [
        `Provider "${source.providerKey}" failed for account ${source.coaId}: ${err instanceof Error ? err.message : String(err)}`,
      ],
    };
  }
}

/** Reads every active balance_sheet_account_sources row. */
export async function fetchDeclaredSources(supabase: AdminClient): Promise<DeclaredSource[]> {
  const { data, error } = await supabase
    .from("balance_sheet_account_sources")
    .select("chart_of_accounts_id, provider_key, config")
    .eq("active", true);
  if (error) throw new Error(error.message);

  return ((data ?? []) as SourceRow[]).map((r) => ({
    coaId: r.chart_of_accounts_id,
    providerKey: r.provider_key,
    config: r.config ?? {},
  }));
}

/**
 * Computes and writes the monthly snapshot for `periodEnd`. Reads every active
 * source, expands each into its steps, and applies resolveSnapshotWrites's
 * decisions. A source naming an unknown method or provider is reported rather
 * than thrown, and a step that throws is isolated to its own account so one bad
 * source cannot abort the whole run.
 *
 * ── Backfilling an older month asks fewer questions ──────────────────────────
 * Only the most recently ended month was ever snapshotted, so anything before
 * 2026-06 is blank. Filling those in is safe for almost every provider -- they
 * filter by date and answer about the month asked for -- but not for one that
 * reads CURRENT state. `inventoryOnHand` prices what is on the shelf TODAY, so
 * asked about March it returns today's stock under March's name: a wrong figure
 * with nothing in the number to reveal it.
 *
 * Whether this is a backfill is derived here rather than passed in, so no
 * caller can forget it and quietly write a wrong figure into a month nobody is
 * looking at. `todayIso` is injectable for tests only.
 */
export async function snapshotPeriod(
  supabase: AdminClient,
  periodEnd: string,
  opts: { todayIso?: string; dryRun?: boolean } = {},
): Promise<SnapshotResult> {
  const todayIso = opts.todayIso ?? todayLocalDate();

  // A closed month is refused whole, before anything is read.
  //
  // is_frozen alone was not enough. It is per ROW, and an account that gains a
  // source after the close has no row yet -- so it would be computed and
  // written into a month somebody had already signed off, silently changing a
  // balance sheet that had been called final. Checking the period first means
  // the close covers the accounts nobody had configured as well as the ones
  // they had, which is what "these books are final" actually claims.
  const closeState = await readPeriodClose(supabase, periodEnd);
  if (closeState?.closed) {
    return { written: 0, skipped: 0, errors: [], excluded: [], balancingDifferenceCents: null };
  }

  // Strictly older than the month being closed. The current close period is
  // handled exactly as it always has been -- this changes nothing about the
  // figures the balance sheet shows today.
  const historical = periodEnd < mostRecentlyEndedMonthEnd(todayIso);

  const { data: existingRows, error: existingError } = await supabase
    .from("gl_account_balances")
    .select("chart_of_accounts_id, is_frozen, balance_cents")
    .eq("period_end", periodEnd);
  if (existingError) throw new Error(existingError.message);

  const existing = new Map<string, { isFrozen: boolean; balanceCents: number }>(
    ((existingRows ?? []) as ExistingRow[]).map((r) => [
      r.chart_of_accounts_id,
      { isFrozen: r.is_frozen, balanceCents: r.balance_cents ?? 0 },
    ]),
  );

  // Read before anything is computed, so a current-state method is not asked
  // about a month end it has already answered for (see resolveDeclaredSource).
  const captured = periodEnd < todayIso ? new Set(existing.keys()) : new Set<string>();

  const declared = await fetchDeclaredSources(supabase);
  const { sources, results, failedAccounts, errors, excluded } = await expandSources(
    supabase,
    periodEnd,
    declared,
    historical,
    captured,
  );

  const writes = resolveSnapshotWrites(sources, results, existing);

  // The table's contents after this run: every stored row, with the writes
  // this run makes (or, dry, WOULD make) replacing the rows they overwrite. A
  // row for an account this run did not compute stays -- upserts never delete
  // -- which is exactly why it must stay in this sum too.
  const projected = new Map<string, number>();
  for (const [coaId, row] of existing) projected.set(coaId, row.balanceCents);
  for (const write of writes) {
    if (!failedAccounts.has(write.coaId)) projected.set(write.coaId, write.balanceCents);
  }
  let balancingDifferenceCents: number | null = null;
  if (projected.size > 0) {
    balancingDifferenceCents = 0;
    for (const cents of projected.values()) balancingDifferenceCents += cents;
  }

  let written = 0;
  for (const write of writes) {
    // Skip any account whose steps did not all succeed -- writing it would
    // persist a partial sum as if it were a whole balance. Already reported in
    // `errors` at the point of failure.
    if (failedAccounts.has(write.coaId)) continue;
    // A dry run stops exactly here: everything above computed, nothing below
    // persisted. The preview in the close panel is this branch.
    if (opts.dryRun) continue;
    const { error } = await supabase.from("gl_account_balances").upsert(
      {
        chart_of_accounts_id: write.coaId,
        period_end: periodEnd,
        balance_cents: write.balanceCents,
        contributions: write.contributions,
        computed_at: new Date().toISOString(),
      },
      { onConflict: "chart_of_accounts_id,period_end" },
    );
    if (error) {
      errors.push(`Failed writing account ${write.coaId}: ${error.message}`);
      continue;
    }
    written++;
  }

  // Counted off DECLARED sources, not expanded steps: an account whose every
  // step returned null contributes no step rows at all, and it is precisely
  // that account -- considered but not written -- that "skipped" is reporting.
  const consideredAccounts = new Set(declared.map((s) => s.coaId)).size;
  const skipped = Math.max(consideredAccounts - written, 0);

  return { written, skipped, errors, excluded, balancingDifferenceCents };
}

/**
 * gl_account_balances for the given "YYYY-MM" months, keyed coaId -> { month:
 * cents }, for Task 4's amountCentsByMonth consumption. `months` is mapped to
 * each month's period_end (always a month end) via monthEnd -- gl_account_balances
 * rows are only ever written on a month-end date.
 */
export async function fetchBalances(
  supabase: SupabaseClient,
  months: string[],
): Promise<Map<string, Record<string, number>>> {
  const map = new Map<string, Record<string, number>>();
  if (months.length === 0) return map;

  const periodEnds = months.map((month) => monthEnd(`${month}-01`));

  const { data, error } = await supabase
    .from("gl_account_balances")
    .select("chart_of_accounts_id, period_end, balance_cents")
    .in("period_end", periodEnds);
  if (error) throw new Error(error.message);

  for (const row of (data ?? []) as { chart_of_accounts_id: string; period_end: string; balance_cents: number }[]) {
    const monthKey = row.period_end.slice(0, 7);
    const bucket = map.get(row.chart_of_accounts_id);
    if (bucket) bucket[monthKey] = row.balance_cents;
    else map.set(row.chart_of_accounts_id, { [monthKey]: row.balance_cents });
  }

  return map;
}

/**
 * Which stored months carry an operator's stated balance instead of the figure
 * the account's method computed, as a set of "YYYY-MM" per account.
 *
 * Read separately from fetchBalances rather than folded into it: the balance
 * sheet needs the figures for every account and this marker for a handful, and
 * widening that fetch's return shape would make every caller carry contributions
 * it has no use for.
 *
 * A stated balance REPLACES what a feed reported, which is the one place on this
 * statement where a number is not what its stated source says it is. That is
 * worth a mark on the figure -- unlike a hand-typed transaction, which composes
 * with the feeds exactly as an expense does and needs no special billing.
 */
export async function fetchStatedBalanceMonths(
  supabase: SupabaseClient,
  months: string[],
): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  if (months.length === 0) return out;

  const { data, error } = await supabase
    .from("gl_account_balances")
    .select("chart_of_accounts_id, period_end, contributions")
    .in("period_end", months.map((month) => monthEnd(`${month}-01`)));
  if (error) throw new Error(error.message);

  for (const row of (data ?? []) as { chart_of_accounts_id: string; period_end: string; contributions: Record<string, number> | null }[]) {
    if (row.contributions?.[STATED_BALANCE_KEY] === undefined) continue;
    const bucket = out.get(row.chart_of_accounts_id) ?? new Set<string>();
    bucket.add(row.period_end.slice(0, 7));
    out.set(row.chart_of_accounts_id, bucket);
  }

  return out;
}

/**
 * Reopen a frozen period so its balances recompute on the next snapshot run.
 *
 * Freezing was previously a one-way door: there was no unfreeze anywhere, so a
 * period frozen in error -- which the day-one freeze bug did to whatever month
 * preceded the first cron run -- stayed wrong forever, with resolveSnapshotWrites
 * skipping it on every subsequent pass. An operation that can be performed by
 * accident needs an inverse.
 *
 * Call it through `reopenPeriod` (periodClose.ts) rather than directly: the
 * unfreeze is the mechanism, and the record of who reopened the month and why
 * is the part somebody reading the balance sheet next month actually needs.
 */
export async function unfreezePeriod(supabase: AdminClient, periodEnd: string): Promise<void> {
  const { error } = await supabase
    .from("gl_account_balances")
    .update({ is_frozen: false })
    .eq("period_end", periodEnd);
  if (error) throw new Error(error.message);
}

/**
 * Sets is_frozen = true for every gl_account_balances row of `periodEnd`.
 *
 * Only `closePeriod` calls this. It used to be reachable from the nightly cron
 * on a due date, which is how a month came to be marked final with nobody's
 * name on it; freezing is now a consequence of somebody closing the month, and
 * has no other trigger anywhere.
 */
export async function freezePeriod(supabase: AdminClient, periodEnd: string): Promise<void> {
  const { error } = await supabase
    .from("gl_account_balances")
    .update({ is_frozen: true })
    .eq("period_end", periodEnd);
  if (error) throw new Error(error.message);
}
