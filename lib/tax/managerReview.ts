/**
 * The general manager's part in a filing, which comes twice: they approve the
 * return before anything is submitted, and read the final report after it was.
 *
 * The approval is their digital signature. Sending a return for approval locks
 * its figures and forms, so what they approved is what gets filed; taking it
 * back to change something discards the approval.
 *
 * Pure, so the screens, the emails and the routes say and enforce one thing.
 */
import { localDateString } from "@/lib/utils/datetime";
import type { FilingGuide, GuideContext } from "./filingGuide";
import type { TaxTask } from "./types";

/**
 * - `none`: being prepared, or completed before any of this existed
 * - `approval`: waiting for the general manager to approve it
 * - `approved`: the finance controller may submit and pay it
 * - `report`: submitted; the final report waits for the general manager
 * - `done`: signed off
 */
export type ReviewState = "none" | "approval" | "approved" | "report" | "done";

type ReviewFields = Pick<TaxTask, "status" | "gm_approval_requested_at" | "gm_approved_at" | "gm_handed_off_at" | "gm_reviewed_at">;

export function reviewState(task: ReviewFields): ReviewState {
  if (task.status === "completed") {
    if (!task.gm_handed_off_at) return "none";
    return task.gm_reviewed_at ? "done" : "report";
  }
  if (task.status !== "open" || !task.gm_approval_requested_at) return "none";
  return task.gm_approved_at ? "approved" : "approval";
}

/** Is the next move the general manager's? */
export function waitsOnManager(state: ReviewState): boolean {
  return state === "approval" || state === "report";
}

/** Figures and forms can change only before the return is sent for approval. */
export function isLocked(task: ReviewFields): boolean {
  return task.status !== "open" || task.gm_approval_requested_at != null;
}

/** Why a locked return refuses a change. */
export const LOCKED_MESSAGE =
  "This return is with the general manager or approved by them, so it can't be changed. Take it back first.";

export function reviewPath(taskId: string): string {
  return `/home/tax-reviews/${taskId}`;
}

/**
 * The date that goes on the return. Paper is dated when it is filled in, which
 * is the day it was sent for approval; a portal, the day it is submitted.
 */
export function returnDate(
  task: Pick<TaxTask, "gm_approval_requested_at" | "submitted_on">,
  guide: FilingGuide | undefined,
  today: string,
): string {
  if (guide?.mail && task.gm_approval_requested_at) return localDateString(task.gm_approval_requested_at);
  return task.submitted_on ?? today;
}

/** Finished paper forms that must be attached before approval; 0 for an online return. */
export function formsNeeded(guide: FilingGuide | undefined): number {
  return guide?.mail?.enclose.length ?? 0;
}

export interface ApprovalRequestFacts {
  computed: boolean;
  warningCount: number;
  warningsAcknowledged: boolean;
  filesAttached: number;
  formsNeeded: number;
}

/** What still stands between this return and the general manager. */
export function approvalRequestProblems(facts: ApprovalRequestFacts): string[] {
  const problems: string[] = [];
  if (!facts.computed) problems.push("The figures haven't been worked out yet. Use Refresh figures in step 1.");
  if (facts.warningCount > 0 && !facts.warningsAcknowledged) {
    problems.push("Tick the box in step 1 to say you have dealt with the warnings.");
  }
  if (facts.filesAttached < facts.formsNeeded) {
    problems.push(`Attach the ${facts.formsNeeded} finished forms in step 2.`);
  }
  return problems;
}

/** What the general manager agrees to by pressing Approve. */
export function approvalStatement(amount: string): string {
  return `By approving, I sign this return and authorize the finance controller to submit it and pay ${amount} on my behalf.`;
}

/** What the general manager does before submission. */
export function approvalSteps(guide: FilingGuide | undefined): string[] {
  return [
    "Check that the period and the amount due look right to you.",
    guide?.mail
      ? "Open the finished forms and check them against the figures. Your signature and the date must show on each."
      : "Read the figures. These are exactly what will be submitted.",
    "If anything looks wrong, don't approve. Tell the finance controller, who can take it back, fix it and send it again.",
    "Approve it. That is your signature: nothing is submitted or paid until you do.",
  ];
}

/** What the general manager does once it was submitted. The last step is always the sign-off. */
export function managerSteps(guide: FilingGuide | undefined, ctx: GuideContext): string[] {
  const reference = (guide?.reference.label ?? "confirmation number").replace(/^[A-Z](?=[a-z])/, (c) => c.toLowerCase());
  const steps = [
    "Check that the amount paid is what you approved.",
    `Open the files and check that the ${reference} matches the one in the summary.`,
    "If anything looks wrong, stop and tell the finance controller. Don't sign off until it is put right.",
  ];
  if (guide?.mail) {
    steps.push(...guide.mail.steps(ctx), "Enter the date you posted it and sign off.");
  } else {
    steps.push("Sign off. There is nothing to post: this return was filed and paid online.");
  }
  return steps;
}

export interface SignOffInput {
  /** YYYY-MM-DD; only asked for when the return goes by post. */
  mailed_on: string | null;
}

/** What still stands between this report and a sign-off. Empty means it may be signed off. */
export function signOffProblems(input: SignOffInput, facts: { byMail: boolean; today: string }): string[] {
  if (!facts.byMail) return [];
  const date = (input.mailed_on ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T12:00:00Z`))) {
    return ["Enter the date you posted the forms."];
  }
  if (date > facts.today) return ["The posting date can't be in the future."];
  return [];
}
