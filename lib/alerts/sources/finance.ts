/**
 * Finance alerts: the month-end close, tax filings, the integrations the
 * balance sheet reads from. Each reads what its screen reads.
 */
import { isStartingPeriod, loadUploadedPeriods, quickbooksCloseDue } from "@/lib/finance/quickbooksClose";
import "@/lib/tax/parties";
import { CAP } from "@/lib/auth/capabilities";
import {
  dueDateForPeriod,
  everyTaskAnswered,
  listTasksForPeriod,
  readCloseConfig,
} from "@/lib/finance/balances/closeTasks";
import { listConnections } from "@/lib/finance/balances/connections";
import { formatPeriodLabel } from "@/lib/finance/balances/periods";
import { listDuplicateReview } from "@/lib/finance/duplicateReview";
import { countUnassignedLines, totalUnassigned } from "@/lib/finance/unassignedLines";
import { getParty } from "@/lib/tax/registry";
import { listSchedules } from "@/lib/tax/schedules";
import { getFilingGuide } from "@/lib/tax/guides";
import { reviewPath, reviewState, type ReviewState } from "@/lib/tax/managerReview";
import { filingLabel, listReviewTasks } from "@/lib/tax/reviews";
import { taskDueStatus } from "@/lib/tax/taskDueStatus";
import { listTasks } from "@/lib/tax/tasks";
import { readRecentRecalculations } from "@/lib/finance/balances/recalculationLog";
import type { AlertItem, AlertSource } from "../types";
import {
  duplicatesByBlockedPeriod,
  recalculationTrouble,
  unclosedPeriodEnds,
  type CloseEvent,
} from "./closeReadiness";
import { rampImportItems, type RampImportRun } from "./rampImport";
import { agedSeverity, daysOld, dollars, isoDate, periodLabel, plural, shortDate } from "./helpers";

// ── Month-end close ──────────────────────────────────────────────────────────
// Everything the Close button would refuse on, for every month still open: an
// account missing its balance, a possible duplicate nobody has answered, and a
// nightly recalculation that keeps failing. Then the month itself, once nothing
// is left but pressing Close. See closeReadiness.ts for why all three and why
// every open month.

/** How many recalculations of a month the alert looks back over. */
const RECALCULATION_WINDOW = 7;

export const balanceClose: AlertSource = {
  key: "balance-close",
  label: "Month-end close",
  section: "finance",
  href: "/finance/period-close",
  requires: CAP.financeStatementsRead,
  async load(admin, { today }) {
    const { data: events, error: eventsError } = await admin
      .from("balance_period_closes")
      .select("period_end, action, created_at");
    if (eventsError) throw new Error(eventsError.message);

    const periods = unclosedPeriodEnds((events ?? []) as CloseEvent[], today);
    if (periods.length === 0) return [];

    const [config, review, runsByPeriod, tasksByPeriod, unassignedByPeriod] = await Promise.all([
      readCloseConfig(admin),
      listDuplicateReview(admin),
      // Every open month has its own record now: the nightly job recalculates
      // each one, and a check or a close run from the page is recorded too.
      Promise.all(periods.map((p) => readRecentRecalculations(admin, p, RECALCULATION_WINDOW))),
      Promise.all(periods.map((p) => listTasksForPeriod(admin, p))),
      Promise.all(periods.map((p) => countUnassignedLines(admin, p).then(totalUnassigned))),
    ]);
    const duplicates = duplicatesByBlockedPeriod(review.pending.map((c) => c.periodEnd), periods);

    const openCoaIds = tasksByPeriod.flat().filter((t) => t.status === "open").map((t) => t.coaId);
    const name = new Map<string, string>();
    if (openCoaIds.length > 0) {
      const { data: accounts, error } = await admin
        .from("chart_of_accounts")
        .select("id, account_number, account_name")
        .in("id", Array.from(new Set(openCoaIds)));
      if (error) throw new Error(error.message);
      for (const a of (accounts ?? []) as { id: string; account_number: string | null; account_name: string }[]) {
        name.set(a.id, `${a.account_number ? `${a.account_number} ` : ""}${a.account_name}`);
      }
    }

    const items: AlertItem[] = [];
    periods.forEach((periodEnd, i) => {
      const tasks = tasksByPeriod[i];
      const href = `/finance/period-close/${periodEnd}`;
      const dueDate = dueDateForPeriod(periodEnd, config.dueDay);
      const late = today >= dueDate;
      const month = formatPeriodLabel(periodEnd);
      const before = items.length;

      for (const t of tasks.filter((t) => t.status === "open")) {
        items.push({
          key: `close-task:${t.id}`,
          title: `${name.get(t.coaId) ?? "An account"} needs its ${month} balance`,
          detail: `Due ${t.dueDate}. Enter the month-end figure or skip it with a reason.`,
          href,
          severity: today >= t.dueDate ? "danger" : "info",
          when: t.dueDate,
        });
      }

      const dupes = duplicates.get(periodEnd) ?? 0;
      if (dupes > 0) {
        items.push({
          key: `close-duplicates:${periodEnd}`,
          title: `${plural(dupes, "possible duplicate")} to review before ${month} can close`,
          detail: `The same payment may be on the books twice. Answer each one; "not a duplicate" is an answer.`,
          href: "/finance/transactions/review?view=duplicates",
          severity: late ? "danger" : "info",
          when: dueDate,
        });
      }

      // A close counts every line dated in its month OR EARLIER, so with two
      // months open the same line blocks both. Each month reports only what is
      // new to it, the same way a duplicate goes to the first month it blocks.
      const noAccount = unassignedByPeriod[i] - (i > 0 ? unassignedByPeriod[i - 1] : 0);
      if (noAccount > 0) {
        items.push({
          key: `close-unassigned:${periodEnd}`,
          title: `${plural(noAccount, "line")} with no account before ${month} can close`,
          detail: `Money moved and no statement shows where, which leaves the month out of balance by that amount. Give each one an account.`,
          href,
          severity: late ? "danger" : "info",
          when: dueDate,
        });
      }

      const trouble = recalculationTrouble(runsByPeriod[i]);
      if (trouble) {
        items.push({
          key: `close-recalculation:${periodEnd}`,
          title: `${month}'s figures did not fully recalculate`,
          detail:
            `${trouble.latestError} ` +
            (trouble.failed > 1 ? `That is ${trouble.failed} of the last ${trouble.of} tries. ` : "") +
            `This is a fault in the app, not something to answer. Open the month and press Check again; if it still fails it needs a fix before ${month} can close.`,
          href,
          severity: "danger",
          when: dueDate,
        });
      }

      if (items.length === before && late && everyTaskAnswered(tasks) && unassignedByPeriod[i] === 0) {
        items.push({
          key: `close-period:${periodEnd}`,
          title: `${month} is ready to close`,
          detail: `Every balance is in, nothing is waiting for review, and the close was due ${dueDate}. Review the coverage and close the period.`,
          href,
          severity: "info",
          when: dueDate,
        });
      }
    });
    return items;
  },
};

// ── Tax filings due ──────────────────────────────────────────────────────────

/** What the finance controller does next on an open return. */
const FILING_NEXT: Partial<Record<ReviewState, string>> = {
  none: "Check the figures and send it to the general manager to approve.",
  approval: "Waiting for the general manager to approve it.",
  approved: "Approved by the general manager. Submit it, pay it and record it.",
};

export const taxFilings: AlertSource = {
  key: "tax-filings",
  label: "Tax filings due",
  section: "finance",
  href: "/finance/tax",
  requires: CAP.taxRead,
  async load(admin, { today }) {
    const [tasks, schedules] = await Promise.all([
      listTasks(admin, { status: "open" }),
      listSchedules(admin),
    ]);
    const leadDays = new Map(schedules.map((s) => [s.id, s]));
    const items: AlertItem[] = [];
    for (const t of tasks) {
      const urgency = taskDueStatus(t, leadDays.get(t.schedule_id), today);
      if (urgency === "open") continue;
      let label = t.filing_key;
      try { label = getParty(t.filing_key).label; } catch { /* an unregistered party keeps its key */ }
      items.push({
        key: `tax:${t.id}`,
        title: `${label} ${urgency === "overdue" ? "was due" : "is due"} ${t.due_date}`,
        detail: `Period ${t.period_start} to ${t.period_end}. ${FILING_NEXT[reviewState(t)]}`,
        href: `/finance/tax/${t.id}`,
        severity: urgency === "overdue" ? "danger" : "info",
        when: t.due_date,
      });
    }
    return items;
  },
};

// ── Tax returns for the general manager ──────────────────────────────────────

/** Days before the due date at which an approval or a posting turns urgent. */
const DEADLINE_URGENT_DAYS = 3;
/** Days a final report with nothing to post may wait before it turns urgent. */
const REVIEW_URGENT_DAYS = 7;

export const taxReviews: AlertSource = {
  key: "tax-reviews",
  label: "Tax returns to approve and review",
  section: "finance",
  href: "/home/tax-reviews",
  requires: CAP.taxSignoff,
  async load(admin, { today }) {
    const tasks = await listReviewTasks(admin, { waitingOnly: true });
    return tasks.map((t): AlertItem => {
      const toApprove = reviewState(t) === "approval";
      const byMail = !!getFilingGuide(t.filing_key)?.mail;
      const byDueDate = toApprove || byMail;
      const period = `Period ${t.period_start} to ${t.period_end}.`;
      return {
        key: `tax-review:${t.id}`,
        title: `${toApprove ? "Approve" : byMail ? "Review and post" : "Review"}: ${filingLabel(t.filing_key)}`,
        detail: toApprove
          ? `${period} Nothing is submitted or paid until you approve it. Due ${t.due_date}.`
          : byMail
            ? `${period} Paid. Print and post the forms by ${t.due_date}, then sign off.`
            : `${period} Filed and paid. Read the final report and sign off.`,
        href: reviewPath(t.id),
        severity: byDueDate
          ? daysOld(t.due_date, today) >= -DEADLINE_URGENT_DAYS ? "danger" : "info"
          : agedSeverity(t.gm_handed_off_at, today, REVIEW_URGENT_DAYS),
        when: byDueDate ? t.due_date : isoDate(t.gm_handed_off_at),
      };
    });
  },
};

// ── Payroll to run in Gusto ──────────────────────────────────────────────────
// The app has no line into Gusto. What it does know is each pay period's own
// trail: locked or not, whether Gusto's payroll journal has been uploaded, and
// whether the bank payment has been matched to it. A period is finished when
// all three are true, so each missing one is the next thing to do.

/** How far back a finished-looking period is still chased. */
const PAYROLL_LOOKBACK_DAYS = 90;
/** Days after the due date before an unmatched bank payment is worth raising. */
const PAYROLL_MATCH_GRACE_DAYS = 5;

export const payrollGusto: AlertSource = {
  key: "payroll-gusto",
  label: "Payroll to run in Gusto",
  section: "finance",
  href: "/finance/payroll",
  requires: CAP.payrollManage,
  async load(admin, { today }) {
    const since = new Date(Date.parse(`${today}T00:00:00Z`) - PAYROLL_LOOKBACK_DAYS * 86_400_000).toISOString().slice(0, 10);
    const { data: periods, error } = await admin
      .from("pay_periods")
      .select("id, start_date, end_date, due_date, status")
      .gte("end_date", since)
      .order("start_date", { ascending: true });
    if (error) throw new Error(error.message);
    type Period = { id: string; start_date: string; end_date: string; due_date: string | null; status: "open" | "locked" };
    const rows = (periods ?? []) as Period[];
    if (rows.length === 0) return [];

    const ids = rows.map((p) => p.id);
    const [reports, matches] = await Promise.all([
      admin.from("payroll_gl_reports").select("pay_period_id").is("superseded_at", null).in("pay_period_id", ids),
      admin.from("payroll_period_expense_matches").select("pay_period_id").in("pay_period_id", ids),
    ]);
    if (reports.error) throw new Error(reports.error.message);
    if (matches.error) throw new Error(matches.error.message);
    const hasReport = new Set(((reports.data ?? []) as { pay_period_id: string }[]).map((r) => r.pay_period_id));
    const hasMatch = new Set(((matches.data ?? []) as { pay_period_id: string }[]).map((r) => r.pay_period_id));

    const items: AlertItem[] = [];
    for (const p of rows) {
      const label = periodLabel(p.start_date, p.end_date);
      const href = `/finance/payroll/${p.id}`;
      const due = p.due_date ? `Due ${shortDate(p.due_date)}. ` : "";
      const late = !!p.due_date && today >= p.due_date;

      if (p.status === "open") {
        if (today <= p.end_date) continue;
        items.push({
          key: `payroll-lock:${p.id}`,
          title: `Payroll for ${label} is ready to review and run`,
          detail: `${due}Check the hours and tips, lock the period, then run it in Gusto.`,
          href,
          severity: late ? "danger" : "info",
          when: p.due_date ?? p.end_date,
        });
      } else if (!hasReport.has(p.id)) {
        items.push({
          key: `payroll-report:${p.id}`,
          title: `Run payroll for ${label} in Gusto and upload its report`,
          detail: `${due}The period is locked. Once Gusto has run, upload the payroll journal here so the books carry what was actually paid.`,
          href,
          severity: late ? "danger" : "info",
          when: p.due_date ?? p.end_date,
        });
      } else if (!hasMatch.has(p.id) && p.due_date && daysSince(p.due_date, today) >= PAYROLL_MATCH_GRACE_DAYS) {
        items.push({
          key: `payroll-match:${p.id}`,
          title: `Payroll for ${label} is not matched to its bank payment`,
          detail: "Gusto's report is in, and no withdrawal has been matched to it. Match the payment so the two can be checked against each other.",
          href,
          severity: "info",
          when: p.due_date,
        });
      }
    }
    return items;
  },
};

function daysSince(iso: string, today: string): number {
  return Math.floor((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${iso.slice(0, 10)}T00:00:00Z`)) / 86_400_000);
}

// ── Open bills in Ramp ───────────────────────────────────────────────────────
// Bills Ramp reports as OPEN at the last sync, split by what they are waiting
// for. A bill PENDING approval needs a person; an approved one is only waiting
// for its payment date, and becomes somebody's problem once it has sat for a
// month. A bill stored before approval state was read is listed as unpaid
// until the next sync fills it in.

/** An approved bill still unpaid this long after its date is worth a look. */
const APPROVED_BILL_STALE_DAYS = 30;

export const rampOpenBills: AlertSource = {
  key: "ramp-open-bills",
  label: "Bills to approve or pay in Ramp",
  section: "finance",
  href: "/finance/transactions/review?view=bills",
  requires: CAP.financeTransactionsRead,
  async load(admin, { today }) {
    const { data, error } = await admin
      .from("expenses")
      .select("source_transaction_id, merchant_name, amount_cents, accounting_date, state, ramp_approval_status")
      .eq("ramp_object", "bill")
      .in("state", ["OPEN", "ARCHIVED"])
      .is("excluded_at", null)
      .order("accounting_date", { ascending: true })
      .limit(1000);
    if (error) throw new Error(error.message);
    type Row = { source_transaction_id: string; merchant_name: string | null; amount_cents: number; accounting_date: string | null; state: string; ramp_approval_status: string | null };

    // One bill is one row per line item (`<billId>:<line>`); the alert is per bill.
    const bills = new Map<string, { vendor: string; cents: number; date: string | null; archived: boolean; approval: string | null }>();
    for (const r of (data ?? []) as Row[]) {
      const id = r.source_transaction_id.split(":")[0];
      const bill = bills.get(id) ?? { vendor: r.merchant_name?.trim() || "A vendor", cents: 0, date: r.accounting_date, archived: r.state === "ARCHIVED", approval: r.ramp_approval_status };
      bill.cents += Math.abs(r.amount_cents);
      bills.set(id, bill);
    }

    const items: AlertItem[] = [];
    for (const [id, b] of bills) {
      const href = `/finance/transactions/expenses?q=${encodeURIComponent(b.vendor)}`;
      const dated = `Bill dated ${b.date ?? "an unknown date"}.`;
      if (b.archived) {
        items.push({
          key: `ramp-bill-archived:${id}`,
          title: `${b.vendor} — ${dollars(b.cents)} archived in Ramp but still counted here`,
          detail: `${dated} That month is closed, so it was left alone. If the bill was a duplicate, reopen the month and exclude it.`,
          href,
          severity: "danger",
          when: b.date,
        });
      } else if (b.approval === "APPROVED") {
        // Approved and inside its terms is Ramp doing its job, not a to-do.
        if (daysSince(b.date ?? today, today) < APPROVED_BILL_STALE_DAYS) continue;
        items.push({
          key: `ramp-bill-unpaid:${id}`,
          title: `${b.vendor} — ${dollars(b.cents)} approved and still unpaid`,
          detail: `${dated} Check its payment date in Ramp.`,
          href,
          severity: "info",
          when: b.date,
        });
      } else {
        items.push({
          key: `ramp-bill-approve:${id}`,
          title: `${b.vendor} — ${dollars(b.cents)} ${b.approval ? "waiting for approval" : "unpaid"}`,
          detail: `${dated} ${b.approval ? "Approve or reject it in Ramp." : "Approve it or schedule the payment in Ramp."}`,
          href,
          severity: agedSeverity(b.date, today, b.approval ? 7 : 30),
          when: b.date,
        });
      }
    }
    return items;
  },
};

// ── The Ramp import itself ───────────────────────────────────────────────────
// Everything above and most of the close reads what the last import stored. When
// it stops, those lists do not go empty, they go quietly out of date. So the
// import's own state is an alert, shown in the checklist steps that depend on it.

export const rampImport: AlertSource = {
  key: "ramp-import",
  label: "Ramp import",
  section: "finance",
  href: "/finance/transactions/bank-ledger",
  requires: CAP.financeTransactionsRead,
  async load(admin) {
    const { data, error } = await admin
      .from("cron_runs")
      .select("status, started_at, detail")
      .eq("job", "ramp-expenses-sync")
      .order("started_at", { ascending: false })
      .limit(60);
    if (error) throw new Error(error.message);
    return rampImportItems((data ?? []) as RampImportRun[]);
  },
};

// ── Ramp spending and QuickBooks ─────────────────────────────────────────────
// There was a source here listing Ramp transactions QuickBooks did not have.
// It is gone on purpose: QuickBooks gets each month as one uploaded journal
// (lib/finance/quickbooksClose.ts) and Ramp's own connection to it is taken to
// be off, so "not sent by Ramp" is the normal state of every transaction and
// no longer something to chase. Spend with no account still blocks the close,
// through the balance-close source above.

// ── Integrations that stopped working ────────────────────────────────────────

export const connections: AlertSource = {
  key: "connections",
  label: "Integrations needing attention",
  section: "finance",
  href: "/settings/finance/balance-sheet-accounts",
  requires: CAP.financeTransactionsManage,
  async load(admin) {
    const all = await listConnections(admin);
    return all
      .filter((c) => c.status === "needs_reauth" || c.status === "error")
      .map((c) => ({
        key: `connection:${c.id}`,
        title: c.status === "needs_reauth"
          ? `${c.label} (${c.provider}) needs to be reconnected`
          : `${c.label} (${c.provider}) failed its last read`,
        detail: c.status === "needs_reauth"
          ? "The connection expired. Automatic balances stop until it is reconnected."
          : (c.lastError ?? "It will retry on the next run."),
        href: "/settings/finance/balance-sheet-accounts",
        severity: "danger" as const,
        when: c.lastSyncedAt ? c.lastSyncedAt.slice(0, 10) : null,
      }));
  },
};

// ── Month closed here, not yet in QuickBooks ─────────────────────────────────
// A month closed in the app goes to QuickBooks as one uploaded journal. Until
// someone records that upload the two sets of books disagree, so the month
// stays on the list. Asserted by a person: the app has no QuickBooks feed.

export const quickbooksClose: AlertSource = {
  key: "quickbooks-close",
  label: "Months to close in QuickBooks",
  section: "finance",
  href: "/finance/period-close",
  requires: CAP.financeStatementsRead,
  async load(admin, { today }) {
    const [app, uploaded] = await Promise.all([
      admin.from("balance_period_closes").select("period_end, action, created_at"),
      loadUploadedPeriods(admin),
    ]);
    if (app.error) throw new Error(app.error.message);
    type Event = { period_end: string; action: "closed" | "reopened"; created_at: string };

    return quickbooksCloseDue((app.data ?? []) as Event[], uploaded, today).map((periodEnd) => ({
      key: `quickbooks-close:${periodEnd}`,
      title: `${formatPeriodLabel(periodEnd)} is closed here but not in QuickBooks`,
      detail: isStartingPeriod(periodEnd)
        ? "This is the starting month. Tell the app what QuickBooks holds (its trial balance), then import the starting entry. Steps 7 to 9."
        : "Prepare its journal, import it into QuickBooks, then record it. Steps 7 to 9.",
      href: `/finance/period-close/${periodEnd}`,
      severity: agedSeverity(periodEnd, today, 45),
      when: periodEnd,
    }));
  },
};

export const FINANCE_SOURCES: AlertSource[] = [payrollGusto, rampImport, rampOpenBills, balanceClose, quickbooksClose, taxFilings, taxReviews, connections];
