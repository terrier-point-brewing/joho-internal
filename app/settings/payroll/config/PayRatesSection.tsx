"use client";

import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import ListTable from "@/app/components/ui/ListTable";
import Banner from "@/app/components/ui/Banner";
import { queryKeys } from "@/lib/query-keys";
import type { Employee } from "@/lib/payroll/types";
import { rateOn, describeRate, type EmployeePayRate, type PayBasis } from "@/lib/payroll/payRates";

const today = () => new Date().toLocaleDateString("en-CA"); // YYYY-MM-DD, local

/**
 * Per-employee pay rate — the rule the Finance › Payroll › Gusto tab prices a
 * payroll with. Rates are visible only at payroll:manage (this page's gate and
 * the table's own RLS); the taproom-side payroll view never loads them.
 */
export function PayRatesSection({ employees }: { employees: Employee[] }) {
  const qc = useQueryClient();
  const { data: rates, error } = useQuery<EmployeePayRate[]>({
    queryKey: queryKeys.payroll.payRates(),
    queryFn: async () => {
      const res = await fetch("/api/payroll/pay-rates");
      const body = await res.json();
      if (!res.ok) throw new Error(body?.error ?? "Failed to load pay rates.");
      return body;
    },
  });

  const [editingId, setEditingId] = useState<string | null>(null);
  const [basis, setBasis] = useState<PayBasis>("hourly");
  const [amount, setAmount] = useState("");
  const [from, setFrom] = useState(today());

  const save = useMutation({
    mutationFn: async (employeeId: string) => {
      const res = await fetch("/api/payroll/pay-rates", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          employee_id: employeeId,
          pay_basis: basis,
          amount_cents: Math.round(Number(amount) * 100),
          effective_from: from,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body?.error ?? "Save failed.");
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: queryKeys.payroll.payRates() });
      setEditingId(null);
    },
  });

  const active = employees.filter((e) => e.active);
  const current = (emp: Employee) => rateOn(rates ?? [], emp.id, today());

  function open(emp: Employee) {
    if (editingId === emp.id) return setEditingId(null);
    const r = current(emp);
    setBasis(r?.pay_basis ?? (emp.employment_type === "hourly" ? "hourly" : "salary"));
    setAmount(r ? (r.amount_cents / 100).toFixed(2) : "");
    setFrom(today());
    save.reset();
    setEditingId(emp.id);
  }

  return (
    <section className="mt-10">
      <h3 className="text-sm font-semibold text-strong mb-1">Pay Rates</h3>
      <p className="text-xs text-muted mb-3">
        Used to price payroll on Finance › Payroll › Gusto. Only people with full payroll access can see these.
        Bartenders without a rate here use the base rate above.
      </p>
      {error && <Banner className="mb-3">{(error as Error).message}</Banner>}
      <ListTable<Employee>
        rows={active}
        rowKey={(emp) => emp.id}
        foldBelow="md"
        zebra={false}
        empty="No active employees."
        onRowClick={open}
        isOpen={(emp) => editingId === emp.id}
        drawer={(emp) => (
          <div className="px-3 py-4">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mb-3 max-w-2xl">
              <label className="block">
                <span className="block text-xs text-secondary">Paid</span>
                <select value={basis} onChange={(e) => setBasis(e.target.value as PayBasis)} className="inp mt-1 w-full">
                  <option value="hourly">Hourly</option>
                  <option value="salary">Salary</option>
                </select>
              </label>
              <label className="block">
                <span className="block text-xs text-secondary">
                  {basis === "salary" ? "Salary per year ($)" : "Rate per hour ($)"}
                </span>
                <input
                  type="number" min="0" step="0.01" inputMode="decimal"
                  value={amount} onChange={(e) => setAmount(e.target.value)}
                  className="inp mt-1 w-full"
                />
              </label>
              <label className="block">
                <span className="block text-xs text-secondary">Starting</span>
                <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="inp mt-1 w-full" />
              </label>
            </div>
            <div className="flex items-center gap-2">
              <button
                onClick={() => save.mutate(emp.id)}
                disabled={save.isPending || !(Number(amount) > 0) || !from}
                className="btn-primary"
              >
                {save.isPending ? "Saving…" : "Save rate"}
              </button>
              <span className="text-xs text-faint">
                Earlier pay periods keep the previous rate, if there is one.
              </span>
            </div>
            {save.isError && <Banner className="mt-2">{(save.error as Error).message}</Banner>}
          </div>
        )}
        cols={[
          {
            key: "name", header: "Employee", role: "label",
            cell: (emp) => `${emp.first_name} ${emp.last_name}`,
          },
          { key: "title", header: "Job Title", className: "text-secondary", cell: (emp) => emp.job_title },
          {
            key: "rate", header: "Rate", role: "headline", align: "right", className: "font-mono",
            cell: (emp) => {
              const r = current(emp);
              return r ? describeRate(r) : <span className="text-faint font-sans">Not set</span>;
            },
          },
          {
            key: "since", header: "Since", align: "right", foldLabel: "Since", className: "text-secondary",
            cell: (emp) => current(emp)?.effective_from ?? "—",
          },
          {
            key: "edit", role: "action",
            cell: (emp) => (
              <button onClick={() => open(emp)} className="btn-secondary">
                {editingId === emp.id ? "Cancel" : "Set rate"}
              </button>
            ),
          },
        ]}
      />
    </section>
  );
}
