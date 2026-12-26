"use client";

/**
 * One return as the general manager sees it, twice: to approve before anything
 * is submitted, and as the final report afterwards, with what is left for them
 * to do. The figures are read-only throughout — a mistake goes back to the
 * finance controller, whose correction sends it here again.
 */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import PageHeader from "@/app/components/PageHeader";
import StickyHeader from "@/app/components/StickyHeader";
import BackLink from "@/app/components/ui/BackLink";
import Banner from "@/app/components/ui/Banner";
import Card from "@/app/components/ui/Card";
import { Field } from "@/app/components/ui/Modal";
import EntryList from "@/app/finance/tax/[taskId]/EntryList";
import { CopyButton, IdentityRows, type IdentityRow } from "@/app/finance/tax/[taskId]/FilingIdentity";
import { HowTo } from "@/app/finance/tax/[taskId]/FilingStep";
import FileUploader from "@/app/finance/tax/FileUploader";
import { fetchJson } from "@/app/production/hooks/queries";
import { CAP } from "@/lib/auth/capabilities";
import { usePermissions } from "@/lib/hooks/useUserRole";
import { queryKeys } from "@/lib/query-keys";
import type { GuideContext } from "@/lib/tax/filingGuide";
import { getFilingGuide } from "@/lib/tax/guides";
import { approvalStatement, approvalSteps, managerSteps, returnDate, reviewState, signOffProblems } from "@/lib/tax/managerReview";
import type { TaxReport } from "@/lib/tax/reviews";
import { todayLocalDate } from "@/lib/utils/datetime";
import { fmtCents, fmtDateLong, fmtDateTime } from "@/lib/utils/formatting";

export default function TaxReportView({ taskId }: { taskId: string }) {
  const { data: report, isLoading, error } = useQuery({
    queryKey: queryKeys.tax.report(taskId),
    queryFn: () => fetchJson<TaxReport>(`/api/tax/reports/${taskId}`),
  });

  return (
    <main className="px-4 sm:px-6">
      <StickyHeader divider>
        <BackLink href="/home/tax-reviews" label="Tax returns" />
        <PageHeader
          title={report?.label ?? "Tax return"}
          description={
            report
              ? `Period ${fmtDateLong(report.task.period_start)} – ${fmtDateLong(report.task.period_end)} · Due ${fmtDateLong(report.task.due_date)}`
              : undefined
          }
        />
      </StickyHeader>
      <div className="mt-4 pb-4 sm:pb-8 flex flex-col gap-4 max-w-3xl">
        {isLoading && <p className="text-sm text-muted">Loading…</p>}
        {error && <Banner tone="danger">{(error as Error).message}</Banner>}
        {report && <Report report={report} />}
      </div>
    </main>
  );
}

function Report({ report }: { report: TaxReport }) {
  const { task } = report;
  const guide = getFilingGuide(task.filing_key);
  const byMail = !!guide?.mail;
  const state = reviewState(task);
  const submitted = state === "report" || state === "done";
  const fields = task.worksheet?.fields ?? {};
  const amountDueCents = guide?.amountDueCents(fields) ?? null;
  const warnings = task.worksheet?.warnings ?? [];
  const ctx: GuideContext = {
    periodStart: task.period_start,
    periodEnd: task.period_end,
    dueDate: task.due_date,
    today: returnDate(task, guide, todayLocalDate()),
    identity: report.identity,
  };

  const summary: IdentityRow[] = [
    { label: "Amount due", value: amountDueCents != null ? fmtCents(amountDueCents) : "—" },
    ...(submitted ? submittedRows() : [{ label: "Prepared by", value: report.requestedBy ?? "—" }]),
    ...(task.gm_approved_at
      ? [{ label: "Approved by", value: `${report.approvedBy ?? "—"}, ${fmtDateTime(task.gm_approved_at)}` }]
      : []),
  ];

  function submittedRows(): IdentityRow[] {
    return [
    { label: "Amount paid", value: task.amount_paid_cents != null ? fmtCents(task.amount_paid_cents) : "—" },
    { label: guide?.reference.label ?? "Confirmation number", value: task.confirmation_number || "—" },
    { label: byMail ? "Prepared and paid on" : "Filed and paid on", value: task.submitted_on ? fmtDateLong(task.submitted_on) : "—" },
    { label: "Done by", value: report.completedBy ?? "—" },
    ];
  }

  return (
    <>
      {state === "done" ? (
        <Banner tone="success">
          Signed off{report.reviewedBy ? ` by ${report.reviewedBy}` : ""}
          {task.mailed_on ? `, posted ${fmtDateLong(task.mailed_on)}` : ""}. Nothing more to do.
        </Banner>
      ) : state === "approved" ? (
        <Banner tone="success">
          You approved this return. The finance controller is submitting and paying it, and will send you the final report.
        </Banner>
      ) : state === "approval" ? (
        <Banner tone="info">The finance controller has prepared this return. Nothing is submitted or paid until you approve it.</Banner>
      ) : (
        <Banner tone="info">
          {byMail
            ? "The finance controller filled this return in and paid it on your behalf. It still has to be posted, by you."
            : "The finance controller filed and paid this return on your behalf. It needs your review."}
        </Banner>
      )}

      {(state === "approval" || state === "report") && (
        <Card className="flex flex-col gap-3">
          <h3 className="text-sm font-semibold text-strong">What you need to do</h3>
          <HowTo steps={state === "approval" ? approvalSteps(guide) : managerSteps(guide, ctx)} />
        </Card>
      )}

      <Card className="flex flex-col gap-3">
        <h3 className="text-sm font-semibold text-strong">Summary</h3>
        <IdentityRows rows={summary} />
        {task.notes && (
          <div>
            <p className="text-xs text-faint">Note from the finance controller</p>
            <p className="text-sm text-body whitespace-pre-wrap">{task.notes}</p>
          </div>
        )}
        {warnings.length > 0 && (
          <Banner tone="info">
            <p className="font-medium mb-1">The figures came with these warnings, which the finance controller said were dealt with:</p>
            <ul className="list-disc pl-4 space-y-1">
              {warnings.map((w, i) => <li key={i}>{w}</li>)}
            </ul>
          </Banner>
        )}
      </Card>

      {(submitted || byMail) && <Card className="flex flex-col gap-3">
        <h3 className="text-sm font-semibold text-strong">{!submitted ? "Finished forms" : byMail ? "Finished forms and proof of payment" : "Proof of filing"}</h3>
        <FileUploader apiBase={`/api/tax/tasks/${task.id}/files`} queryKey={queryKeys.tax.taskFiles(task.id)} readOnly />
      </Card>}

      {guide && (
        <Card>
          <details open={state === "approval"}>
            <summary className="text-sm font-semibold text-strong cursor-pointer select-none">{submitted ? "Every figure that was submitted" : "Every figure that will be submitted"}</summary>
            <div className="mt-3">
              <EntryList groups={guide.entryGroups(fields, ctx)} />
            </div>
          </details>
        </Card>
      )}

      {state === "report" && guide?.mail && (
        <Card className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wide text-faint mb-1">In the envelope</p>
            <ul className="list-disc pl-5 text-sm text-body space-y-0.5">
              {guide.mail.enclose.map((item) => <li key={item}>{item}</li>)}
            </ul>
          </div>
          <div>
            <p className="text-xs font-semibold uppercase tracking-wide text-faint mb-1">Post to</p>
            <address className="not-italic text-sm text-strong mb-1">
              {guide.mail.addressLines.map((line) => <span key={line} className="block">{line}</span>)}
            </address>
            <CopyButton text={guide.mail.addressLines.join("\n")} />
          </div>
        </Card>
      )}

      {/* Keyed by version: a corrected report starts its sign-off afresh. */}
      {state === "approval" && (
        <Approve
          key={task.gm_approval_requested_at}
          report={report}
          amount={amountDueCents != null ? fmtCents(amountDueCents) : "the amount due"}
        />
      )}
      {state === "report" && <SignOff key={task.gm_handed_off_at} report={report} byMail={byMail} />}
    </>
  );
}

/** The digital signature: names what is agreed to, right above the button. */
function Approve({ report, amount }: { report: TaxReport; amount: string }) {
  const { task } = report;
  const qc = useQueryClient();
  const { can } = usePermissions();
  const approve = useMutation({
    mutationFn: () => postReport(`/api/tax/reports/${task.id}/approve`, { requested_at: task.gm_approval_requested_at }),
    onSuccess: (updated) => {
      qc.setQueryData(queryKeys.tax.report(task.id), updated);
      return qc.invalidateQueries({ queryKey: queryKeys.tax.all() });
    },
  });

  if (!can(CAP.taxSignoff)) {
    return <p className="text-sm text-secondary">Waiting for the general manager to approve this.</p>;
  }

  return (
    <Card className="flex flex-col gap-3">
      <h3 className="text-sm font-semibold text-strong">Approve</h3>
      {approve.error && <Banner tone="danger">{(approve.error as Error).message}</Banner>}
      <p className="text-sm text-body max-w-prose">{approvalStatement(amount)}</p>
      <div>
        <button type="button" className="btn-primary" onClick={() => approve.mutate()} disabled={approve.isPending}>
          {approve.isPending ? "Saving…" : "Approve"}
        </button>
      </div>
    </Card>
  );
}

async function postReport(url: string, payload: unknown): Promise<TaxReport> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(body?.error ?? `Request failed (${res.status})`);
  return body as TaxReport;
}

function SignOff({ report, byMail }: { report: TaxReport; byMail: boolean }) {
  const { task } = report;
  const qc = useQueryClient();
  const { can } = usePermissions();
  const [mailedOn, setMailedOn] = useState(task.mailed_on ?? "");
  const problems = signOffProblems({ mailed_on: mailedOn || null }, { byMail, today: todayLocalDate() });

  const signOff = useMutation({
    mutationFn: () =>
      postReport(`/api/tax/reports/${task.id}/sign-off`, {
        handed_off_at: task.gm_handed_off_at,
        mailed_on: mailedOn || null,
      }),
    onSuccess: (updated) => {
      qc.setQueryData(queryKeys.tax.report(task.id), updated);
      return qc.invalidateQueries({ queryKey: queryKeys.tax.all() });
    },
  });

  if (!can(CAP.taxSignoff)) {
    return <p className="text-sm text-secondary">Waiting for the general manager to sign this off.</p>;
  }

  return (
    <Card>
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (problems.length === 0 && !signOff.isPending) signOff.mutate();
        }}
      >
        <h3 className="text-sm font-semibold text-strong">Sign off</h3>
        {signOff.error && <Banner tone="danger">{(signOff.error as Error).message}</Banner>}
        {byMail && (
          <div className="max-w-xs">
            <Field label="Posted on" required>
              <input
                type="date"
                className="inp"
                value={mailedOn}
                max={todayLocalDate()}
                onChange={(e) => setMailedOn(e.target.value)}
              />
            </Field>
          </div>
        )}
        {problems.length > 0 && <p className="text-sm text-secondary">{problems.join(" ")}</p>}
        <div>
          <button type="submit" className="btn-primary" disabled={problems.length > 0 || signOff.isPending}>
            {signOff.isPending ? "Saving…" : byMail ? "Reviewed and posted" : "Reviewed — sign off"}
          </button>
        </div>
      </form>
    </Card>
  );
}
