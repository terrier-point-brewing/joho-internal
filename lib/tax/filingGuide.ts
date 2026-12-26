/**
 * A filing guide: everything a person needs to get one return from "the
 * figures are ready" to "filed and paid" without knowing any tax — where it is
 * filed, which box takes which number, what to pay and how, and what proof to
 * bring back.
 *
 * The reader is the finance controller, who files and pays on the general
 * manager's behalf: with the general manager's logins, bank account and
 * signature. The one thing they never do is post paper. That, and a read of
 * what was submitted, is the general manager's part (`mail`, and
 * `managerSteps` in ./managerReview).
 *
 * One guide per filing obligation, declared in code beside its party template
 * (`lib/tax/parties/<party>/guide.ts`) for the same reason the template is: a
 * filing is behaviour, not a row someone can type. Guides are pure — no
 * server imports — so the task screen and the completion route read the SAME
 * amount due and can never disagree about what "paid in full" means.
 *
 * A guide never computes tax. It only reads the worksheet fields the party's
 * calc already produced and says where each one goes.
 */
import type { WorksheetFields } from "./types";

export type FilingMethod = "online" | "mail";

/** One box on the portal or paper form, and what goes in it. */
export interface GuideEntry {
  /** The box's own name, as the portal or form prints it. */
  box: string;
  /** What to type, as a person reads it ("$1,234.56", "1,483", "Yes"). */
  value: string;
  /** What lands on the clipboard — no "$" or thousands commas. Omit for a value nobody pastes (a tick box). */
  copy?: string;
}

export interface GuideEntryGroup {
  title?: string;
  /** One line shown instead of the table when `entries` is empty. */
  emptyText?: string;
  entries: GuideEntry[];
}

/** Facts about the task and filer a guide may quote. No tax figures live here. */
export interface GuideContext {
  periodStart: string; // YYYY-MM-DD
  periodEnd: string;
  dueDate: string;
  today: string;
  /** Filer identity keyed by what it is (see `FilingIdentity.tsx`); absent keys read as "". */
  identity: Record<string, string>;
}

export interface FilingGuide {
  /** Same string as the party template key / `tax_obligations.key`. */
  key: string;
  /** How the RETURN travels. Payment is described separately in `pay`. */
  method: FilingMethod;
  /** Short name for where the return goes, used on the button and in the steps. */
  portalName: string;
  /**
   * Short imperative sentences in the order they are done. For an online
   * filing this files the return, once it is approved; for a postal one it only gets the
   * forms filled in — posting them is the general manager's (`mail.steps`).
   */
  fileSteps(ctx: GuideContext): string[];
  /** The box-by-box list. */
  entryGroups(fields: WorksheetFields, ctx: GuideContext): GuideEntryGroup[];
  /**
   * What must actually be paid, in cents, in the form's own rounding. `null`
   * until the worksheet has been computed. This — not the worksheet footer — is
   * the number the completion gate compares the recorded payment against.
   */
  amountDueCents(fields: WorksheetFields): number | null;
  /** Postal filing only: the part the general manager does, on their report. */
  mail?: {
    /** How to post it, as short imperative sentences read by the general manager. */
    steps(ctx: GuideContext): string[];
    /** What goes in the envelope. */
    enclose: string[];
    addressLines: string[];
  };
  pay: {
    /** Step 4, as short imperative sentences. `amount` is already formatted. */
    steps(amount: string, ctx: GuideContext): string[];
    /** Show the bank account (with its unmask control) beside the steps. */
    needsBankAccount: boolean;
    /** Where payment is made when that is NOT where the return is filed. */
    portal?: { name: string; url: string };
  };
  /** The proof recorded in step 5. */
  reference: { label: string; hint: string };
}

// ── Formatting helpers shared by every guide ────────────────────────────────

function finite(v: number | string | null | undefined): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/** Integer cents -> an entry showing "$1,234.56" and copying "1234.56". */
export function moneyEntry(box: string, cents: number | string | null | undefined): GuideEntry {
  const dollars = finite(cents) / 100;
  return {
    box,
    value: dollars.toLocaleString("en-US", { style: "currency", currency: "USD" }),
    copy: dollars.toFixed(2),
  };
}

/** A whole-dollar entry ("$896", copies "896") for forms that take no cents. */
export function wholeDollarEntry(box: string, cents: number | string | null | undefined): GuideEntry {
  const dollars = Math.floor(finite(cents) / 100);
  return { box, value: `$${dollars.toLocaleString("en-US")}`, copy: String(dollars) };
}

/** A quantity entry ("1,483" / "316.82"), copying the bare number. */
export function quantityEntry(
  box: string,
  quantity: number | string | null | undefined,
  decimals = 0,
): GuideEntry {
  const n = finite(quantity);
  return {
    box,
    value: n.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals }),
    copy: n.toFixed(decimals),
  };
}

export function textEntry(box: string, value: string, copy: string | false = value): GuideEntry {
  return copy === false ? { box, value } : { box, value, copy };
}

export function isNonZero(v: number | string | null | undefined): boolean {
  return finite(v) !== 0;
}

/** "November 2026" for a YYYY-MM-DD date, with no timezone drift. */
export function monthYear(iso: string): string {
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}

/** YYYY-MM-DD -> MM-DD-YYYY, the shape the paper forms and Pay.gov ask for. */
export function usDate(iso: string): string {
  const [y, m, d] = iso.split("-");
  return `${m}-${d}-${y}`;
}
