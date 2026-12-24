"use client";
// Steps 7 to 9 of the month-end close: the same month, closed in QuickBooks.
//
// QuickBooks gets the month one way only: a single journal entry prepared here
// from the closed figures and imported by hand. So these steps are short on
// purpose -- download the file, import it, say it is done -- and nothing in
// them asks the reader to decide an account or a number.
//
// The starting month (December 2026) has one step more, once: upload the trial
// balance QuickBooks exports, so the first entry is measured from what
// QuickBooks really holds and not from what the app assumes it holds.

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { fetchJson } from "@/app/production/hooks/queries";
import { refreshHomeAlertsSoon } from "@/app/home/homeAlertsRefresh";
import { queryKeys } from "@/lib/query-keys";
import Banner from "@/app/components/ui/Banner";
import ConfirmDialog from "@/app/components/ui/ConfirmDialog";
import Popover from "@/app/components/ui/Popover";
import CloseStep from "./CloseStep";
import { formatPeriodLabel } from "../closeTasks";
import { BALANCING_ACCOUNT_NAME, CLOSE_CUSTOMER_NAME, CLOSE_VENDOR_NAME, type StoredJournal } from "@/lib/finance/quickbooksClose";

interface TrialBalanceSummary {
  fileName: string | null;
  /** Recorded as reset and holding nothing, rather than read from a file. */
  empty: boolean;
  uploadedAt: string;
  accounts: number;
  totalCents: number;
  /** Accounts QuickBooks has and the app's chart does not; the starting entry empties them. */
  quickbooksOnly: { name: string; debitCents: number; creditCents: number }[];
}

interface Response {
  periodEnd: string;
  byUpload: boolean;
  /** The one month whose entry is measured against QuickBooks' own trial balance. */
  starting: boolean;
  trialBalance: TrialBalanceSummary | null;
  closedHere: boolean;
  journal: StoredJournal | null;
  /** An earlier month that has to be uploaded before this one, as its month-end date. */
  earlierMonthOwed: string | null;
}

type Action = "prepare" | "uploaded" | "void" | "trial-balance" | "empty-start";

const QUICKBOOKS_URL = "https://qbo.intuit.com/";

function dollars(cents: number): string {
  return (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
}

function fmtDay(iso: string): string {
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

/**
 * What to do when QuickBooks refuses the file. QuickBooks imports all of a
 * journal or none of it, so a failed import leaves nothing behind and the fix
 * is always: correct the cause, then import the same file again.
 */
function ImportTroubleshooting() {
  return (
    <div className="flex flex-col gap-2">
      <p>
        QuickBooks takes the whole entry or none of it. Nothing was recorded, so fix the cause below and import again.
      </p>
      <p>
        <span className="text-strong">“Line Account invalid”.</span> QuickBooks lists accounts it cannot find. For each
        one, open its Chart of Accounts and check, most likely first:
      </p>
      <ul className="list-disc pl-4 flex flex-col gap-1">
        <li>The account does not exist in QuickBooks yet. Create it with the same number, name and parent as in Settings → Chart of Accounts here.</li>
        <li>Its number, name or parent differs from the app’s. Make the two match, in whichever is wrong.</li>
        <li>It is marked inactive in QuickBooks. Make it active.</li>
        <li>Every account is listed. Account numbers are switched off: turn them on under gear icon → Account and settings → Advanced → Chart of accounts.</li>
      </ul>
      <p>
        If you changed anything in the app, download the file again in the step above before importing.
      </p>
      <p>
        <span className="text-strong">A name is missing.</span> Add the customer “{CLOSE_CUSTOMER_NAME}” and the vendor
        “{CLOSE_VENDOR_NAME}” in QuickBooks.
      </p>
      <p>
        <span className="text-strong">The date is refused.</span> The month is already closed in QuickBooks. Move its
        closing date back, import, then set it again.
      </p>
      <p>
        <span className="text-strong">“Journal No already exists”.</span> This entry is already in QuickBooks. Do not
        import it twice.
      </p>
    </div>
  );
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
  const [busy, setBusy] = useState<Action | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The download is a plain link, so the page cannot know the file was saved;
  // this only remembers that the button was pressed in this visit.
  const [downloaded, setDownloaded] = useState(false);
  const [confirmingEmpty, setConfirmingEmpty] = useState(false);

  const { data, isLoading } = useQuery({
    // Keyed on the close state too: closing the month is what makes a journal exist.
    queryKey: queryKeys.finance.quickbooksClose(periodEnd, closedHere),
    queryFn: () => fetchJson<Response>(`/api/finance/quickbooks-close?periodEnd=${periodEnd}`),
  });

  const journal = data?.journal ?? null;
  const marked = journal?.status === "uploaded";
  const balancing = journal?.balancingCents ?? 0;
  const owed = data?.earlierMonthOwed ?? null;

  async function act(action: Action, extra: { csv?: string; fileName?: string } = {}) {
    setBusy(action);
    setError(null);
    try {
      const res = await fetch("/api/finance/quickbooks-close", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ periodEnd, action, ...extra }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(typeof body.error === "string" ? body.error : "That did not go through. Try again.");
      }
      if (action === "prepare" || action === "trial-balance" || action === "empty-start") setDownloaded(false);
      refreshHomeAlertsSoon(qc);
      await qc.invalidateQueries({ queryKey: queryKeys.finance.quickbooksClose(periodEnd, closedHere) });
    } catch (err) {
      setError(err instanceof Error ? err.message : "That did not go through. Try again.");
    } finally {
      setBusy(null);
    }
  }

  const waiting = !closedHere;
  const starting = data?.starting ?? false;
  const trialBalance = data?.trialBalance ?? null;
  // The starting month has one step more, so its later steps count from 8.
  const first = starting ? 8 : 7;
  const entry = starting ? "starting entry" : "journal";
  const needsTrialBalance = starting && !trialBalance;

  async function uploadTrialBalance(file: File | undefined) {
    if (!file) return;
    await act("trial-balance", { csv: await file.text(), fileName: file.name });
  }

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
            {label} is covered by the starting entry on December 2026, which is taken from QuickBooks&apos; balances
            at the end of that month. It has no upload of its own.
          </>
        }
      />
    );
  }

  return (
    <>
      {error && <Banner className="mt-2">{error}</Banner>}

      {starting && (
        <CloseStep
          n={7}
          title="Tell the app what QuickBooks holds"
          status={trialBalance ? "done" : waiting ? "review" : "todo"}
          statusLabel={trialBalance ? undefined : waiting ? "After step 6" : undefined}
          how={
            <>
              Done once. It tells the app what QuickBooks holds today, so the starting entry adds only what is
              missing and nothing is counted twice. First switch off Ramp&apos;s connection to QuickBooks. Then in
              QuickBooks: Reports → Trial Balance → set the period to end on the last day of {label} → Run report →
              Export → Export to CSV. Upload that file here. Do not add anything dated in {label} or earlier to
              QuickBooks after exporting it. If QuickBooks was reset and holds nothing at all, say so here instead of
              uploading a file.
            </>
          }
        >
          {closedHere && canManage && !marked && (
            <label className={`${trialBalance ? "btn-secondary" : "btn-primary"} self-start cursor-pointer`}>
              {busy === "trial-balance" ? "Reading…" : trialBalance && !trialBalance.empty ? "Replace the file" : "Choose the trial balance (.csv)"}
              <input
                type="file"
                accept=".csv,text/csv"
                className="sr-only"
                disabled={busy !== null}
                onChange={(e) => {
                  void uploadTrialBalance(e.target.files?.[0]);
                  e.target.value = "";
                }}
              />
            </label>
          )}
          {closedHere && canManage && !marked && !trialBalance?.empty && (
            <button
              type="button"
              className="btn-secondary self-start"
              disabled={busy !== null}
              onClick={() => setConfirmingEmpty(true)}
            >
              {busy === "empty-start" ? "Recording…" : "QuickBooks was reset and is empty"}
            </button>
          )}
          {confirmingEmpty && (
            <ConfirmDialog
              title="QuickBooks holds nothing?"
              confirmLabel="Yes, it is empty"
              tone="primary"
              busy={busy !== null}
              onCancel={() => setConfirmingEmpty(false)}
              onConfirm={() => {
                setConfirmingEmpty(false);
                void act("empty-start");
              }}
              message={
                <>
                  Only say this if QuickBooks was reset and has no transactions at all. The starting entry will then
                  carry every balance in full. If QuickBooks still holds anything, those amounts would be counted
                  twice.
                </>
              }
            />
          )}
          {trialBalance?.empty && (
            <span className="text-2xs text-muted">
              Recorded on {fmtDay(trialBalance.uploadedAt)}: QuickBooks was reset and holds nothing. The starting entry
              carries every balance in full.
            </span>
          )}
          {trialBalance && !trialBalance.empty && (
            <>
              <span className="text-2xs text-muted">
                {trialBalance.fileName ?? "Trial balance"} · {trialBalance.accounts} accounts · debits and credits{" "}
                {dollars(trialBalance.totalCents)} each · uploaded {fmtDay(trialBalance.uploadedAt)}
              </span>
              {trialBalance.quickbooksOnly.length > 0 && (
                <div className="rounded border border-accent-border/40 bg-accent-muted/20 px-3 py-2 text-xs text-accent-soft max-w-prose">
                  {trialBalance.quickbooksOnly.length === 1 ? "One account is" : `${trialBalance.quickbooksOnly.length} accounts are`} in
                  QuickBooks and not in the app&apos;s chart. The starting entry empties{" "}
                  {trialBalance.quickbooksOnly.length === 1 ? "it" : "them"}, because the app holds that money under
                  its own accounts. If one of these should be a real account, add it under Settings first, then upload
                  the file again.
                  <ul className="mt-1 list-disc pl-4">
                    {trialBalance.quickbooksOnly.map((l) => (
                      <li key={l.name}>
                        {l.name}: {dollars(l.debitCents || l.creditCents)} {l.debitCents ? "debit" : "credit"}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </>
          )}
        </CloseStep>
      )}

      <CloseStep
        n={first}
        title={starting ? "Prepare and download the starting entry" : "Prepare and download the QuickBooks journal"}
        status={marked ? "done" : waiting || owed || needsTrialBalance ? "review" : "todo"}
        statusLabel={marked ? undefined : waiting ? "After step 6" : needsTrialBalance ? "After step 7" : owed ? "Not yet" : undefined}
        how={
          waiting ? (
            <>Once {label} is closed here, it becomes one journal entry for QuickBooks. Nothing to do yet.</>
          ) : starting ? (
            <>
              One journal entry takes every account in QuickBooks from what its trial balance shows to where the books
              stand at the end of {label}. After it QuickBooks matches the app, and each later month is one more file.
            </>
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
        {closedHere && data && !journal && !owed && !needsTrialBalance && canManage && (
          <button type="button" className="btn-primary self-start" disabled={busy !== null} onClick={() => act("prepare")}>
            {busy === "prepare" ? "Preparing… this takes a minute" : `Prepare ${entry}`}
          </button>
        )}
        {journal && (
          <>
            {balancing !== 0 && (
              <p className="rounded border border-accent-border/40 bg-accent-muted/20 px-3 py-2 text-xs text-accent-soft max-w-prose">
                The entry includes {dollars(Math.abs(balancing))} on an account named “{journal.lines.find((l) => l.kind === "balancing")?.account ?? BALANCING_ACCOUNT_NAME}”. That
                is {starting ? "what the app could not place as of the end of the month" : "the change since the last upload in what the app could not place"}{" "}
                (the balancing difference, step 5). The account has to exist in QuickBooks before the import.
              </p>
            )}
            <div className="flex items-center gap-3 flex-wrap">
              <a
                href={`/api/finance/quickbooks-close?periodEnd=${periodEnd}&format=csv`}
                className={downloaded || marked ? "btn-secondary" : "btn-primary"}
                onClick={() => setDownloaded(true)}
              >
                Download {entry} (.csv)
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
                          {l.kind === "quickbooks_only" ? <span className="text-faint ml-2">QuickBooks only, emptied</span> : null}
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
        n={first + 1}
        title="Import it into QuickBooks"
        status={marked ? "done" : "review"}
        statusLabel={marked ? undefined : journal ? "In QuickBooks" : `After step ${first}`}
        how={
          <>
            In QuickBooks: gear icon → Import data → Journal entries, then choose the file from step {first}. Check
            that the total QuickBooks shows matches{journal ? ` ${dollars(journal.totalCents)}` : ` the total in step ${first}`}{" "}
            before you confirm. QuickBooks will not accept the Accounts receivable or Accounts Payable line without a
            name, so before the first import add a customer named “{CLOSE_CUSTOMER_NAME}” and a vendor named “
            {CLOSE_VENDOR_NAME}” in QuickBooks. The file already puts them on those two lines.
          </>
        }
      >
        <div className="flex items-start gap-2 flex-wrap">
          {journal && !marked && (
            <a href={QUICKBOOKS_URL} target="_blank" rel="noreferrer" className="btn-secondary">
              Open QuickBooks ↗
            </a>
          )}
          <Popover label="If the import fails" className="self-start">
            <ImportTroubleshooting />
          </Popover>
        </div>
      </CloseStep>

      <CloseStep
        n={first + 2}
        title={`Close ${label} in QuickBooks`}
        status={marked ? "done" : journal ? "todo" : "review"}
        statusLabel={marked ? "Closed" : journal ? undefined : "Not yet"}
        how={
          marked ? (
            <>{label} is recorded as uploaded and closed in QuickBooks.</>
          ) : (
            <>
              After the import, set QuickBooks&apos; closing date to the last day of {label}{" "}(gear icon → Account and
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
