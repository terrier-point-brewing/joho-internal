"use client";

// Finance > Transactions > Review — everything waiting on a decision, in one place.
//
// The tabs after this one are ledgers: every order, every expense, every bank
// line. This one is the short list of rows somebody still has to answer, sorted
// by what the answer is:
//
//   Needs an account     — Ramp spend with no account. Pick it here and it is
//                          saved on the row in this app; nothing goes to Ramp.
//                          Where the vendor's history offers an account it is
//                          already filled in.
//   Picked automatically — card charges the import gave an account because the
//                          vendor has only ever gone to one. Here for a look.
//   Open bills           — entered and not paid. Approving and paying stays in Ramp.
//   Duplicates           — the same payment recorded twice (./DuplicatesPanel).
//
// The queue itself is lib/finance/spendReview.ts; saving a pick is
// lib/finance/appCoding.ts.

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
import AccountSelect, { type CoARef } from "../../AccountSelect";
import { LedgerTable, Th, Td } from "../components/LedgerTable";
import DuplicatesPanel from "./DuplicatesPanel";

type View = "category" | "auto" | "bills" | "duplicates";
const VIEWS: View[] = ["category", "auto", "bills", "duplicates"];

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

// ── Needs an account, and picked automatically ───────────────────────────────

/** One row with an account picker. `confirming` rows already have an account and are here to be looked over. */
function AccountRow({
  row, accounts, canManage, confirming, onCoded,
}: {
  row: ReviewRow; accounts: CoARef[]; canManage: boolean; confirming: boolean; onCoded: () => Promise<unknown>;
}) {
  const start = row.chart_of_accounts_id ?? row.suggestion?.chart_of_accounts_id ?? null;
  const [picked, setPicked] = useState<string | null>(start);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const usingSuggestion = !!row.suggestion && picked === row.suggestion.chart_of_accounts_id;
  const unchanged = confirming && picked === row.chart_of_accounts_id;

  async function save() {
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
              <button type="button" className={unchanged ? "btn-secondary shrink-0" : "btn-primary shrink-0"} disabled={!picked || busy} onClick={save}>
                {busy ? "Saving…" : unchanged ? "Looks right" : "Save"}
              </button>
            )}
          </div>
          <div>
            {usingSuggestion && (
              <p className="text-2xs text-muted mt-1">
                {row.suggestion!.tier === "likely" ? "A guess: " : ""}{row.suggestion!.reason}
              </p>
            )}
            {confirming && row.auto_coded_reason && <p className="text-2xs text-muted mt-1">{row.auto_coded_reason}</p>}
            {error && <p className="text-2xs text-danger mt-1" role="alert">{error}</p>}
          </div>
        </div>
      </Td>
    </tr>
  );
}

function AccountTable({
  rows, accounts, canManage, confirming, refresh,
}: {
  rows: ReviewRow[]; accounts: CoARef[]; canManage: boolean; confirming: boolean; refresh: () => Promise<unknown>;
}) {
  return (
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
        <AccountRow key={row.id} row={row} accounts={accounts} canManage={canManage} confirming={confirming} onCoded={refresh} />
      ))}
    </LedgerTable>
  );
}

function NeedsAccount({
  rows, accounts, canManage, refresh,
}: {
  rows: ReviewRow[]; accounts: CoARef[]; canManage: boolean; refresh: () => Promise<unknown>;
}) {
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
      setBusy(false);
    }
  }

  if (rows.length === 0 && !outcome) return <Empty>Every Ramp transaction, bill and reimbursement has an account.</Empty>;

  return (
    <div className="flex-1 min-h-0 flex flex-col px-4 sm:px-6 py-4">
      {canManage && trusted > 0 && (
        <div className="flex items-center justify-end gap-3 mb-4">
          <span className="text-2xs text-muted">
            {trusted} card charge{trusted === 1 ? " is" : "s are"} from a vendor that has only ever gone to one account. The next Ramp import picks {trusted === 1 ? "it" : "them"} by itself.
          </span>
          <button type="button" className="btn-primary" disabled={busy} onClick={codeAll}>
            {busy ? "Picking…" : `Pick ${trusted === 1 ? "it" : `those ${trusted}`} now`}
          </button>
        </div>
      )}
      {error && <Banner className="mb-4">{error}</Banner>}
      {outcome && (
        <Banner tone={outcome.failed.length > 0 ? "danger" : "success"} className="mb-4">
          {outcome.coded} picked automatically. They are listed under “Picked automatically” for a look.
          {outcome.failed.length > 0 && (
            <ul className="mt-1 list-disc pl-5">
              {outcome.failed.map((f, i) => <li key={i}>{f.merchant_name ?? "A row"}: {f.error}</li>)}
            </ul>
          )}
        </Banner>
      )}
      {rows.length > 0 && <AccountTable rows={rows} accounts={accounts} canManage={canManage} confirming={false} refresh={refresh} />}
    </div>
  );
}

function PickedAutomatically({
  rows, accounts, canManage, refresh,
}: {
  rows: ReviewRow[]; accounts: CoARef[]; canManage: boolean; refresh: () => Promise<unknown>;
}) {
  if (rows.length === 0) return <Empty>No account has been picked automatically that still needs a look.</Empty>;
  return (
    <div className="flex-1 min-h-0 flex flex-col px-4 sm:px-6 py-4">
      <Banner tone="info" className="mb-4">
        The Ramp import gave these card charges an account because the vendor has only ever gone to that one. Press
        “Looks right” to take a row off this list, or choose another account and save.
      </Banner>
      <AccountTable rows={rows} accounts={accounts} canManage={canManage} confirming refresh={refresh} />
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
            { key: "category",   label: `Needs an account${count(review?.needsAccount.length)}` },
            { key: "auto",       label: `Picked automatically${count(review?.pickedAutomatically.length)}` },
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
        <NeedsAccount rows={review.needsAccount} accounts={accounts} canManage={canManage} refresh={refresh} />
      ) : view === "auto" ? (
        <PickedAutomatically rows={review.pickedAutomatically} accounts={accounts} canManage={canManage} refresh={refresh} />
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
