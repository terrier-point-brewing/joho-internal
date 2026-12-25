/**
 * What a month's balancing difference is made of.
 *
 * Every account on the balance sheet is worked out on its own, from its own
 * records. Nothing forces the accounts to agree, so the month's rows can sum
 * to something other than zero, and that sum is the balancing difference. It
 * is a single number with no memory of where it came from: "+$603.50" says the
 * books disagree by that much and nothing about which records disagree.
 *
 * This puts names to it. Each DETECTOR knows one way the two sides of a
 * transaction come apart -- a bill the payables side has let go of before the
 * cash side has seen it leave, a refund dated in one month by the sales side
 * and another by the money side -- and lists the specific records in that
 * state at the month end, with what each contributes to the difference.
 *
 * ── What is promised, and what is not ────────────────────────────────────────
 * A detector reports only what it can point at: a record id, a date, an
 * amount. Whatever the detectors do not account for is reported as exactly
 * that -- "not yet explained" -- rather than being spread across the causes or
 * dropped. The total of the causes and the unexplained remainder always equals
 * the difference being explained, so nothing on the screen is a guess dressed
 * up as a finding.
 *
 * ── Read-only, and never in the way of a close ───────────────────────────────
 * Nothing here writes, and the close does not call it. One detector failing is
 * reported alongside the others' results; it cannot fail the breakdown, and
 * the breakdown cannot fail a close.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * "timing": the two sides agree about the amount and disagree only about the
 * month, so it leaves the difference by itself once the later side catches up.
 * "permanent": one side never books it, so it stays in every later month's
 * difference until somebody corrects the record or the rule.
 */
export type CauseKind = "timing" | "permanent";

/** One record a detector holds responsible. */
export interface CauseRecord {
  id: string;
  /** "YYYY-MM-DD", the date that puts it in this month's difference. */
  date: string;
  description: string;
  /** Its effect on the balancing difference, signed the way the difference is. */
  cents: number;
}

export interface CauseDetector {
  key: string;
  /** A few words, shown as the row's name. */
  label: string;
  kind: CauseKind;
  /** One plain sentence saying what went wrong, for somebody who was not there. */
  explanation: string;
  detect(supabase: SupabaseClient, periodEnd: string): Promise<CauseRecord[]>;
}

export interface DifferenceCause {
  key: string;
  label: string;
  kind: CauseKind;
  explanation: string;
  cents: number;
  records: CauseRecord[];
}

export interface DifferenceBreakdown {
  periodEnd: string;
  /** The figure being explained, or null when the month has none yet. */
  differenceCents: number | null;
  /** Largest effect first. Causes that found nothing are left out. */
  causes: DifferenceCause[];
  explainedCents: number;
  /** differenceCents less explainedCents; null when there is no difference to explain. */
  unexplainedCents: number | null;
  /** Detectors that could not run. Their causes are absent, not zero. */
  errors: string[];
}

/** Pure. Turns each detector's findings into the breakdown shown on the close page. */
export function assembleBreakdown(
  periodEnd: string,
  differenceCents: number | null,
  found: { detector: Pick<CauseDetector, "key" | "label" | "kind" | "explanation">; records: CauseRecord[] }[],
  errors: string[] = [],
): DifferenceBreakdown {
  const causes: DifferenceCause[] = [];
  for (const { detector, records } of found) {
    const counted = records.filter((r) => r.cents !== 0);
    if (counted.length === 0) continue;
    causes.push({
      key: detector.key,
      label: detector.label,
      kind: detector.kind,
      explanation: detector.explanation,
      cents: counted.reduce((sum, r) => sum + r.cents, 0),
      records: [...counted].sort((a, b) => Math.abs(b.cents) - Math.abs(a.cents)),
    });
  }
  causes.sort((a, b) => Math.abs(b.cents) - Math.abs(a.cents));

  const explainedCents = causes.reduce((sum, c) => sum + c.cents, 0);
  return {
    periodEnd,
    differenceCents,
    causes,
    explainedCents,
    unexplainedCents: differenceCents === null ? null : differenceCents - explainedCents,
    errors,
  };
}

/**
 * Runs every detector for `periodEnd` and assembles the result. Detectors run
 * one after another on purpose: each is a handful of small reads, and the
 * database this runs against is slowed far more by concurrency than by a few
 * sequential queries.
 */
export async function explainBalancingDifference(
  supabase: SupabaseClient,
  periodEnd: string,
  differenceCents: number | null,
  detectors: CauseDetector[],
): Promise<DifferenceBreakdown> {
  const found: { detector: CauseDetector; records: CauseRecord[] }[] = [];
  const errors: string[] = [];
  for (const detector of detectors) {
    try {
      found.push({ detector, records: await detector.detect(supabase, periodEnd) });
    } catch (err) {
      errors.push(`${detector.label}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return assembleBreakdown(periodEnd, differenceCents, found, errors);
}
