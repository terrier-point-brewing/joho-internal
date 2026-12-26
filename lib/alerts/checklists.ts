/**
 * Role checklists: the standing duties of three jobs, each as a short ordered
 * list of steps, laid over the alert center.
 *
 * A checklist adds no checks of its own. Every step names the alert groups
 * that answer "is this done?", so a step is finished exactly when those groups
 * are empty — the same facts the rest of Home shows, arranged by whose job
 * they are instead of by section. That is the whole design: one set of
 * sources, two ways to read it, and nothing a person can tick off by hand.
 *
 * Which checklists a person owns is `profiles.checklists`, set by an admin
 * under Settings → Environment → Users. Owning one confers no access: a step
 * whose groups the person cannot open says so, rather than showing all clear.
 */
import type { AlertGroup } from "./types";

export type ChecklistKey = "finance_controller" | "general_manager" | "taproom_manager";

export const CHECKLIST_KEYS: ChecklistKey[] = ["finance_controller", "general_manager", "taproom_manager"];

export function isChecklistKey(value: unknown): value is ChecklistKey {
  return typeof value === "string" && (CHECKLIST_KEYS as string[]).includes(value);
}

export interface ChecklistStep {
  key: string;
  title: string;
  /** One line on what finishing the step means. */
  summary: string;
  /** Where the work itself is done, when that is outside this app. */
  external?: { label: string; url: string };
  /** Alert group keys (lib/alerts/sources) that must be empty for the step to be done. */
  sources: string[];
}

export interface Checklist {
  key: ChecklistKey;
  label: string;
  steps: ChecklistStep[];
}

const GUSTO = { label: "Gusto", url: "https://app.gusto.com" };
const RAMP = { label: "Ramp", url: "https://app.ramp.com" };
const QUICKBOOKS = { label: "QuickBooks", url: "https://qbo.intuit.com" };
const SQUARE_TEAM = { label: "Square", url: "https://app.squareup.com/dashboard/team" };
const SQUARE_ITEMS = { label: "Square", url: "https://app.squareup.com/dashboard/items/library" };

export const CHECKLISTS: Record<ChecklistKey, Checklist> = {
  finance_controller: {
    key: "finance_controller",
    label: "Finance Controller",
    steps: [
      {
        key: "payroll",
        title: "Review and run payroll",
        summary: "Each pay period locked, run in Gusto, and its report uploaded.",
        external: GUSTO,
        sources: ["payroll-gusto"],
      },
      {
        key: "ramp",
        title: "Approve bills in Ramp",
        summary: "No bill waiting for approval or left unpaid.",
        external: RAMP,
        sources: ["ramp-import", "ramp-open-bills"],
      },
      {
        key: "tax",
        title: "File and pay taxes",
        summary: "On the general manager's behalf: every return prepared, approved by them, then filed and paid.",
        sources: ["tax-filings"],
      },
      {
        key: "close",
        title: "Reconcile and close the month",
        summary: "The month closed here, then its journal uploaded to QuickBooks and closed there.",
        external: QUICKBOOKS,
        sources: ["ramp-import", "balance-close", "quickbooks-close"],
      },
    ],
  },
  general_manager: {
    key: "general_manager",
    label: "General Manager",
    steps: [
      {
        key: "invoices",
        title: "Invoices issued and paid",
        summary: "Every shipment invoiced, no invoice past due, no deposit outstanding.",
        sources: ["invoices-to-issue", "invoices-unpaid", "partner-deals"],
      },
      {
        key: "partner-requests",
        title: "Answer partner requests",
        summary: "Every request approved, adjusted or declined, and bay bookings confirmed.",
        sources: ["partner-requests", "export-bay-bookings"],
      },
      {
        key: "tax",
        title: "Approve and review tax returns",
        summary: "Every return approved before it is submitted, then its final report read, posted if it goes by mail, and signed off.",
        sources: ["tax-reviews"],
      },
    ],
  },
  taproom_manager: {
    key: "taproom_manager",
    label: "Taproom Manager",
    steps: [
      {
        key: "hours",
        title: "Hours right for payroll",
        summary: "Every shift in Square correct before the pay period is locked.",
        external: SQUARE_TEAM,
        sources: ["payroll-hours", "square-open-shifts"],
      },
      {
        key: "export-bay",
        title: "Clear Export Bay inventory alerts",
        summary: "Every taproom sale matched to the stock it came from.",
        sources: ["shipments-reconcile"],
      },
      {
        key: "square-setup",
        title: "Set up new beers in Square",
        summary: "Every beer the brewery has made has its items in Square, linked here, and no link is pointing somewhere it should not.",
        external: SQUARE_ITEMS,
        sources: ["square-setup", "square-link-faults"],
      },
      {
        key: "cash",
        title: "Count and deposit the cash",
        summary: "Every two weeks: counted, deposited with the employee ATM card, and seen in the bank.",
        sources: ["cash-deposit"],
      },
    ],
  },
};

export type StepState = "done" | "todo" | "urgent" | "no_access" | "error";

export interface StepStatus {
  step: ChecklistStep;
  state: StepState;
  /** The step's groups that this person can open, in the step's own order. */
  groups: AlertGroup[];
  count: number;
  /** Labels are unknown for groups the person cannot open; the count is what matters. */
  hiddenSources: number;
}

/**
 * Where one step stands for one person, given the groups THEY were sent.
 *
 * A group missing from `groups` is one their grants cannot open. A step with
 * none of its groups visible is `no_access` — never `done`: "all clear" from a
 * list you were not allowed to read is the failure this app's alert center was
 * built to avoid. A step with some visible is judged on those, and reports how
 * many it could not see.
 */
export function stepStatus(step: ChecklistStep, groups: AlertGroup[]): StepStatus {
  const byKey = new Map(groups.map((g) => [g.key, g]));
  const visible = step.sources.map((k) => byKey.get(k)).filter((g): g is AlertGroup => !!g);
  const hiddenSources = step.sources.length - visible.length;
  const count = visible.reduce((n, g) => n + g.items.length, 0);

  let state: StepState;
  if (visible.length === 0) state = "no_access";
  else if (visible.some((g) => g.items.some((i) => i.severity === "danger"))) state = "urgent";
  else if (count > 0) state = "todo";
  else if (visible.some((g) => g.error)) state = "error";
  else state = "done";

  return { step, state, groups: visible, count, hiddenSources };
}

export function checklistStatus(checklist: Checklist, groups: AlertGroup[]): StepStatus[] {
  return checklist.steps.map((s) => stepStatus(s, groups));
}

/** Every alert group key any of these checklists claims. */
export function claimedSources(keys: ChecklistKey[]): Set<string> {
  return new Set(keys.flatMap((k) => CHECKLISTS[k].steps.flatMap((s) => s.sources)));
}
