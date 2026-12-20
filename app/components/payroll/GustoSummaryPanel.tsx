"use client";

import { useMemo, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import Banner from "@/app/components/ui/Banner";
import Badge from "@/app/components/ui/Badge";
import type { PayrollEntryMerged, Employee, PayPeriod, PayrollConfig } from "@/lib/payroll/types";
import { fmtCents } from "@/lib/utils/formatting";
import { queryKeys } from "@/lib/query-keys";
import {
  parseTimesheetTemplate,
  fillTimesheet,
  type TimesheetTemplate,
  type TimesheetAppEntry,
  type FilledTimesheetRow,
} from "@/lib/payroll/gustoTimesheet";
import { rateOn, periodWagesCents, describeRate, type EmployeePayRate } from "@/lib/payroll/payRates";
import { GustoUploadPanel } from "./GustoUploadPanel";

interface Props {
  periodId: string;
  period: PayPeriod;
  config: PayrollConfig;
  entries: PayrollEntryMerged[];
  /** Employees behind `entries` (shift-tracked, tip-eligible). */
  employees: Employee[];
  appTaproomWagesCents: number;
  appStaffNames: { firstName: string; lastName: string }[];
}

const nameKey = (first: string, last: string) =>
  `${last.trim().toLowerCase()}|${first.trim().toLowerCase()}`;

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  const body = await res.json();
  if (!res.ok) throw new Error(body?.error ?? `Failed to load ${url}`);
  return body as T;
}

/**
 * Finance › Payroll › Gusto: the whole Gusto run as numbered steps, top to
 * bottom. Finance-only — it loads pay rates, which the taproom-side payroll
 * view must never see, so this panel is not in DEFAULT_PAYROLL_TABS.
 */
export function GustoSummaryPanel({
  periodId, period, config, entries, employees, appTaproomWagesCents, appStaffNames,
}: Props) {
  const [template, setTemplate] = useState<TimesheetTemplate | null>(null);
  const [templateError, setTemplateError] = useState<string | null>(null);

  const { data: allEmployees } = useQuery<Employee[]>({
    queryKey: queryKeys.payroll.employees(),
    queryFn: () => getJson("/api/payroll/employees"),
  });
  const { data: rates, error: ratesError } = useQuery<EmployeePayRate[]>({
    queryKey: queryKeys.payroll.payRates(),
    queryFn: () => getJson("/api/payroll/pay-rates"),
  });

  const appEntries = useMemo<TimesheetAppEntry[]>(() => {
    const empMap = new Map(employees.map((e) => [e.id, e]));
    return entries.flatMap((e) => {
      const emp = empMap.get(e.employee_id);
      return emp
        ? [{
            firstName: emp.first_name,
            lastName: emp.last_name,
            hours: e.effective_hours,
            bonusCents: e.effective_bonus_cents,
            paycheckTipsCents: e.effective_paycheck_tips_cents,
            reportedCashTipsCents: e.effective_reported_cash_tips_cents,
          }]
        : [];
    });
  }, [entries, employees]);

  const filled = useMemo(
    () => (template ? fillTimesheet(template, appEntries) : null),
    [template, appEntries],
  );

  const priced = useMemo(() => {
    if (!filled) return null;
    const empByName = new Map((allEmployees ?? []).map((e) => [nameKey(e.first_name, e.last_name), e]));
    const shiftStaff = new Set(appEntries.map((e) => nameKey(e.firstName, e.lastName)));
    const col = (name: string) => filled.header.indexOf(name);
    const num = (cells: string[], name: string) => (col(name) >= 0 ? Number(cells[col(name)]) || 0 : 0);
    const cents = (cells: string[], name: string) => Math.round(num(cells, name) * 100);
    const text = (cells: string[], name: string) => (col(name) >= 0 ? cells[col(name)] : "");

    return filled.rows.map((row) => {
      const key = nameKey(text(row.cells, "first_name"), text(row.cells, "last_name"));
      const emp = empByName.get(key);
      const hours = {
        regular: num(row.cells, "regular_hours"),
        overtime: num(row.cells, "overtime_hours"),
        doubleOvertime: num(row.cells, "double_overtime_hours"),
      };
      const rate = emp && rates ? rateOn(rates, emp.id, period.end_date) : null;
      // No rate of their own: shift staff are paid the configured base rate —
      // but only on hours the app wrote. Hours Gusto prefilled belong to a
      // standing arrangement the base rate says nothing about.
      const effective = rate ?? (shiftStaff.has(key) && row.source === "app"
        ? { pay_basis: "hourly" as const, amount_cents: config.base_rate_cents }
        : null);
      const wagesCents = effective ? periodWagesCents(effective, hours, config.pay_period_frequency) : null;
      const bonusCents = cents(row.cells, "bonus");
      const commissionCents = cents(row.cells, "commission");
      const paycheckTipsCents = cents(row.cells, "paycheck_tips");
      const cashTipsCents = cents(row.cells, "cash_tips");
      return {
        row,
        name: `${text(row.cells, "first_name")} ${text(row.cells, "last_name")}`,
        title: text(row.cells, "title"),
        hours,
        rateLabel: effective ? `${describeRate(effective)}${rate ? "" : " base"}` : null,
        wagesCents, bonusCents, commissionCents, paycheckTipsCents, cashTipsCents,
        grossCents: wagesCents == null
          ? null
          : wagesCents + bonusCents + commissionCents + paycheckTipsCents + cashTipsCents,
      };
    });
  }, [filled, allEmployees, rates, appEntries, period.end_date, config.base_rate_cents, config.pay_period_frequency]);

  async function handleFile(file: File | undefined) {
    if (!file) return;
    try {
      setTemplate(parseTimesheetTemplate(await file.text()));
      setTemplateError(null);
    } catch (err) {
      setTemplate(null);
      setTemplateError(err instanceof Error ? err.message : String(err));
    }
  }

  function download() {
    if (!filled) return;
    const url = URL.createObjectURL(new Blob([filled.csv], { type: "text/csv" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `gusto-timesheet-${period.end_date}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  const locked = period.status === "locked";
  const unpriced = priced?.filter((p) => p.grossCents == null).length ?? 0;

  return (
    <div className="space-y-6 max-w-5xl">
      <Step n={1} title="Lock the pay period" done={locked}>
        {locked
          ? "Locked — hours, tips and bonus are final."
          : "Still open, so the figures below can change. Check the Summary tab, then press Lock Period above."}
      </Step>

      <Step n={2} title="Download the timesheet template from Gusto">
        In Gusto, start this pay period&apos;s payroll and download the timesheet CSV template. It lists
        everyone Gusto will pay. Don&apos;t edit it.
      </Step>

      <Step n={3} title="Upload the template here and check the dollars" done={filled != null}>
        <p className="mb-2">
          The app fills in bartender hours, bonus and tips. Hours Gusto already set for salaried staff are kept.
        </p>
        <input
          type="file"
          accept=".csv"
          className="inp-sm"
          aria-label="Gusto timesheet template"
          onChange={(e) => handleFile(e.target.files?.[0])}
        />
        {templateError && <Banner className="mt-2">{templateError}</Banner>}
        {ratesError && <Banner className="mt-2">{(ratesError as Error).message}</Banner>}
        {filled && filled.missingFromTemplate.length > 0 && (
          <Banner className="mt-2">
            Worked this period but not in the template, so not in the download:{" "}
            {filled.missingFromTemplate
              .map((e) => `${e.firstName} ${e.lastName} (${e.hours.toFixed(2)}h)`)
              .join(", ")}
            . Add them in Gusto, then download a fresh template.
          </Banner>
        )}
        {unpriced > 0 && (
          <Banner tone="info" className="mt-2">
            {unpriced} {unpriced === 1 ? "person has" : "people have"} no pay rate, so their pay and the total
            can&apos;t be checked.{" "}
            <a href="/settings/payroll/config" className="text-accent hover:underline">Set pay rates →</a>
          </Banner>
        )}
        {priced && <PricedTable rows={priced} unpriced={unpriced} />}
      </Step>

      <Step n={4} title="Download the filled file and submit it in Gusto">
        <p className="mb-2">
          Upload the file to Gusto. Gusto&apos;s gross pay for each person should match the Gross column above —
          if it doesn&apos;t, stop and fix it before submitting.
        </p>
        <button onClick={download} disabled={!filled} className="btn-primary">
          Download for Gusto
        </button>
        {!filled && <span className="ml-2 text-xs text-faint">Finish step 3 first.</span>}
      </Step>

      <Step n={5} title="After Gusto runs payroll, upload its Payroll Journal">
        <p className="mb-3">
          In Gusto, download the Payroll Journal report (CSV) for this payroll. It books the payroll to the
          accounts and checks it against the app and the bank.
        </p>
        <GustoUploadPanel
          periodId={periodId}
          appTaproomWagesCents={appTaproomWagesCents}
          appStaffNames={appStaffNames}
        />
      </Step>
    </div>
  );
}

function Step({ n, title, done, children }: { n: number; title: string; done?: boolean; children: ReactNode }) {
  return (
    <section className="flex gap-3">
      <span className="shrink-0 mt-0.5 flex h-6 w-6 items-center justify-center rounded-full border border-line-strong text-xs font-semibold text-strong">
        {n}
      </span>
      <div className="min-w-0 flex-1">
        <h3 className="text-sm font-semibold text-strong mb-1 flex items-center gap-2">
          {title}
          {done && <Badge tone="success">Done</Badge>}
        </h3>
        <div className="text-xs text-muted">{children}</div>
      </div>
    </section>
  );
}

interface PricedRow {
  row: FilledTimesheetRow;
  name: string;
  title: string;
  hours: { regular: number; overtime: number; doubleOvertime: number };
  rateLabel: string | null;
  wagesCents: number | null;
  bonusCents: number;
  commissionCents: number;
  paycheckTipsCents: number;
  cashTipsCents: number;
  grossCents: number | null;
}

/** The filled template in Gusto's row order, priced. */
function PricedTable({ rows, unpriced }: { rows: PricedRow[]; unpriced: number }) {
  const money = (c: number) => (c === 0 ? "—" : fmtCents(c));
  const sum = (pick: (r: PricedRow) => number | null) => rows.reduce((s, r) => s + (pick(r) ?? 0), 0);
  const th = "text-right py-2 px-3 text-muted font-medium";
  const td = "py-2 px-3 text-right text-body font-mono";

  return (
    <div className="scroll-x mt-3"><table className="w-full text-sm">
      <thead>
        <tr className="border-b border-line-strong">
          <th className="text-left py-2 px-3 text-muted font-medium">Employee</th>
          <th className={th}>Hours</th>
          <th className={th}>Wages</th>
          <th className={th}>Bonus</th>
          <th className={th}>Commission</th>
          <th className={th}>Paycheck Tips</th>
          <th className={th}>Cash Tips</th>
          <th className={th}>Gross</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r, i) => (
          <tr key={i} className="border-b border-line">
            <td className="py-2 px-3">
              <div className="text-strong">{r.name}</div>
              <div className="text-faint text-xs">
                {[r.title, r.rateLabel ?? "No pay rate"].filter(Boolean).join(" · ")}
                {r.row.appHoursNotWritten != null &&
                  ` · ${r.row.appHoursNotWritten.toFixed(2)}h of shifts not added`}
              </div>
            </td>
            <td className={td}>
              {r.hours.regular.toFixed(2)}
              {r.hours.overtime + r.hours.doubleOvertime > 0 &&
                <span className="text-faint"> +{(r.hours.overtime + r.hours.doubleOvertime).toFixed(2)} OT</span>}
              {r.row.source !== "app" && <div className="text-faint text-xs font-sans">from Gusto</div>}
            </td>
            <td className={td}>{r.wagesCents == null ? "—" : fmtCents(r.wagesCents)}</td>
            <td className={td}>{money(r.bonusCents)}</td>
            <td className={td}>{money(r.commissionCents)}</td>
            <td className={td}>{money(r.paycheckTipsCents)}</td>
            <td className={td}>{money(r.cashTipsCents)}</td>
            <td className="py-2 px-3 text-right text-strong font-mono font-medium">
              {r.grossCents == null ? "—" : fmtCents(r.grossCents)}
            </td>
          </tr>
        ))}
      </tbody>
      <tfoot>
        <tr className="border-t-2 border-line-strong bg-surface-mid/40">
          <td className="py-2 px-3 text-strong text-xs font-semibold uppercase tracking-wide">
            Total{unpriced > 0 && <span className="text-faint normal-case font-normal"> (without {unpriced} unpriced)</span>}
          </td>
          <td className={td}>{sum((r) => r.hours.regular + r.hours.overtime + r.hours.doubleOvertime).toFixed(2)}</td>
          <td className={td}>{fmtCents(sum((r) => r.wagesCents))}</td>
          <td className={td}>{fmtCents(sum((r) => r.bonusCents))}</td>
          <td className={td}>{fmtCents(sum((r) => r.commissionCents))}</td>
          <td className={td}>{fmtCents(sum((r) => r.paycheckTipsCents))}</td>
          <td className={td}>{fmtCents(sum((r) => r.cashTipsCents))}</td>
          <td className="py-2 px-3 text-right text-strong font-mono font-semibold">{fmtCents(sum((r) => r.grossCents))}</td>
        </tr>
      </tfoot>
    </table></div>
  );
}
