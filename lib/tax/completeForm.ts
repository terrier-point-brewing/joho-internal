/**
 * The one rule for "may this filing be recorded as done?", shared by the task
 * screen (which lists what is still missing) and the completion route (which
 * refuses). Pure and React-free so the two can never drift: a button the
 * screen enables is a request the server accepts.
 */
import type { FilingGuide } from "./filingGuide";

export interface CompleteFormState {
  confirmationNumber: string;
  /** Raw text from the money `<input>` — dollars, not yet parsed to cents. */
  amountPaidInput: string;
  /** YYYY-MM-DD, as produced by an `<input type="date">`. */
  submittedOn: string;
  notes: string;
}

/** What is being recorded. `null`/blank means the person left it out. */
export interface CompletionInput {
  confirmation_number: string | null;
  amount_paid_cents: number | null;
  submitted_on: string | null;
  notes: string | null;
  warnings_acknowledged: boolean;
}

/** What the system already knows about the task being completed. */
export interface CompletionFacts {
  /** False when an already-completed filing is being corrected. */
  isOpen: boolean;
  /** The general manager approved it for submission. */
  approved: boolean;
  /** The worksheet has been computed at least once. */
  computed: boolean;
  warningCount: number;
  /** The guide's amount due; `null` when the filing has no computed figure. */
  amountDueCents: number | null;
  /** Today in the brewery's timezone, YYYY-MM-DD. */
  today: string;
  /** What the proof is called for this filing, e.g. "confirmation number". */
  referenceLabel: string;
  filesAttached: number;
  /** See `filesNeeded`. */
  filesNeeded: number;
  /** The paper return goes by post, from the files attached here. */
  byMail: boolean;
}

/**
 * How many files the general manager's report cannot do without: the proof of
 * filing, or — when the return goes by post — every form they have to print,
 * plus the proof of payment if anything was paid.
 */
export function filesNeeded(guide: FilingGuide | undefined, amountDueCents: number | null): number {
  return guide?.mail ? guide.mail.enclose.length + (amountDueCents === 0 ? 0 : 1) : 1;
}

/** Things people type to get past a required box. None of them is proof of filing. */
const PLACEHOLDER = /^(n\/?a|tbc|tbd|to[ _-]?be[ _-]?confirmed|none|unknown|pending|[-?.x]+)$/i;

function usd(cents: number): string {
  return (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
}

/**
 * Lenient money parse for the amount box: blank or non-numeric is `null`
 * ("not entered"), never zero — a filing must not be recordable as paid $0
 * because someone skipped the box.
 */
export function parseAmountInput(text: string): number | null {
  const trimmed = text.trim().replace(/[$,\s]/g, "");
  if (trimmed === "") return null;
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 100);
}

export function toCompletionInput(form: CompleteFormState, warningsAcknowledged: boolean): CompletionInput {
  return {
    confirmation_number: form.confirmationNumber.trim() || null,
    amount_paid_cents: parseAmountInput(form.amountPaidInput),
    submitted_on: form.submittedOn.trim() || null,
    notes: form.notes.trim() || null,
    warnings_acknowledged: warningsAcknowledged,
  };
}

/**
 * Everything still standing between this filing and "done", as sentences a
 * non-accountant can act on. Empty means it may be recorded.
 *
 * The figure checks (computed, warnings, placeholder proof) apply only while
 * the task is open: correcting an old completed filing must stay possible even
 * though it predates them. The amount check always applies — a recorded
 * payment that differs from what was due needs its reason written down,
 * whenever it is recorded.
 */
export function completionProblems(input: CompletionInput, facts: CompletionFacts): string[] {
  const problems: string[] = [];

  if (facts.isOpen && !facts.approved) {
    problems.push("The general manager hasn't approved this return yet.");
  }
  if (facts.isOpen && !facts.computed) {
    problems.push("The figures haven't been worked out yet. Use Refresh figures in step 1.");
  }
  if (facts.isOpen && facts.warningCount > 0 && !input.warnings_acknowledged) {
    problems.push("Tick the box in step 1 to say you have dealt with the warnings.");
  }

  const reference = (input.confirmation_number ?? "").trim();
  if (reference === "") {
    problems.push(`${facts.referenceLabel} is missing.`);
  } else if (facts.isOpen && PLACEHOLDER.test(reference)) {
    problems.push(`"${reference}" is a placeholder. Enter the real ${facts.referenceLabel}.`);
  }

  const amount = input.amount_paid_cents;
  const amountValid = typeof amount === "number" && Number.isInteger(amount) && amount >= 0;
  if (!amountValid) {
    problems.push("Enter the amount paid. Type 0 if nothing was due.");
  }

  const date = (input.submitted_on ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T12:00:00Z`))) {
    problems.push(facts.byMail ? "Enter the date it was paid." : "Enter the date it was filed.");
  } else if (date > facts.today) {
    problems.push("The date can't be in the future.");
  }

  if (facts.isOpen && facts.filesAttached < facts.filesNeeded) {
    problems.push(
      facts.byMail
        ? "Attach the payment confirmation, next to the finished forms."
        : "Attach the confirmation page or receipt. The general manager reviews it.",
    );
  }

  if (
    amountValid &&
    facts.amountDueCents != null &&
    amount !== facts.amountDueCents &&
    (input.notes ?? "").trim() === ""
  ) {
    problems.push(
      `You paid ${usd(amount as number)} but ${usd(facts.amountDueCents)} was due. Say why in the note (a late fee, for example).`,
    );
  }

  return problems;
}
