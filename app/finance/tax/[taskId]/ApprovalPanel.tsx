"use client";

/**
 * The finance controller's side of the approval: send the return to the
 * general manager, see where it stands, or take it back to change something.
 */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Banner from "@/app/components/ui/Banner";
import ConfirmDialog from "@/app/components/ui/ConfirmDialog";
import { fetchJson } from "@/app/production/hooks/queries";
import { queryKeys } from "@/lib/query-keys";
import type { FilingGuide } from "@/lib/tax/filingGuide";
import { approvalRequestProblems, formsNeeded, reviewState } from "@/lib/tax/managerReview";
import type { TaxTask, TaxTaskFile } from "@/lib/tax/types";
import { fmtDateTime } from "@/lib/utils/formatting";

export default function ApprovalPanel({
  task,
  guide,
  computed,
  warningCount,
  warningsAcknowledged,
  savingFigures,
}: {
  task: TaxTask;
  guide: FilingGuide | undefined;
  computed: boolean;
  warningCount: number;
  warningsAcknowledged: boolean;
  /** A manual figure edit is still on its way to the server. */
  savingFigures: boolean;
}) {
  const qc = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const state = reviewState(task);
  // Same cache entry the uploader in step 2 fills.
  const { data: files } = useQuery({
    queryKey: queryKeys.tax.taskFiles(task.id),
    queryFn: () => fetchJson<TaxTaskFile[]>(`/api/tax/tasks/${task.id}/files`),
  });

  const change = useMutation({
    mutationFn: async (method: "POST" | "DELETE") => {
      const res = await fetch(`/api/tax/tasks/${task.id}/approval`, {
        method,
        headers: { "Content-Type": "application/json" },
        body: method === "POST" ? JSON.stringify({ warnings_acknowledged: warningsAcknowledged }) : undefined,
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) throw new Error(body?.error ?? `Request failed (${res.status})`);
      return body as TaxTask;
    },
    onSuccess: (updated) => {
      qc.setQueryData(queryKeys.tax.task(task.id), updated);
      return qc.invalidateQueries({ queryKey: queryKeys.tax.all() });
    },
    onSettled: () => setConfirming(false),
  });
  const error = change.error && <Banner tone="danger">{(change.error as Error).message}</Banner>;

  if (task.status === "completed") {
    return (
      <p className="text-sm text-body">
        {task.gm_approved_at ? `Approved ${fmtDateTime(task.gm_approved_at)}.` : "Filed before approvals were recorded here."}
      </p>
    );
  }

  if (state === "approval" || state === "approved") {
    return (
      <>
        {error}
        <Banner tone={state === "approved" ? "success" : "info"}>
          {state === "approved"
            ? `Approved ${fmtDateTime(task.gm_approved_at!)}. Carry on with the next step.`
            : `Sent ${fmtDateTime(task.gm_approval_requested_at!)}. Waiting for the general manager. Don't submit or pay anything until they approve it.`}
        </Banner>
        <div>
          <button type="button" className="btn-secondary" onClick={() => setConfirming(true)} disabled={change.isPending}>
            Take it back to change something
          </button>
        </div>
        {confirming && (
          <ConfirmDialog
            title="Take this return back?"
            message={
              state === "approved"
                ? "This discards the general manager's approval. Don't do it if you have already submitted or paid. They will have to approve it again."
                : "The figures unlock, and you will have to send it for approval again."
            }
            confirmLabel="Take it back"
            busy={change.isPending}
            onConfirm={() => change.mutate("DELETE")}
            onCancel={() => setConfirming(false)}
          />
        )}
      </>
    );
  }

  const problems = approvalRequestProblems({
    computed,
    warningCount,
    warningsAcknowledged,
    filesAttached: files?.length ?? 0,
    formsNeeded: formsNeeded(guide),
  });
  return (
    <>
      {error}
      <p className="text-sm text-body max-w-prose">
        The general manager reads the figures{guide?.mail ? " and the finished forms" : ""} and approves them in the app. That
        is their signature. Sending it locks the figures, so finish any changes first.
      </p>
      {problems.length > 0 && (
        <ul className="list-disc pl-5 space-y-0.5 text-sm text-secondary">
          {problems.map((p) => <li key={p}>{p}</li>)}
        </ul>
      )}
      <div>
        <button
          type="button"
          className="btn-primary"
          onClick={() => change.mutate("POST")}
          disabled={change.isPending || savingFigures || problems.length > 0}
        >
          {change.isPending ? "Sending…" : savingFigures ? "Saving figures…" : "Send for approval"}
        </button>
      </div>
    </>
  );
}
