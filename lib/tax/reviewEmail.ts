/**
 * The emails around the general manager's approval and final report. Pure
 * renderers: lib/tax/reviews.ts owns who gets them and the sending.
 */
import { env, APP_URL_FALLBACK } from "@/lib/env";
import type { FilingGuide } from "./filingGuide";
import { monthYear, usDate } from "./filingGuide";
import { approvalSteps, managerSteps, reviewPath, reviewState } from "./managerReview";
import type { TaxReport } from "./reviews";

export interface RenderedEmail { subject: string; html: string }

function escape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function usd(cents: number | null | undefined): string {
  return cents == null ? "—" : (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
}

function page(title: string, intro: string, rows: [string, string][], steps: string[], path: string): string {
  const base = env.appUrl();
  const link =
    base !== APP_URL_FALLBACK
      ? `<p><a href="${base}${path}">Open it in the app</a></p>`
      : "<p>Open the app: it is on your Home page.</p>";
  const table = rows
    .map(([k, v]) => `<tr><td style="color:#71717a;padding:2px 16px 2px 0;vertical-align:top">${escape(k)}</td><td>${escape(v)}</td></tr>`)
    .join("");
  return `
    <div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;font-size:14px;line-height:1.5;color:#18181b;max-width:640px">
      <h1 style="font-size:18px;margin:0 0 8px">${escape(title)}</h1>
      <p>${escape(intro)}</p>
      <table style="border-collapse:collapse">${table}</table>
      <h2 style="font-size:14px;margin:16px 0 4px">What you need to do</h2>
      <ol style="margin:0;padding-left:20px">${steps.map((s) => `<li>${escape(s)}</li>`).join("")}</ol>
      ${link}
    </div>`.trim();
}

/** To the general manager: a return to approve, or the final report on one. */
export function renderReviewEmail(report: TaxReport, guide: FilingGuide | undefined): RenderedEmail {
  const { task, label } = report;
  const when: [string, string][] = [
    ["Period", `${usDate(task.period_start)} to ${usDate(task.period_end)}`],
    ["Due", usDate(task.due_date)],
  ];
  const month = monthYear(task.period_end);

  if (reviewState(task) === "approval") {
    return {
      subject: `Tax: ${label}, ${month} — needs your approval`,
      html: page(
        label,
        "The finance controller has prepared this return. It needs your approval before it is submitted and paid.",
        [...when, ["Amount due", usd(guide?.amountDueCents(task.worksheet?.fields ?? {}))], ["Prepared by", report.requestedBy ?? "—"]],
        approvalSteps(guide),
        reviewPath(task.id),
      ),
    };
  }

  const action = guide?.mail ? "review and post" : "review";
  const steps = managerSteps(guide, {
    periodStart: task.period_start,
    periodEnd: task.period_end,
    dueDate: task.due_date,
    today: task.submitted_on ?? task.period_end,
    identity: report.identity,
  });
  return {
    subject: `Tax: ${label}, ${month} — ready for you to ${action}`,
    html: page(
      label,
      `The finance controller has finished this return on your behalf. It is ready for you to ${action}.`,
      [
        ...when,
        ["Amount paid", usd(task.amount_paid_cents)],
        [guide?.reference.label ?? "Confirmation number", task.confirmation_number ?? "—"],
        [guide?.mail ? "Paid on" : "Filed on", task.submitted_on ? usDate(task.submitted_on) : "—"],
        ["Done by", report.completedBy ?? "—"],
        ...(task.notes ? ([["Note", task.notes]] as [string, string][]) : []),
      ],
      steps,
      reviewPath(task.id),
    ),
  };
}

/** To the finance controller who asked: approved, carry on. */
export function renderApprovedEmail(report: TaxReport, guide: FilingGuide | undefined): RenderedEmail {
  const { task, label } = report;
  return {
    subject: `Tax: ${label}, ${monthYear(task.period_end)} — approved, ready to ${guide?.mail ? "pay" : "submit"}`,
    html: page(
      label,
      "The general manager approved this return.",
      [
        ["Approved by", report.approvedBy ?? "—"],
        ["Amount due", usd(guide?.amountDueCents(task.worksheet?.fields ?? {}))],
        ["Due", usDate(task.due_date)],
      ],
      [guide?.mail ? "Pay it, then record it." : "Submit it and pay it, then record it."],
      `/finance/tax/${task.id}`,
    ),
  };
}
