"use client";
// Steps 7 to 9 of the month-end close: the same month, closed in QuickBooks.
//
// QuickBooks gets the month one way only: a single journal entry prepared here
// from the closed figures and imported by hand. So these steps are short on
// purpose -- download the file, import it, say it is done -- and nothing in
// them asks the reader to decide an account or a number.

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { fetchJson } from "@/app/production/hooks/queries";
import { queryKeys } from "@/lib/query-keys";
import Banner from "@/app/components/ui/Banner";
import CloseStep from "./CloseStep";
import { formatPeriodLabel } from "../closeTasks";
import { BALANCING_ACCOUNT_NAME, type StoredJournal } from "@/lib/finance/quickbooksClose";

interface Response {
  periodEnd: string;
  byUpload: boolean;
  closedHere: boolean;
  journal: StoredJournal | null;
  /** An earlier month that has to be uploaded before this one, as its month-end date. */
  earlierMonthOwed: string | null;
}

const QUICKBOOKS_URL = "https://qbo.intuit.com/";

function dollars(cents: number): string {
  return (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
}

function fmtDay(iso: string): string {
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

export default function QuickbooksCloseSteps({
  periodEnd,
  closedHere,
  canManage,
}: {
  periodEnd: string;
  closedHere: boolean;
  canManage: boolean;
}) {
  const qc = useQueryClient();
  const label = formatPeriodLabel(periodEnd);
  const [busy, setBusy] = useState<"prepare" | "uploaded" | "void" | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The download is a plain link, so the page cannot know the file was saved;
  // this only remembers that the button was pressed in this visit.
  const [downloaded, setDownloaded] = useState(false);

  const { data, isLoading } = useQuery({
    // Keyed on the close state too: closing the month is what makes a journal exist.
    queryKey: queryKeys.finance.quickbooksClose(periodEnd, closedHere),
    queryFn: () => fetchJson<Response>(`/api/finance/quickbooks-close?periodEnd=${periodEnd}`),
  });

  const journal = data?.journal ?? null;
  const marked = journal?.status === "uploaded";
  const balancing = journal?.balancingCents ?? 0;
  const owed = data?.earlierMonthOwed ?? null;

  async function act(action: "prepare" | "uploaded" | "void") {
    setBusy(action);
    setError(null);
    try {
      const res = await fetch("/api/finance/quickbooks-close", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ periodEnd, action }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(typeof body.error === "string" ? body.error : "That did not go through. Try again.");
      }
      if (action === "prepare") setDownloaded(false);
      await Promise.all([
        qc.invalidateQueries({ queryKey: queryKeys.finance.quickbooksClose(periodEnd, closedHere) }),
        qc.invalidateQueries({ queryKey: queryKeys.home.all() }),
      ]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "That did not go through. Try again.");
    } finally {
      setBusy(null);
    }
  }

  const waiting = !closedHere;

  // Before the upload began the month went to QuickBooks through Ramp's sync.
  // Offering a journal for it would invite a double count, so say so and stop.
  if (data && !data.byUpload) {
    return (
      <CloseStep
        n={7}
        title="QuickBooks"
        status="review"
        statusLabel="Nothing to upload"
        how={
          <>
            {label} reached QuickBooks through Ramp&apos;s own sync, so there is no journal to upload for it. The
            upload starts with January 2027.
          </>
        }
      />
    );
  }

  return (
    <>
      {error && <Banner className="mt-2">{error}</Banner>}

      <CloseStep
        n={7}
        title="Prepare and download the QuickBooks journal"
        status={marked ? "done" : waiting || owed ? "review" : "todo"}
        statusLabel={marked ? undefined : waiting ? "After step 6" : owed ? "Not yet" : undefined}
        how={
          waiting ? (
            <>Once {label} is closed here, it becomes one journal entry for QuickBooks. Nothing to do yet.</>
          ) : (
            <>
              One journal entry brings QuickBooks up to where the books stand at the end of {label}: a line per
              account, including any correction made since the last upload. This file is the only thing that goes into
              QuickBooks for the month.
            </>
          )
        }
      >
        {closedHere && isLoading && <p className="text-2xs text-muted">Loading…</p>}
        {closedHere && owed && !journal && (
          <p className="rounded border border-accent-border/40 bg-accent-muted/20 px-3 py-2 text-xs text-accent-soft max-w-prose">
            {formatPeriodLabel(owed)} has not been uploaded yet. Entries go in order, so do that month first.
          </p>
        )}
        {closedHere && data && !journal && !owed && canManage && (
          <button type="button" className="btn-primary self-start" disabled={busy !== null} onClick={() => act("prepare")}>
            {busy === "prepare" ? "Preparing… this takes a minute" : "Prepare journal"}
          </button>
        )}
        {journal && (
          <>
            {balancing !== 0 && (
              <p className="rounded border border-accent-border/40 bg-accent-muted/20 px-3 py-2 text-xs text-accent-soft max-w-prose">
                The entry includes {dollars(Math.abs(balancing))} on an account named “{journal.lines.find((l) => l.kind === "balancing")?.account ?? BALANCING_ACCOUNT_NAME}”. That
                is the change in the balancing difference (step 5) since the last upload: money the app could not
                place. The account has to exist in QuickBooks before the import.
              </p>
            )}
            <div className="flex items-center gap-3 flex-wrap">
              <a
                href={`/api/finance/quickbooks-close?periodEnd=${periodEnd}&format=csv`}
                className={downloaded || marked ? "btn-secondary" : "btn-primary"}
                onClick={() => setDownloaded(true)}
              >
                Download journal (.csv)
              </a>
              {!marked && canManage && (
                <button type="button" className="btn-secondary" disabled={busy !== null} onClick={() => act("prepare")}>
                  {busy === "prepare" ? "Preparing…" : "Prepare again"}
                </button>
              )}
              <span className="text-2xs text-muted">
                {journal.lines.length} lines · debits and credits {dollars(journal.totalCents)} each · prepared {fmtDay(journal.preparedAt)}
              </span>
            </div>
            <details className="text-xs">
              <summary className="cursor-pointer text-muted hover:text-body w-fit">Show the {journal.lines.length} lines</summary>
              <div className="mt-2 overflow-x-auto">
                <table className="w-full max-w-2xl text-xs">
                  <thead>
                    <tr className="text-left text-muted">
                      <th className="py-1 pr-3 font-normal">Account</th>
                      <th className="py-1 px-3 font-normal text-right">Debit</th>
                      <th className="py-1 pl-3 font-normal text-right">Credit</th>
                    </tr>
                  </thead>
                  <tbody>
                    {journal.lines.map((l) => (
                      <tr key={`${l.kind}:${l.coaId ?? l.account}`} className="border-t border-line/40">
                        <td className="py-1 pr-3 text-body">
                          {l.accountNumber ? <span className="font-mono text-faint mr-2">{l.accountNumber}</span> : null}
                          {l.account.split(":").pop()}
                        </td>
                        <td className="py-1 px-3 text-right font-mono tabular-nums">{l.debitCents ? dollars(l.debitCents) : ""}</td>
                        <td className="py-1 pl-3 text-right font-mono tabular-nums">{l.creditCents ? dollars(l.creditCents) : ""}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          </>
        )}
      </CloseStep>

      <CloseStep
        n={8}
        title="Import it into QuickBooks"
        status={marked ? "done" : "review"}
        statusLabel={marked ? undefined : journal ? "In QuickBooks" : "After step 7"}
        how={
          <>
            In QuickBooks: gear icon → Import data → Journal entries, then choose the file from step 7. Check that the
            total QuickBooks shows matches{journal ? ` ${dollars(journal.totalCents)}` : " the total in step 7"} before
            you confirm.
          </>
        }
      >
        {journal && !marked && (
          <a href={QUICKBOOKS_URL} target="_blank" rel="noreferrer" className="btn-secondary self-start">
            Open QuickBooks ↗
          </a>
        )}
      </CloseStep>

      <CloseStep
        n={9}
        title={`Close ${label} in QuickBooks`}
        status={marked ? "done" : journal ? "todo" : "review"}
        statusLabel={marked ? "Closed" : journal ? undefined : "Not yet"}
        how={
          marked ? (
            <>{label} is recorded as uploaded and closed in QuickBooks.</>
          ) : (
            <>
              After the import, set QuickBooks&apos; closing date to the last day of {label} (gear icon → Account and
              settings → Advanced → Close the books), then record it here. Next month&apos;s journal is worked out
              from what you record, so only record it once the import has gone through.
            </>
          )
        }
      >
        <div className="flex items-center gap-3 flex-wrap">
          {canManage &&
            (marked ? (
              <button type="button" className="btn-secondary" disabled={busy !== null} onClick={() => act("void")}>
                {busy === "void" ? "Undoing…" : "Undo"}
              </button>
            ) : (
              <button type="button" className="btn-primary" disabled={busy !== null || !journal} onClick={() => act("uploaded")}>
                {busy === "uploaded" ? "Recording…" : "Imported and closed in QuickBooks"}
              </button>
            ))}
          {marked && journal?.uploadedAt && (
            <span className="text-2xs text-muted">
              Recorded by {journal.uploadedByEmail ?? "(removed user)"} on {fmtDay(journal.uploadedAt)}. Undo only if
              the entry was also deleted in QuickBooks.
            </span>
          )}
        </div>
      </CloseStep>
    </>
  );
}
