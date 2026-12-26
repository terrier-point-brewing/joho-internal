"use client";

/**
 * Step 5 of a filing: record the proof, the amount paid and the date. Saving
 * this completes the task and sends it to the general manager to review —
 * there is no separate "mark done".
 *
 * The amount is pre-filled with what was due and the date with today, so the
 * usual case is: paste the confirmation number, attach the receipt, Finish.
 * Whatever still stands in the way is listed in words under the button
 * (`completionProblems`, the same function the completion route enforces), so
 * a disabled button never has to be puzzled out.
 *
 * A completed task shows what was recorded, read-only; Edit lets a mistake in
 * the record be corrected, and goes through the same route.
 */
import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import Banner from "@/app/components/ui/Banner";
import { Field } from "@/app/components/ui/Modal";
import { queryKeys } from "@/lib/query-keys";
import { fmtCents, fmtDateLong } from "@/lib/utils/formatting";
import { todayLocalDate } from "@/lib/utils/datetime";
import { centsToDollarString } from "@/lib/tax/ncDorWorksheetMath";
import { fetchJson } from "@/app/production/hooks/queries";
import type { TaxTask, TaxTaskFile } from "@/lib/tax/types";
import type { FilingGuide } from "@/lib/tax/filingGuide";
import { completionProblems, filesNeeded, toCompletionInput, type CompleteFormState } from "@/lib/tax/completeForm";
import FileUploader from "../FileUploader";

/** `amountPaidInput: null` means "not touched" — the box then follows the amount due. */
type FormState = Omit<CompleteFormState, "amountPaidInput"> & { amountPaidInput: string | null };

function formStateForTask(task: TaxTask): FormState {
  return {
    confirmationNumber: task.confirmation_number ?? "",
    amountPaidInput: task.amount_paid_cents != null ? centsToDollarString(task.amount_paid_cents) : null,
    submittedOn: task.submitted_on ?? todayLocalDate(),
    notes: task.notes ?? "",
  };
}

export default function CompletePanel({
  taskId,
  task,
  guide,
  amountDueCents,
  computed,
  warningCount,
  warningsAcknowledged,
  savingFigures,
}: {
  taskId: string;
  task: TaxTask;
  guide: FilingGuide | undefined;
  /** The guide's amount due, or `null` before the figures exist. */
  amountDueCents: number | null;
  computed: boolean;
  warningCount: number;
  warningsAcknowledged: boolean;
  /** A manual figure edit is still on its way to the server. */
  savingFigures: boolean;
}) {
  const qc = useQueryClient();
  const isCompleted = task.status === "completed";
  const byMail = !!guide?.mail;
  // Same cache entry the uploader below fills, so an upload clears its problem at once.
  const { data: files } = useQuery({
    queryKey: queryKeys.tax.taskFiles(taskId),
    queryFn: () => fetchJson<TaxTaskFile[]>(`/api/tax/tasks/${taskId}/files`),
  });
  const dateLabel = byMail ? "Paid on" : "Filed on";
  const referenceLabel = guide?.reference.label ?? "Confirmation number";

  const [form, setForm] = useState<FormState>(() => formStateForTask(task));
  const [editing, setEditing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function startEditing() {
    setForm(formStateForTask(task));
    setError(null);
    setEditing(true);
  }

  function cancelEditing() {
    setForm(formStateForTask(task));
    setError(null);
    setEditing(false);
  }

  if (isCompleted && !editing) {
    return (
      <div className="flex flex-col gap-4">
        <div className="flex items-start justify-between gap-3">
          <dl className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-2 text-sm flex-1">
            <div>
              <dt className="text-xs text-faint">{referenceLabel}</dt>
              <dd className="text-body truncate">{task.confirmation_number || "—"}</dd>
            </div>
            <div>
              <dt className="text-xs text-faint">Amount paid</dt>
              <dd className="text-body tabular-nums">
                {task.amount_paid_cents != null ? fmtCents(task.amount_paid_cents) : "—"}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-faint">{dateLabel}</dt>
              <dd className="text-body">{task.submitted_on ? fmtDateLong(task.submitted_on) : "—"}</dd>
            </div>
          </dl>
          <button type="button" className="btn-secondary" onClick={startEditing}>
            Correct this record
          </button>
        </div>
        {task.notes && <p className="text-sm text-body whitespace-pre-wrap">{task.notes}</p>}
        <div className="border-t border-line pt-4">
          <p className="text-xs font-semibold uppercase tracking-wide text-faint mb-2">Proof</p>
          <FileUploader apiBase={`/api/tax/tasks/${taskId}/files`} queryKey={queryKeys.tax.taskFiles(taskId)} readOnly />
        </div>
      </div>
    );
  }

  // Untouched, the amount box shows what is due — and keeps following it if a
  // refresh changes the figure while this form is open.
  const amountText = form.amountPaidInput ?? (amountDueCents != null ? centsToDollarString(amountDueCents) : "");
  const filled: CompleteFormState = { ...form, amountPaidInput: amountText };
  const input = toCompletionInput(filled, warningsAcknowledged);
  const problems = completionProblems(input, {
    isOpen: !isCompleted,
    approved: task.gm_approved_at != null,
    computed,
    warningCount,
    amountDueCents,
    today: todayLocalDate(),
    referenceLabel,
    filesAttached: files?.length ?? 0,
    filesNeeded: filesNeeded(guide, amountDueCents),
    byMail,
  });
  const amountDiffers =
    input.amount_paid_cents != null && amountDueCents != null && input.amount_paid_cents !== amountDueCents;

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (problems.length > 0 || savingFigures) return;

    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch(`/api/tax/tasks/${taskId}/complete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.error ?? `Request failed (${res.status})`);
      }
      const updated = await res.json();
      qc.setQueryData(queryKeys.tax.task(taskId), updated);
      await qc.invalidateQueries({ queryKey: queryKeys.tax.all() });
      setEditing(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "This filing could not be recorded.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-4">
      {!isCompleted && (
        <p className="text-sm text-body max-w-prose">
          Do this straight after paying, while the confirmation is still on screen. Finishing here is the end of your
          part: the general manager gets a report of what was submitted{byMail ? ", and posts the forms" : ""}.
        </p>
      )}
      {error && <Banner tone="danger">{error}</Banner>}

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <Field label={referenceLabel} required>
          <input
            type="text"
            className="inp"
            value={form.confirmationNumber}
            onChange={(e) => setForm((f) => ({ ...f, confirmationNumber: e.target.value }))}
          />
          {guide && <p className="text-xs text-faint mt-1">{guide.reference.hint}</p>}
        </Field>
        <Field label="Amount paid ($)" required>
          <input
            type="text"
            inputMode="decimal"
            className="inp"
            value={amountText}
            onChange={(e) => setForm((f) => ({ ...f, amountPaidInput: e.target.value }))}
          />
          <p className="text-xs text-faint mt-1">
            {amountDueCents != null ? `${fmtCents(amountDueCents)} was due. Change this only if you paid something else.` : "What actually left the bank."}
          </p>
        </Field>
        <Field label={dateLabel} required>
          <input
            type="date"
            className="inp"
            value={form.submittedOn}
            max={todayLocalDate()}
            onChange={(e) => setForm((f) => ({ ...f, submittedOn: e.target.value }))}
          />
        </Field>
      </div>

      <Field
        label={amountDiffers ? "Why is the amount different?" : "Note"}
        required={amountDiffers}
        hint={amountDiffers ? undefined : "optional"}
      >
        <textarea
          className="inp resize-none"
          rows={2}
          value={form.notes}
          onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))}
        />
      </Field>

      <div className="border-t border-line pt-4">
        <p className="text-xs font-semibold uppercase tracking-wide text-faint mb-1">Proof</p>
        <p className="text-xs text-faint mb-2">
          {byMail
            ? "Attach the payment confirmation. The approved forms are already here: the general manager prints them from this list."
            : "Attach the confirmation page or receipt (PDF or photo). The general manager reviews it."}
        </p>
        <FileUploader apiBase={`/api/tax/tasks/${taskId}/files`} queryKey={queryKeys.tax.taskFiles(taskId)} />
      </div>

      <div className="flex flex-col gap-2 pt-3 border-t border-line">
        {problems.length > 0 && (
          <div className="text-sm text-secondary">
            <p className="font-medium">Still needed before this can be finished:</p>
            <ul className="list-disc pl-5 space-y-0.5">
              {problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          </div>
        )}
        {isCompleted && task.gm_handed_off_at && (
          <p className="text-xs text-faint">Saving sends it to the general manager to review again.</p>
        )}
        <div className="flex justify-end gap-2">
          {isCompleted && (
            <button type="button" className="btn-secondary" onClick={cancelEditing} disabled={submitting}>
              Cancel
            </button>
          )}
          <button type="submit" className="btn-primary" disabled={submitting || savingFigures || problems.length > 0}>
            {submitting ? "Saving…" : savingFigures ? "Saving figures…" : isCompleted ? "Save correction" : "Finish and send to general manager"}
          </button>
        </div>
      </div>
    </form>
  );
}
