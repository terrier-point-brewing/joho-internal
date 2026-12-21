"use client";

// Finance > Transactions > Review — everything waiting on a decision, in one place.
//
// The tabs after this one are ledgers: every order, every expense, every bank
// line. This one is the short list of rows somebody still has to answer, sorted
// by what the answer is:
//
//   Needs a category — Ramp spend with no QuickBooks category. Pick the account
//                      here and it is written to Ramp, which carries it to
//                      QuickBooks. Where history makes the account obvious it
//                      is already filled in.
//   Ready to send    — coded spend Ramp has not been told is reviewed.
//   Open bills       — entered and not paid. Approving and paying stays in Ramp.
//   Duplicates       — the same payment recorded twice (./DuplicatesPanel).
//
// The queue itself is lib/finance/spendReview.ts; what can and cannot be coded
// from here, and why, is lib/finance/rampCoding.ts.

import { Suspense, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { fetchJson } from "@/app/production/hooks/queries";
import { usePermissions } from "@/lib/hooks/useUserRole";
import { CAP } from "@/lib/auth/capabilities";
import { queryKeys } from "@/lib/query-keys";
import { formatCurrencyCents } from "@/lib/format";
import { fmtDateLong } from "@/lib/utils/formatting";
import type { OpenBill, ReviewRow, SpendReview } from "@/lib/finance/spendReview";
import { isTrusted } from "@/lib/finance/spendReview";
import ButtonGroup from "@/app/components/ButtonGroup";
import Banner from "@/app/components/ui/Banner";
import ConfirmDialog from "@/app/components/ui/ConfirmDialog";
import AccountSelect, { shortAccountName, type CoARef } from "../../AccountSelect";
import { LedgerTable, Th, Td } from "../components/LedgerTable";
import DuplicatesPanel from "./DuplicatesPanel";

type View = "category" | "send" | "bills" | "duplicates";
const VIEWS: View[] = ["category", "send", "bills", "duplicates"];

const KIND_LABEL: Record<ReviewRow["kind"], string> = { card: "Card", bill: "Bill", reimbursement: "Reimbursement" };
const RAMP_URL = "https://app.ramp.com";

async function post<T>(url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(json.error ?? `That did not go through (${res.status}).`);
  return json;
}

function Empty({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex-1 flex items-center justify-center text-center px-6 py-10">
      <p className="text-sm text-secondary max-w-md">{children}</p>
    </div>
  );
}

/** Vendor, what it was for, and who spent it: one cell, so the account picker keeps its room. */
function VendorCell({ row }: { row: Pick<ReviewRow, "merchant_name" | "memo" | "kind" | "card_holder_name"> }) {
  return (
    <div className="leading-snug max-w-44">
      <span className="text-strong">{row.merchant_name?.trim() || "No vendor"}</span>
      {row.memo && <div className="text-2xs text-body truncate" title={row.memo}>{row.memo}</div>}
      <div className="text-2xs text-muted truncate">
        {[KIND_LABEL[row.kind], row.card_holder_name].filter(Boolean).join(" · ")}
      </div>
    </div>
  );
}

// ── Needs a category ─────────────────────────────────────────────────────────

function CategoryRow({
  row, accounts, canManage, onCoded,
}: {
  row: ReviewRow; accounts: CoARef[]; canManage: boolean; onCoded: () => Promise<unknown>;
}) {
  const [picked, setPicked] = useState<string | null>(row.suggestion?.chart_of_accounts_id ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const usingSuggestion = !!row.suggestion && picked === row.suggestion.chart_of_accounts_id;

  async function send() {
    if (!picked) return;
    setBusy(true); setError(null);
    try {
      await post("/api/finance/review/code", { expense_id: row.id, chart_of_accounts_id: picked });
      await onCoded();
    } catch (err) {
      setError(err instanceof Error ? err.message : "That did not go through.");
      setBusy(false);
    }
  }

  return (
    <tr className="border-b border-line last:border-0 hover:bg-surface-mid/30 align-top">
      <Td className="whitespace-nowrap text-body">{row.accounting_date ? fmtDateLong(row.accounting_date) : "—"}</Td>
      <Td><VendorCell row={row} /></Td>
      <Td align="right" className="font-mono tabular-nums text-strong whitespace-nowrap">{formatCurrencyCents(Math.abs(row.amount_cents))}</Td>
      {/* Picker and its button share a cell: as two columns they pushed the
          button off a laptop-width screen. */}
      <Td>
        {row.blocker ? (
          <div className="flex items-start gap-2 w-80">
            <p className="text-2xs text-muted flex-1 min-w-0">{row.blocker}</p>
            <a href={RAMP_URL} target="_blank" rel="noreferrer" className="btn-secondary shrink-0">Open Ramp</a>
          </div>
        ) : (
          <div className="w-80">
            <div className="flex items-start gap-2">
              <AccountSelect
                value={picked}
                onChange={(id) => { setPicked(id); setError(null); }}
                accounts={accounts}
                placeholder="— choose an account —"
                className="flex-1 min-w-0"
              />
              {canManage && (
                <button type="button" className="btn-primary shrink-0" disabled={!picked || busy} onClick={send}>
                  {busy ? "Sending…" : "Send to Ramp"}
                </button>
              )}
            </div>
            <div>
              {usingSuggestion && (
                <p className="text-2xs text-muted mt-1">
                  {row.suggestion!.tier === "likely" ? "A guess: " : ""}{row.suggestion!.reason}
                </p>
              )}
              {usingSuggestion && row.suggestionProblem && <p className="text-2xs text-danger mt-1">{row.suggestionProblem}</p>}
              {error && <p className="text-2xs text-danger mt-1" role="alert">{error}</p>}
            </div>
          </div>
        )}
      </Td>
    </tr>
  );
}

function NeedsCategory({
  rows, accounts, canManage, refresh,
}: {
  rows: ReviewRow[]; accounts: CoARef[]; canManage: boolean; refresh: () => Promise<unknown>;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<{ coded: number; failed: { merchant_name: string | null; error: string }[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const trusted = rows.filter(isTrusted).length;

  async function codeAll() {
    setBusy(true); setError(null); setOutcome(null);
    try {
      setOutcome(await post("/api/finance/review/code-suggested"));
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "That did not go through.");
    } finally {
      setBusy(false); setConfirming(false);
    }
  }

  if (rows.length === 0 && !outcome) return <Empty>Every Ramp transaction, bill and reimbursement has a category.</Empty>;

  return (
    <div className="flex-1 min-h-0 flex flex-col px-4 sm:px-6 py-4">
      {canManage && trusted > 0 && (
        <div className="flex justify-end gap-2 mb-4">
          <button type="button" className="btn-primary" disabled={busy} onClick={() => setConfirming(true)}>
            Send {trusted} suggested to Ramp
          </button>
        </div>
      )}
      {error && <Banner className="mb-4">{error}</Banner>}
      {outcome && (
        <Banner tone={outcome.failed.length > 0 ? "danger" : "success"} className="mb-4">
          {outcome.coded} sent to Ramp.
          {outcome.failed.length > 0 && (
            <ul className="mt-1 list-disc pl-5">
              {outcome.failed.map((f, i) => <li key={i}>{f.merchant_name ?? "A row"}: {f.error}</li>)}
            </ul>
          )}
        </Banner>
      )}
      {rows.length > 0 && (
        <LedgerTable
          fill
          head={
            <>
              <Th label="Date" />
              <Th label="Vendor" />
              <Th label="Amount" align="right" />
              <Th label="Account" />
            </>
          }
        >
          {rows.map((row) => (
            <CategoryRow key={row.id} row={row} accounts={accounts} canManage={canManage} onCoded={refresh} />
          ))}
        </LedgerTable>
      )}
      {confirming && (
        <ConfirmDialog
          title={`Send ${trusted} suggested to Ramp?`}
          message={
            <>
              Each of these {trusted} rows gets the account shown beside it written to Ramp as its QuickBooks category.
              They are the rows this app already books to an account, and card charges from a vendor that has only ever gone to one.
              Bills and rows marked as a guess are left for you.
            </>
          }
          confirmLabel="Send to Ramp"
          tone="primary"
          busy={busy}
          onConfirm={codeAll}
          onCancel={() => setConfirming(false)}
        />
      )}
    </div>
  );
}

// ── Ready to send ────────────────────────────────────────────────────────────

function ReadyToSend({
  review, accountName, canManage, refresh,
}: {
  review: SpendReview; accountName: (id: string | null) => string; canManage: boolean; refresh: () => Promise<unknown>;
}) {
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<{ marked: number; failed: { expense_id: string; error: string }[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const rows = review.readyToSend;
  const vendorById = new Map(rows.map((r) => [r.id, r.merchant_name]));

  async function sendAll() {
    setBusy(true); setError(null); setOutcome(null);
    try {
      setOutcome(await post("/api/finance/review/ready-to-sync"));
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "That did not go through.");
    } finally {
      setBusy(false);
    }
  }

  const waiting = [
    review.onItsWay > 0 && `${review.onItsWay} already marked and waiting for Ramp's next push to QuickBooks.`,
    review.billsToPush > 0 && `${review.billsToPush} coded bill${review.billsToPush === 1 ? "" : "s"} still to push: Ramp only sends a bill from its own screen.`,
  ].filter(Boolean) as string[];

  return (
    <div className="flex-1 min-h-0 flex flex-col px-4 sm:px-6 py-4">
      {canManage && rows.length > 0 && (
        <div className="flex justify-end gap-2 mb-4">
          <button type="button" className="btn-primary" disabled={busy} onClick={sendAll}>
            {busy ? "Sending…" : `Mark all ${rows.length} ready for QuickBooks`}
          </button>
        </div>
      )}
      {error && <Banner className="mb-4">{error}</Banner>}
      {outcome && (
        <Banner tone={outcome.failed.length > 0 ? "danger" : "success"} className="mb-4">
          {outcome.marked} marked ready. Ramp sends them on its next push to QuickBooks.
          {outcome.failed.length > 0 && (
            <ul className="mt-1 list-disc pl-5">
              {outcome.failed.map((f) => <li key={f.expense_id}>{vendorById.get(f.expense_id) ?? "A row"}: {f.error}</li>)}
            </ul>
          )}
        </Banner>
      )}
      {waiting.length > 0 && (
        <Banner tone="info" className="mb-4">
          {waiting.map((line) => <div key={line}>{line}</div>)}
          {review.billsToPush > 0 && <a href={RAMP_URL} target="_blank" rel="noreferrer" className="underline">Open Ramp</a>}
        </Banner>
      )}
      {rows.length === 0 ? (
        <Empty>Nothing coded is waiting to be marked ready.</Empty>
      ) : (
        <LedgerTable
          fill
          head={
            <>
              <Th label="Date" />
              <Th label="Vendor" />
              <Th label="Amount" align="right" />
              <Th label="Account" />
            </>
          }
        >
          {rows.map((row) => (
            <tr key={row.id} className="border-b border-line last:border-0 hover:bg-surface-mid/30 align-top">
              <Td className="whitespace-nowrap text-body">{row.accounting_date ? fmtDateLong(row.accounting_date) : "—"}</Td>
              <Td><VendorCell row={row} /></Td>
              <Td align="right" className="font-mono tabular-nums text-strong whitespace-nowrap">{formatCurrencyCents(Math.abs(row.amount_cents))}</Td>
              <Td className="text-body">{accountName(row.chart_of_accounts_id)}</Td>
            </tr>
          ))}
        </LedgerTable>
      )}
    </div>
  );
}

// ── Open bills ───────────────────────────────────────────────────────────────

function OpenBills({ bills }: { bills: OpenBill[] }) {
  if (bills.length === 0) return <Empty>No bill is waiting to be paid.</Empty>;
  return (
    <div className="flex-1 min-h-0 flex flex-col px-4 sm:px-6 py-4">
      <Banner tone="info" className="mb-4">
        Approving and paying a bill happens in Ramp. Ramp does not let another app approve a bill.
      </Banner>
      <LedgerTable
        fill
        head={
          <>
            <Th label="Bill date" />
            <Th label="Vendor" />
            <Th label="Lines" align="right" hide="md" />
            <Th label="Amount" align="right" />
            <Th />
          </>
        }
      >
        {bills.map((bill) => (
          <tr key={bill.bill_id} className="border-b border-line last:border-0 hover:bg-surface-mid/30">
            <Td className="whitespace-nowrap text-body">{bill.accounting_date ? fmtDateLong(bill.accounting_date) : "—"}</Td>
            <Td>
              <Link
                href={`/finance/transactions/expenses?q=${encodeURIComponent(bill.merchant_name?.trim() ?? "")}`}
                className="text-strong hover:text-accent"
              >
                {bill.merchant_name?.trim() || "No vendor"}
              </Link>
            </Td>
            <Td align="right" hide="md" className="text-muted">{bill.lines}</Td>
            <Td align="right" className="font-mono tabular-nums text-strong whitespace-nowrap">{formatCurrencyCents(Math.abs(bill.amount_cents))}</Td>
            <Td align="right" className="whitespace-nowrap">
              <a href={RAMP_URL} target="_blank" rel="noreferrer" className="btn-secondary btn-xxs">Open Ramp</a>
            </Td>
          </tr>
        ))}
      </LedgerTable>
    </div>
  );
}

// ── The tab ──────────────────────────────────────────────────────────────────

function ReviewTab() {
  const router = useRouter();
  const params = useSearchParams();
  const qc = useQueryClient();
  const { can } = usePermissions();
  const canManage = can(CAP.financeTransactionsManage);

  const asked = params.get("view") as View | null;
  const view: View = asked && VIEWS.includes(asked) ? asked : "category";

  const { data: review, isLoading, error: loadError } = useQuery({
    queryKey: queryKeys.finance.review(),
    queryFn: () => fetchJson<SpendReview>("/api/finance/review"),
  });
  const { data: accounts = [] } = useQuery({
    queryKey: queryKeys.finance.chartOfAccounts(),
    queryFn: () => fetchJson<CoARef[]>("/api/finance/chart-of-accounts"),
  });

  async function refresh() {
    await qc.invalidateQueries({ queryKey: queryKeys.finance.review() });
    await qc.invalidateQueries({ queryKey: ["finance", "expenses"] });
  }

  const nameById = new Map(accounts.map((a) => [a.id, a.account_name]));
  const accountName = (id: string | null) => (id && nameById.has(id) ? shortAccountName(nameById.get(id)!) : "—");
  const count = (n: number | undefined) => (review ? ` (${n ?? 0})` : "");

  return (
    <>
      <div className="shrink-0 px-4 sm:px-6 py-2">
        <ButtonGroup<View>
          label="Review queue"
          collapse
          activeKey={view}
          onSelect={(key) => router.replace(key === "category" ? "/finance/transactions/review" : `/finance/transactions/review?view=${key}`)}
          tabs={[
            { key: "category",   label: `Needs a category${count(review?.needsCategory.length)}` },
            { key: "send",       label: `Ready to send${count(review?.readyToSend.length)}` },
            { key: "bills",      label: `Open bills${count(review?.openBills.length)}` },
            { key: "duplicates", label: `Duplicates${count(review?.duplicates)}` },
          ]}
        />
      </div>

      {loadError && (
        <Banner className="mx-4 sm:mx-6 my-2">
          {loadError instanceof Error ? loadError.message : "Failed to load the review queue."}
        </Banner>
      )}
      {review && review.bankLines > 0 && view !== "duplicates" && (
        <Banner tone="info" className="mx-4 sm:mx-6 my-2">
          {review.bankLines} bank line{review.bankLines === 1 ? " has" : "s have"} no account.{" "}
          <Link href="/finance/transactions/bank-ledger" className="underline">Open Bank Ledger</Link>
        </Banner>
      )}

      {view === "duplicates" ? (
        <DuplicatesPanel />
      ) : isLoading || !review ? (
        <div className="flex-1 flex items-center justify-center"><p className="text-xs text-muted">Loading…</p></div>
      ) : view === "category" ? (
        <NeedsCategory rows={review.needsCategory} accounts={accounts} canManage={canManage} refresh={refresh} />
      ) : view === "send" ? (
        <ReadyToSend review={review} accountName={accountName} canManage={canManage} refresh={refresh} />
      ) : (
        <OpenBills bills={review.openBills} />
      )}
    </>
  );
}

export default function ReviewPage() {
  // useSearchParams needs a boundary above it to prerender.
  return (
    <Suspense fallback={null}>
      <ReviewTab />
    </Suspense>
  );
}
