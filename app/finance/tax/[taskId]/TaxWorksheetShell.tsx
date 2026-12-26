"use client";

/**
 * One filing, start to finish, as four numbered steps on one screen:
 *
 *   1. Check the figures — computed from source data the moment the task is
 *      opened, so nobody has to know there is a button for it.
 *   2. File it — where, with which login, and which box takes which number.
 *   3. Pay — the exact amount, in the form's own rounding, and how.
 *   4. Record it — the proof, the amount, the date. This completes the task.
 *
 * What each step SAYS comes from the filing's guide (`lib/tax/guides.ts`);
 * this component only lays the steps out. Steps 2-4 stay shut until step 1 is
 * sound (figures computed, any warning dealt with), and the completion route
 * re-checks all of it, so a filing cannot be marked done while incomplete.
 *
 * The party's full worksheet — the form replica, with its few manual inputs
 * (penalty, credits, adjustments) — is still here, behind a disclosure in
 * step 1: it is the working, not the instructions.
 *
 * Once `task.status === "completed"` everything is a read-only record: no
 * autosave, no recompute (the API refuses both as well), and step 5 shows
 * what was recorded.
 */
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import FinanceNav from "../../FinanceNav";
import PageHeader from "@/app/components/PageHeader";
import StickyHeader from "@/app/components/StickyHeader";
import BackLink from "@/app/components/ui/BackLink";
import Badge from "@/app/components/ui/Badge";
import Banner from "@/app/components/ui/Banner";
import { queryKeys } from "@/lib/query-keys";
import { fetchJson } from "@/app/production/hooks/queries";
import { fmtCents, fmtDateLong, fmtDateTime } from "@/lib/utils/formatting";
import { todayLocalDate } from "@/lib/utils/datetime";
import type { TaxTask, WorksheetData } from "@/lib/tax/types";
import type { GuideContext } from "@/lib/tax/filingGuide";
import { getFilingGuide } from "@/lib/tax/guides";
import { isLocked, returnDate, reviewPath, reviewState } from "@/lib/tax/managerReview";
import { useTaxPartiesQuery } from "../hooks/useTaxData";
import { getWorksheetModule } from "../parties/registry";
import ApprovalPanel from "./ApprovalPanel";
import CompletePanel from "./CompletePanel";
import EntryList from "./EntryList";
import FilingStep, { HowTo, type FilingStepStatus } from "./FilingStep";
import { CopyButton, IdentityRows, useFilingIdentity } from "./FilingIdentity";
import FileUploader from "../FileUploader";

const AUTOSAVE_DEBOUNCE_MS = 800;

type SaveState = "idle" | "saving" | "saved" | "error";

/** Whole days from `fromIso` to `toIso` (both YYYY-MM-DD); negative when `toIso` is earlier. */
function daysBetween(fromIso: string, toIso: string): number {
  return Math.round((Date.parse(`${toIso}T12:00:00Z`) - Date.parse(`${fromIso}T12:00:00Z`)) / 86_400_000);
}

async function postJson<T>(url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => null);
    throw new Error(err?.error ?? `Request failed (${res.status})`);
  }
  return res.json();
}

async function patchJson<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => null);
    throw new Error(err?.error ?? `Request failed (${res.status})`);
  }
  return res.json();
}

export default function TaxWorksheetShell({ taskId }: { taskId: string }) {
  const qc = useQueryClient();

  const taskQuery = useQuery({
    queryKey: queryKeys.tax.task(taskId),
    queryFn: () => fetchJson<TaxTask>(`/api/tax/tasks/${taskId}`),
  });
  const partiesQuery = useTaxPartiesQuery();
  const task = taskQuery.data;
  const party = partiesQuery.data?.find((p) => p.key === task?.filing_key);
  // Once a task is completed/submitted, its figures must be frozen — no
  // autosave PATCH, no recompute POST, no editable manual fields.
  const isCompleted = task?.status === "completed";

  // The same goes for one the general manager has, or has approved: what they
  // approve is what gets filed. Taking it back unlocks it.
  const locked = !!task && isLocked(task);

  const identity = useFilingIdentity(task, party);

  const [worksheet, setWorksheet] = useState<WorksheetData>({ fields: {} });
  // True while a local edit hasn't been confirmed saved yet — guards the
  // load-sync effect below from clobbering an in-progress edit with a stale
  // task refetch.
  const dirtyRef = useRef(false);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Autosave/recompute race guard: the debounced PATCH and the recompute
  // POST can both be in flight at once (e.g. a user edits a manual field,
  // scheduling a PATCH, then immediately clicks Recompute). If the PATCH's
  // response lands AFTER the recompute's, its success handler would call
  // `qc.setQueryData` with the PRE-recompute worksheet, re-firing the
  // load-sync effect below and silently overwriting the freshly recomputed
  // figures. `recomputeGenerationRef` is bumped once per completed
  // recompute; each autosave captures the generation in effect at the
  // moment its PATCH is issued and, when the response comes back, skips
  // applying it if a newer recompute has since completed (current
  // generation > captured generation) — so a recompute's result can never
  // be clobbered by an older in-flight autosave.
  const recomputeGenerationRef = useRef(0);
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [recomputing, setRecomputing] = useState(false);
  const [recomputeError, setRecomputeError] = useState<string | null>(null);
  // A manual edit that has not reached the server yet. Step 5 waits on it: the
  // completion route checks the payment against the SAVED figures.
  const [pendingSave, setPendingSave] = useState(false);
  // "I have dealt with the warnings" — reset whenever the figures are
  // recomputed, because the warnings it answered may no longer be the ones
  // on screen.
  const [warningsAcked, setWarningsAcked] = useState(false);
  const autoRefreshedRef = useRef(false);

  useEffect(() => {
    if (task && !dirtyRef.current) {
      setWorksheet(task.worksheet ?? { fields: {} });
    }
  }, [task]);

  // Flush any pending debounce timer on unmount so navigating away mid-edit
  // doesn't leave a dangling timer.
  useEffect(() => {
    return () => {
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    };
  }, []);

  // Warn before the tab closes/reloads while there's an unsaved edit —
  // otherwise a failed (or still-debouncing) autosave silently loses the
  // edit on navigation. Active whenever dirtyRef is true (pending or failed
  // save). Keyed on both `worksheet` (changes synchronously on every field
  // edit, the same tick dirtyRef flips true) and `saveState` (changes when
  // the save resolves/fails) so the listener attaches immediately on edit
  // and detaches immediately once a save succeeds, rather than waiting on
  // the debounce timer.
  useEffect(() => {
    if (!dirtyRef.current) return;
    function handleBeforeUnload(e: BeforeUnloadEvent) {
      e.preventDefault();
      e.returnValue = "";
    }
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [worksheet, saveState]);

  function scheduleAutosave(next: WorksheetData) {
    dirtyRef.current = true;
    setPendingSave(true);
    setSaveState("idle");
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(async () => {
      // Capture the recompute generation at the moment this PATCH is
      // actually issued (see recomputeGenerationRef comment above).
      const issuedGeneration = recomputeGenerationRef.current;
      setSaveState("saving");
      try {
        const saved = await patchJson<TaxTask>(`/api/tax/tasks/${taskId}`, { worksheet: next });
        if (recomputeGenerationRef.current !== issuedGeneration) {
          // A recompute completed while this autosave was in flight — its
          // response reflects the pre-recompute worksheet, which is now
          // stale. Drop it rather than clobbering the recomputed figures.
          return;
        }
        qc.setQueryData(queryKeys.tax.task(taskId), saved);
        dirtyRef.current = false;
        setPendingSave(false);
        setSaveState("saved");
      } catch {
        if (recomputeGenerationRef.current !== issuedGeneration) return;
        setSaveState("error");
      }
    }, AUTOSAVE_DEBOUNCE_MS);
  }

  function handleFieldsChange(nextFields: Record<string, number | string | null>) {
    if (locked) return;
    setWorksheet((cur) => {
      const next: WorksheetData = { ...cur, fields: nextFields };
      scheduleAutosave(next);
      return next;
    });
  }

  async function handleRecompute() {
    if (locked) return;
    setRecomputing(true);
    setRecomputeError(null);
    try {
      const merged = await postJson<WorksheetData>(`/api/tax/tasks/${taskId}/recompute`);
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      // Bump the generation so any autosave PATCH already in flight (issued
      // before this point) gets recognized as stale and skips applying its
      // response once it resolves.
      recomputeGenerationRef.current += 1;
      dirtyRef.current = false;
      setPendingSave(false);
      setWarningsAcked(false);
      setSaveState("idle");
      setWorksheet(merged);
      await qc.invalidateQueries({ queryKey: queryKeys.tax.task(taskId) });
    } catch (err) {
      setRecomputeError(err instanceof Error ? err.message : "The figures could not be refreshed.");
    } finally {
      setRecomputing(false);
    }
  }


  // Work the figures out as soon as an open task is on screen. A task is
  // created empty, and figures computed last week go stale without anyone
  // being told; refreshing on open removes both traps. Once per mount — the
  // Refresh button covers the rest. Manual entries survive (the party's
  // `mergeWorksheet` keeps them).
  const taskIsOpen = !!task && !locked;
  useEffect(() => {
    if (!taskIsOpen || autoRefreshedRef.current) return;
    autoRefreshedRef.current = true;
    void handleRecompute();
    // handleRecompute is recreated every render; the ref makes this run once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskIsOpen]);

  if (taskQuery.isLoading || partiesQuery.isLoading) {
    return (
      <main className="px-4 sm:px-6">
        <StickyHeader divider>
          <FinanceNav mobile />
          <BackLink href="/finance/tax?tab=open" label="Tax" />
        </StickyHeader>
        <p className="text-sm text-faint mt-4 pb-4 sm:pb-8">Loading…</p>
      </main>
    );
  }

  if (taskQuery.isError || !task) {
    return (
      <main className="px-4 sm:px-6">
        <StickyHeader divider>
          <FinanceNav mobile />
          <BackLink href="/finance/tax?tab=open" label="Tax" />
        </StickyHeader>
        <Banner tone="danger" className="mt-4 pb-4 sm:pb-8">
          {taskQuery.error instanceof Error ? taskQuery.error.message : "Task not found."}
        </Banner>
      </main>
    );
  }

  const guide = getFilingGuide(task.filing_key);
  const worksheetModule = party ? getWorksheetModule(party.worksheetComponent) : undefined;
  const computedAt = typeof worksheet.meta?.computedAt === "string" ? worksheet.meta.computedAt : undefined;
  const computed = !!computedAt;
  const warnings = worksheet.warnings ?? [];
  const today = todayLocalDate();

  // The guide's figure is the one to pay (it applies the form's rounding); the
  // worksheet's own total is only a fallback for a filing with no guide.
  const amountDueCents = !computed
    ? null
    : guide
      ? guide.amountDueCents(worksheet.fields)
      : (worksheetModule?.getTotalDueCents(worksheet.fields) ?? null);
  const amountLabel = amountDueCents != null ? fmtCents(amountDueCents) : "—";

  const ctx: GuideContext = {
    periodStart: task.period_start,
    periodEnd: task.period_end,
    dueDate: task.due_date,
    // On a filed return "today" is the day it was filed, so the record shows
    // the date that went on the form rather than the day someone looks at it.
    today: returnDate(task, guide, today),
    identity: identity.values,
  };

  const figuresSound = computed && !recomputing && !recomputeError && (warnings.length === 0 || warningsAcked || locked);
  const step1Status: FilingStepStatus = isCompleted
    ? "done"
    : recomputing
      ? "working"
      : figuresSound
        ? "done"
        : "attention";

  const daysLeft = daysBetween(today, task.due_date);
  // On a postal filing the saved link is where the PAYMENT is made — the
  // return itself has no portal — so it belongs to the Pay step, not step 2.
  // Posting is not a step here at all: the general manager does it.
  const byMail = guide?.method === "mail";
  const review = reviewState(task);
  // Submitting and paying wait for the approval; everything before it, for step 1.
  const prepareStatus: FilingStepStatus = locked ? "done" : figuresSound ? "todo" : "locked";
  const approvalStatus: FilingStepStatus = isCompleted || review === "approved" ? "done" : figuresSound ? "todo" : "locked";
  const submitStatus: FilingStepStatus = isCompleted ? "done" : review === "approved" ? "todo" : "locked";
  const NEEDS_APPROVAL = "Needs the general manager\u2019s approval";
  const filePortalUrl = guide?.method === "online" ? party?.filingUrl : null;
  const payPortal = guide?.pay.portal
    ? { name: guide.pay.portal.name, url: party?.filingUrl || guide.pay.portal.url }
    : null;

  // Step 2 for a paper return, step 3 for an online one.
  const editable = byMail ? !locked : !isCompleted;
  const fileStep = (n: number, title: string, status: FilingStepStatus) => (
    <FilingStep n={n} title={title} status={status} lockedLabel={byMail ? undefined : NEEDS_APPROVAL}>
      {!guide ? (
        <Banner tone="danger">No filing steps are set up for this filing. Tell an admin before going further.</Banner>
      ) : (
        <>
          {editable && <HowTo steps={guide.fileSteps(ctx)} />}

          {editable && guide.method === "online" && (
            filePortalUrl ? (
              <div>
                <a href={filePortalUrl} target="_blank" rel="noopener noreferrer" className="btn-primary inline-block">
                  Open {guide.portalName} ↗
                </a>
              </div>
            ) : (
              <Banner tone="info">
                No link is saved for {guide.portalName}. An admin can add it under Settings → Tax Filing.
              </Banner>
            )
          )}

          {editable && guide.method === "mail" && (
            <div>
              <p className="text-xs font-semibold uppercase tracking-wide text-faint mb-1">Forms to download</p>
              <FileUploader
                apiBase={`/api/tax/parties/${task.filing_key}/form-files`}
                queryKey={queryKeys.tax.formFiles(task.filing_key)}
                emptyText="No forms are saved. An admin can upload them under Settings → Tax Filing."
                readOnly
              />
            </div>
          )}

          {editable && identity.registrations.length > 0 && (
            <div>
              <p className="text-xs font-semibold uppercase tracking-wide text-faint mb-1">
                {guide.method === "mail" ? "Account numbers on the forms" : "You'll need these to sign in"}
              </p>
              <IdentityRows rows={identity.registrations} />
            </div>
          )}

          <EntryList groups={guide.entryGroups(worksheet.fields, ctx)} />

          {byMail && (
            <div>
              <p className="text-xs font-semibold uppercase tracking-wide text-faint mb-1">Finished forms</p>
              <FileUploader
                apiBase={`/api/tax/tasks/${taskId}/files`}
                queryKey={queryKeys.tax.taskFiles(taskId)}
                labelPlaceholder="e.g. Finished B-C-710"
                readOnly={locked}
              />
            </div>
          )}

          {editable && (identity.business.length > 0 || identity.representative.length > 0) && (
            <details className="border-t border-line/60 pt-3">
              <summary className="text-xs font-medium text-secondary cursor-pointer select-none">
                Business and contact details, if you are asked for them
              </summary>
              <div className="mt-3 flex flex-col gap-3">
                <IdentityRows rows={identity.business} />
                <IdentityRows rows={identity.representative} />
              </div>
            </details>
          )}
        </>
      )}
    </FilingStep>
  );

  return (
    <main className="px-4 sm:px-6">
      <StickyHeader divider>
        <FinanceNav mobile />
        <BackLink href="/finance/tax?tab=open" label="Tax" />
        <PageHeader
          title={party?.label ?? task.filing_key}
          description={`Period ${fmtDateLong(task.period_start)} – ${fmtDateLong(task.period_end)} · Due ${fmtDateLong(task.due_date)}`}
        />
      </StickyHeader>

      <div className="mt-4 pb-4 sm:pb-8 flex flex-col gap-4 max-w-5xl">
        {isCompleted ? (
          <Banner tone="success">
            {byMail ? "Prepared and paid" : "Filed"}
            {task.submitted_on ? ` ${fmtDateLong(task.submitted_on)}` : ""}.{" "}
            {review === "report"
              ? `Your part is done. The general manager still has to ${byMail ? "review and post it" : "review it"}.`
              : review === "done"
                ? `The general manager signed it off${task.mailed_on ? ` and posted it ${fmtDateLong(task.mailed_on)}` : ""}.`
                : "Nothing more to do — this page is the record of what was sent."}{" "}
            {review !== "none" && <Link href={reviewPath(task.id)} className="underline">See their report</Link>}
          </Banner>
        ) : (
          <div className="flex items-center gap-2 flex-wrap">
            <Badge tone={daysLeft < 0 ? "danger" : daysLeft <= 7 ? "info" : "neutral"}>
              {daysLeft < 0
                ? `Overdue by ${-daysLeft} day${daysLeft === -1 ? "" : "s"}`
                : daysLeft === 0
                  ? "Due today"
                  : `Due in ${daysLeft} day${daysLeft === 1 ? "" : "s"}`}
            </Badge>
            <p className="text-sm text-secondary">
              You are doing this on the general manager&rsquo;s behalf. Work down the five steps: they approve it before
              anything is submitted, and get a final report after.
            </p>
          </div>
        )}

        {/* ── 1. Check the figures ─────────────────────────────────────── */}
        <FilingStep n={1} title="Check the figures" status={step1Status}>
          <div className="flex items-end justify-between gap-4 flex-wrap">
            <div>
              <p className="text-xs text-faint">{isCompleted ? "Amount due on this return" : "Amount due"}</p>
              <p className="text-2xl font-semibold text-strong tabular-nums">{amountLabel}</p>
              <p className="text-xs text-faint">
                {recomputing
                  ? "Working out the figures from the sales and shipment records…"
                  : computedAt
                    ? `Worked out ${fmtDateTime(computedAt)} from the sales and shipment records.`
                    : "Not worked out yet."}
              </p>
            </div>
            {!locked && (
              <button className="btn-secondary" onClick={handleRecompute} disabled={recomputing}>
                {recomputing ? "Refreshing…" : "Refresh figures"}
              </button>
            )}
          </div>

          {recomputeError && (
            <Banner tone="danger">
              The figures could not be refreshed, so this filing is on hold: {recomputeError} Press Refresh figures to
              try again. If it keeps failing, tell an admin.
            </Banner>
          )}

          {warnings.length > 0 && (
            <Banner tone={isCompleted ? "info" : "danger"}>
              <p className="font-medium mb-1">
                {isCompleted ? "This return was filed with these warnings:" : "Don't file yet. The figures came with a warning:"}
              </p>
              <ul className="list-disc pl-4 space-y-1">
                {warnings.map((w, i) => (
                  <li key={i}>{w}</li>
                ))}
              </ul>
              {!locked && (
                <label className="flex items-start gap-2 mt-2 cursor-pointer">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={warningsAcked}
                    onChange={(e) => setWarningsAcked(e.target.checked)}
                  />
                  <span>
                    I have dealt with each of these and the figures are right to file. (Not sure what a warning means?
                    Stop and ask an admin.)
                  </span>
                </label>
              )}
            </Banner>
          )}

          <details className="border-t border-line/60 pt-3">
            <summary className="text-xs font-medium text-secondary cursor-pointer select-none">
              {isCompleted
                ? "See the full worksheet"
                : "See how this was worked out, or add something unusual (penalty, credit, adjustment)"}
            </summary>
            <div className="mt-3">
              {!locked && (
                <div className="mb-2">
                  <SaveStatus state={saveState} />
                </div>
              )}
              {worksheetModule ? (
                <worksheetModule.Worksheet
                  fields={worksheet.fields}
                  computedAt={computedAt}
                  onFieldsChange={handleFieldsChange}
                  readOnly={locked}
                />
              ) : (
                <p className="text-sm text-faint">No worksheet is set up for &ldquo;{task.filing_key}&rdquo;.</p>
              )}
            </div>
          </details>
        </FilingStep>

        {/* Paper is filled in before the approval, a portal after it. */}
        {byMail && fileStep(2, "Prepare the forms", prepareStatus)}

        <FilingStep n={byMail ? 3 : 2} title="Get the general manager's approval" status={approvalStatus}>
          <ApprovalPanel
            task={task}
            guide={guide}
            computed={computed}
            warningCount={warnings.length}
            warningsAcknowledged={warningsAcked}
            savingFigures={pendingSave}
          />
        </FilingStep>

        {!byMail && fileStep(3, "File it", submitStatus)}

        {/* ── 4. Pay ───────────────────────────────────────────────────── */}
        <FilingStep n={4} title={byMail ? "Pay online" : "Pay"} status={submitStatus} lockedLabel={NEEDS_APPROVAL}>
          {isCompleted ? (
            <p className="text-sm text-body">
              Paid {task.amount_paid_cents != null ? fmtCents(task.amount_paid_cents) : "—"}
              {amountDueCents != null && task.amount_paid_cents !== amountDueCents ? ` (${amountLabel} was due)` : ""}.
            </p>
          ) : amountDueCents === 0 ? (
            <p className="text-sm text-body">
              Nothing to pay this period. The return still has to be filed — carry on to step 5{byMail ? "" : " once it is"}.
            </p>
          ) : (
            guide && (
              <>
                <div>
                  <p className="text-xs text-faint">Pay exactly</p>
                  <p className="text-2xl font-semibold text-strong tabular-nums flex items-center gap-2">
                    {amountLabel}
                    {amountDueCents != null && <CopyButton text={(amountDueCents / 100).toFixed(2)} />}
                  </p>
                </div>
                <HowTo steps={guide.pay.steps(amountLabel, ctx)} />
                {payPortal && (
                  <div>
                    <a href={payPortal.url} target="_blank" rel="noopener noreferrer" className="btn-primary inline-block">
                      Open {payPortal.name} ↗
                    </a>
                  </div>
                )}
                {guide.pay.needsBankAccount && identity.bank.length > 0 && (
                  <div>
                    <p className="text-xs font-semibold uppercase tracking-wide text-faint mb-1">Bank account to pay from</p>
                    <IdentityRows rows={identity.bank} />
                  </div>
                )}
              </>
            )
          )}
        </FilingStep>

        {/* ── 5. Record it and hand over ───────────────────────────────────────── */}
        <FilingStep n={5} title="Record it and send the final report" status={submitStatus} lockedLabel={NEEDS_APPROVAL}>
          <div id="complete-panel">
            <CompletePanel
              taskId={taskId}
              task={task}
              guide={guide}
              amountDueCents={amountDueCents}
              computed={computed}
              warningCount={warnings.length}
              warningsAcknowledged={warningsAcked || locked}
              savingFigures={pendingSave}
            />
          </div>
        </FilingStep>
      </div>
    </main>
  );
}

function SaveStatus({ state }: { state: SaveState }) {
  const label = { idle: "", saving: "Saving…", saved: "Saved", error: "Autosave failed — will retry on next edit" }[state];
  if (!label) return <span />;
  return <span className={`text-xs ${state === "error" ? "text-danger" : "text-faint"}`}>{label}</span>;
}
