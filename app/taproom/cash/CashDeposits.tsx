"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { fetchJson } from "@/app/production/hooks/queries";
import Badge from "@/app/components/ui/Badge";
import Banner from "@/app/components/ui/Banner";
import Card from "@/app/components/ui/Card";
import ListTable, { type ListCol } from "@/app/components/ui/ListTable";
import { CAP } from "@/lib/auth/capabilities";
import { formatCurrencyCents } from "@/lib/format";
import { usePermissions } from "@/lib/hooks/useUserRole";
import { refreshHomeAlertsSoon } from "@/app/home/homeAlertsRefresh";
import { queryKeys } from "@/lib/query-keys";
import type { CashAttention, CashDepositView } from "@/lib/taproom/cashDeposits";

interface CashResponse {
  today: string;
  deposits: CashDepositView[];
  attention: CashAttention[];
  next: { from: string; through: string; window: { from: string; through: string }; expected_cents: number };
}

function shortDate(iso: string): string {
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

async function send(url: string, method: string, body?: unknown): Promise<void> {
  const res = await fetch(url, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error ?? "That did not save.");
  }
}

export default function CashDeposits() {
  const qc = useQueryClient();
  const { can } = usePermissions();
  const canRecord = can(CAP.cashDepositsRecord);
  // The days the form is asking about. Null until changed: the server's suggestion stands.
  const [range, setRange] = useState<{ from: string; through: string } | null>(null);

  const { data, isLoading, error } = useQuery({
    queryKey: queryKeys.taproom.cashDeposits(range?.from ?? "", range?.through ?? ""),
    queryFn: () =>
      fetchJson<CashResponse>(
        `/api/taproom/cash-deposits${range ? `?from=${range.from}&through=${range.through}` : ""}`,
      ),
    placeholderData: (prev) => prev,
  });

  const refresh = () => {
    setRange(null);
    qc.invalidateQueries({ queryKey: queryKeys.taproom.cashDepositsAll() });
    refreshHomeAlertsSoon(qc);
  };

  if (isLoading) return <p className="text-sm text-muted">Loading…</p>;
  if (error || !data) return <Banner>{(error as Error | null)?.message ?? "Could not load the cash log."}</Banner>;

  return (
    <div className="flex flex-col gap-4">
      <Status attention={data.attention} />
      {canRecord && (range || data.next.from <= data.next.through
        ? <RecordForm data={data} onRange={setRange} onSaved={refresh} />
        : <UpToDate deposits={data.deposits} onRecordAnyway={() => setRange({ from: data.today, through: data.today })} />)}
      <History deposits={data.deposits} today={data.today} canRecord={canRecord} onChanged={refresh} />
    </div>
  );
}

function Status({ attention }: { attention: CashAttention[] }) {
  if (attention.length === 0) {
    return (
      <Card className="border-success-border">
        <div className="text-base font-semibold text-success">Up to date</div>
        <p className="text-xs text-secondary mt-1">Nothing to count or deposit right now. A deposit shows as In the bank once the bank reports it.</p>
      </Card>
    );
  }
  const urgent = attention.some((a) => a.kind === "not_in_bank" || a.urgent);
  return (
    <Card className={urgent ? "border-danger-border" : ""}>
      <div className={`text-base font-semibold ${urgent ? "text-danger" : "text-primary"}`}>
        {attention.length === 1 ? "One thing to do" : `${attention.length} things to do`}
      </div>
      <ul className="mt-2 flex flex-col gap-1 text-sm text-body">
        {attention.map((a, i) => (
          <li key={i}>
            {a.kind === "count_due" && (a.since
              ? `Cash has not been deposited since ${shortDate(a.since)}. Count the drawer and record it below.`
              : "No deposit has been recorded yet. Count the drawer and record it below.")}
            {a.kind === "not_deposited" &&
              `${formatCurrencyCents(a.deposit.counted_cents)} is counted and not yet deposited. Deposit it at the ATM, then press Mark deposited.`}
            {a.kind === "not_in_bank" &&
              `${formatCurrencyCents(a.deposit.counted_cents)} deposited ${shortDate(a.deposit.deposited_on!)} has not shown up in the bank. Check the ATM receipt against the amount.`}
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** Shown in place of the form when the last count already runs through yesterday. */
function UpToDate({ deposits, onRecordAnyway }: { deposits: CashDepositView[]; onRecordAnyway: () => void }) {
  const last = deposits.map((d) => d.covers_through).sort().at(-1);
  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-secondary">
          {last ? `Cash is counted through ${shortDate(last)}. ` : ""}Nothing new to count yet; the next count is due two weeks after the last.
        </p>
        <button className="btn-secondary" onClick={onRecordAnyway}>Record a count anyway</button>
      </div>
    </Card>
  );
}

function RecordForm({ data, onRange, onSaved }: { data: CashResponse; onRange: (r: { from: string; through: string }) => void; onSaved: () => void }) {
  const { window: win, expected_cents } = data.next;
  const [amount, setAmount] = useState("");
  const [depositedOn, setDepositedOn] = useState("");
  const [notes, setNotes] = useState("");

  const counted = Math.round(Number(amount) * 100);
  const valid = amount.trim() !== "" && Number.isFinite(counted) && counted >= 0;
  const difference = valid ? counted - expected_cents : null;

  const save = useMutation({
    mutationFn: () =>
      send("/api/taproom/cash-deposits", "POST", {
        covers_from: win.from,
        covers_through: win.through,
        counted_cents: counted,
        deposited_on: depositedOn || null,
        notes,
      }),
    onSuccess: () => {
      setAmount("");
      setDepositedOn("");
      setNotes("");
      onSaved();
    },
  });

  return (
    <Card>
      <h3 className="text-sm font-semibold text-strong">Record a count</h3>
      <p className="text-xs text-muted mt-1">
        Count the drawer, leave the float behind, and enter what is going to the bank. Nothing is posted to the books
        from here; the deposit shows up on its own when the bank reports it.
      </p>

      <div className="mt-3 grid grid-cols-2 sm:grid-cols-4 gap-3">
        <label className="flex flex-col gap-1 text-xs text-muted">
          Cash from
          <input type="date" className="inp" value={win.from} max={win.through}
            onChange={(e) => e.target.value && onRange({ from: e.target.value, through: win.through })} />
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted">
          Through
          <input type="date" className="inp" value={win.through} min={win.from} max={data.today}
            onChange={(e) => e.target.value && onRange({ from: win.from, through: e.target.value })} />
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted">
          Amount counted
          <input type="number" inputMode="decimal" min="0" step="0.01" placeholder="0.00" className="inp font-mono"
            value={amount} onChange={(e) => setAmount(e.target.value)} />
        </label>
        <label className="flex flex-col gap-1 text-xs text-muted">
          Deposited on
          <input type="date" className="inp" value={depositedOn} max={data.today}
            onChange={(e) => setDepositedOn(e.target.value)} />
        </label>
      </div>

      <div className="mt-3 text-xs text-secondary">
        Square took <span className="font-mono text-body">{expected_cents === 0 ? "$0.00" : formatCurrencyCents(expected_cents)}</span> in cash over these days.
        {difference !== null && difference !== 0 && (
          <span className={Math.abs(difference) >= 2000 ? " text-danger" : ""}>
            {" "}The count is {formatCurrencyCents(Math.abs(difference))} {difference > 0 ? "over" : "under"} that.
          </span>
        )}
        {difference === 0 && <span className="text-success"> The count matches.</span>}
        <span className="text-muted"> Cash tips paid out of the drawer will make the count come in under.</span>
      </div>

      <label className="mt-3 flex flex-col gap-1 text-xs text-muted">
        Note (optional)
        <input type="text" className="inp" value={notes} maxLength={500} placeholder="Anything that explains a difference"
          onChange={(e) => setNotes(e.target.value)} />
      </label>

      {save.error && <Banner className="mt-3">{(save.error as Error).message}</Banner>}

      <div className="mt-3 flex items-center gap-3">
        <button className="btn-primary" disabled={!valid || save.isPending} onClick={() => save.mutate()}>
          {save.isPending ? "Saving…" : depositedOn ? "Record deposit" : "Record count"}
        </button>
        {!depositedOn && <span className="text-xs text-muted">Leave the deposit date empty if the cash is not at the bank yet.</span>}
      </div>
    </Card>
  );
}

const STATUS: Record<CashDepositView["status"], { label: string; tone: "success" | "info" | "neutral" }> = {
  in_bank: { label: "In the bank", tone: "success" },
  deposited: { label: "Deposited", tone: "info" },
  counted: { label: "Counted", tone: "neutral" },
};

function History({ deposits, today, canRecord, onChanged }: { deposits: CashDepositView[]; today: string; canRecord: boolean; onChanged: () => void }) {
  const [failure, setFailure] = useState<string | null>(null);
  const change = useMutation({
    mutationFn: (v: { id: string; method: "PATCH" | "DELETE"; body?: unknown }) =>
      send(`/api/taproom/cash-deposits/${v.id}`, v.method, v.body),
    onMutate: () => setFailure(null),
    onSuccess: onChanged,
    onError: (e) => setFailure((e as Error).message),
  });

  const cols: ListCol<CashDepositView>[] = [
    { key: "covers", header: "Cash for", role: "label", className: "sm:whitespace-nowrap", cell: (d) => (
        <>
          {shortDate(d.covers_from)} – {shortDate(d.covers_through)}
          {d.notes && <span className="block text-xs text-muted whitespace-normal">{d.notes}</span>}
        </>
      ),
    },
    { key: "counted", header: "Counted", role: "headline", align: "right", className: "font-mono tabular-nums", cell: (d) => formatCurrencyCents(d.counted_cents) },
    {
      key: "square", header: "Square cash", align: "right", className: "font-mono tabular-nums text-muted", foldLabel: "Square",
      cell: (d) => (d.expected_cents == null ? null : formatCurrencyCents(d.expected_cents)),
    },
    {
      key: "difference", header: "Difference", align: "right", className: "font-mono tabular-nums", foldLabel: "Difference",
      cell: (d) => {
        if (d.expected_cents == null) return null;
        const diff = d.counted_cents - d.expected_cents;
        if (diff === 0) return <span className="text-success">0.00</span>;
        return <span className={Math.abs(diff) >= 2000 ? "text-danger" : "text-secondary"}>{diff > 0 ? "+" : "−"}{formatCurrencyCents(Math.abs(diff))}</span>;
      },
    },
    { key: "deposited", header: "Deposited", foldLabel: "Deposited", className: "whitespace-nowrap", cell: (d) => (d.deposited_on ? shortDate(d.deposited_on) : null) },
    {
      key: "status", header: "Status", role: "headline",
      cell: (d) => (
        <Badge tone={STATUS[d.status].tone} title={d.bank ? `Seen at the bank ${shortDate(d.bank.date)}${d.bank.description ? `: ${d.bank.description}` : ""}` : undefined}>
          {STATUS[d.status].label}
        </Badge>
      ),
    },
  ];
  if (canRecord) {
    cols.push({
      key: "actions", role: "action",
      cell: (d) => (
        <>
          {d.status === "counted" && (
            <button className="btn-primary btn-xxs whitespace-nowrap" disabled={change.isPending}
              title="Sets the deposit date to today. Use Undo to change it."
              onClick={() => change.mutate({ id: d.id, method: "PATCH", body: { deposited_on: today } })}>
              Mark deposited
            </button>
          )}
          {d.status === "deposited" && (
            <button className="btn-secondary btn-xxs" disabled={change.isPending}
              onClick={() => change.mutate({ id: d.id, method: "PATCH", body: { deposited_on: null } })}>
              Undo
            </button>
          )}
          {d.status !== "in_bank" && (
            <button className="btn-danger btn-xxs" disabled={change.isPending}
              onClick={() => { if (confirm("Delete this entry? Nothing was posted from it.")) change.mutate({ id: d.id, method: "DELETE" }); }}>
              Delete
            </button>
          )}
        </>
      ),
    });
  }

  return (
    <div className="flex flex-col gap-2">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-secondary">History</h3>
      {failure && <Banner>{failure}</Banner>}
      <Card padding="" bleed>
        <ListTable
          rows={deposits}
          cols={cols}
          rowKey={(d) => d.id}
          empty="No cash deposits recorded yet."
        />
      </Card>
    </div>
  );
}
