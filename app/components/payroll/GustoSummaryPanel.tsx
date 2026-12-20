"use client";

import { useMemo, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import Banner from "@/app/components/ui/Banner";
import Badge from "@/app/components/ui/Badge";
import type { PayrollEntryMerged, Employee, PayPeriod, PayrollConfig } from "@/lib/payroll/types";
import { fmtCents } from "@/lib/utils/formatting";
import { queryKeys } from "@/lib/query-keys";
import { buildTimesheet, type TimesheetAppEntry, type TimesheetRow } from "@/lib/payroll/gustoTimesheet";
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

interface GustoSetting {
  employee_id: string;
  worker_code: string | null;
  standard_weekly_hours: number | null;
}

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
  const { data: allEmployees, error: employeesError } = useQuery<Employee[]>({
    queryKey: queryKeys.payroll.employees(),
    queryFn: () => getJson("/api/payroll/employees"),
  });
  const { data: rates, error: ratesError } = useQuery<EmployeePayRate[]>({
    queryKey: queryKeys.payroll.payRates(),
    queryFn: () => getJson("/api/payroll/pay-rates"),
  });
  const { data: gustoSettings, error: settingsError } = useQuery<GustoSetting[]>({
    queryKey: queryKeys.payroll.gustoSettings(),
    queryFn: () => getJson("/api/payroll/gusto-settings"),
  });
  const loadError = employeesError ?? ratesError ?? settingsError;

  const appEntries = useMemo<TimesheetAppEntry[]>(
    () =>
      entries.map((e) => ({
        employeeId: e.employee_id,
        hours: e.effective_hours,
        bonusCents: e.effective_bonus_cents,
        paycheckTipsCents: e.effective_paycheck_tips_cents,
        reportedCashTipsCents: e.effective_reported_cash_tips_cents,
      })),
    [entries],
  );

  const built = useMemo(() => {
    if (!allEmployees || !gustoSettings) return null;
    const settingById = new Map(gustoSettings.map((g) => [g.employee_id, g]));
    return buildTimesheet(
      allEmployees.filter((e) => e.active).map((e) => {
        const g = settingById.get(e.id);
        return {
          id: e.id,
          firstName: e.first_name,
          lastName: e.last_name,
          jobTitle: e.job_title,
          workerCode: g?.worker_code ?? null,
          standardWeeklyHours: g?.standard_weekly_hours != null ? Number(g.standard_weekly_hours) : null,
        };
      }),
      appEntries,
      config.pay_period_frequency,
    );
  }, [allEmployees, gustoSettings, appEntries, config.pay_period_frequency]);

  const priced = useMemo<PricedRow[] | null>(() => {
    if (!built || !rates) return null;
    const shiftStaff = new Set(employees.map((e) => e.id));
    return built.rows.map((row) => {
      const rate = rateOn(rates, row.employeeId, period.end_date);
      // No rate of their own: shift staff are paid the configured base rate —
      // but only on hours the app tracked, never on standing hours.
      const effective = rate ?? (shiftStaff.has(row.employeeId) && row.hoursSource === "app"
        ? { pay_basis: "hourly" as const, amount_cents: config.base_rate_cents }
        : null);
      const wagesCents = effective
        ? periodWagesCents(
            effective,
            // Priced on the two-decimal hours the file carries, since that is
            // what Gusto multiplies — so each row matches Gusto to the cent.
            { regular: Math.round(row.regularHours * 100) / 100, overtime: 0, doubleOvertime: 0 },
            config.pay_period_frequency,
          )
        : null;
      return {
        row,
        rateLabel: effective ? `${describeRate(effective)}${rate ? "" : " base"}` : null,
        wagesCents,
        grossCents: wagesCents == null
          ? null
          : wagesCents + row.bonusCents + row.paycheckTipsCents + row.reportedCashTipsCents,
      };
    });
  }, [built, rates, employees, period.end_date, config.base_rate_cents, config.pay_period_frequency]);

  function download() {
    if (!built) return;
    const url = URL.createObjectURL(new Blob([built.csv], { type: "text/csv" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `gusto-timesheet-${period.end_date}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  const locked = period.status === "locked";
  const unpriced = priced?.filter((p) => p.grossCents == null).length ?? 0;
  const missingCodes = built?.missingWorkerCode ?? [];

  return (
    <div className="space-y-6 max-w-5xl">
      <Step n={1} title="Lock the pay period" done={locked}>
        {locked
          ? "Locked — hours, tips and bonus are final."
          : "Still open, so the figures below can change. Check the Summary tab, then press Lock Period above."}
      </Step>

      <Step n={2} title="Check what will be sent to Gusto">
        <p>
          Everyone on payroll, with the hours and dollars the app will send. Salaried staff show their standing
          hours; bartenders show the hours they worked.
        </p>
        {loadError && <Banner className="mt-2">{(loadError as Error).message}</Banner>}
        {missingCodes.length > 0 && (
          <Banner className="mt-2">
            No Gusto worker code for {missingCodes.map((r) => `${r.firstName} ${r.lastName}`).join(", ")}, so
            Gusto can&apos;t match {missingCodes.length === 1 ? "that row" : "those rows"}.{" "}
            <a href="/settings/payroll/config" className="text-accent hover:underline">Add worker codes →</a>
          </Banner>
        )}
        {unpriced > 0 && (
          <Banner tone="info" className="mt-2">
            {unpriced} {unpriced === 1 ? "person has" : "people have"} no pay rate, so their pay and the total
            can&apos;t be checked.{" "}
            <a href="/settings/payroll/config" className="text-accent hover:underline">Set pay rates →</a>
          </Banner>
        )}
        {priced ? <PricedTable rows={priced} unpriced={unpriced} /> : !loadError && <p className="mt-2">Loading…</p>}
      </Step>

      <Step n={3} title="Download the file and submit it in Gusto">
        <p className="mb-2">
          In Gusto, start this pay period&apos;s payroll and upload the file as the timesheet. Gusto&apos;s gross
          pay for each person should match the Gross column above — if it doesn&apos;t, stop and fix it before
          submitting.
        </p>
        <button onClick={download} disabled={!built || missingCodes.length > 0} className="btn-primary">
          Download for Gusto
        </button>
        {missingCodes.length > 0 && <span className="ml-2 text-xs text-faint">Add the missing worker codes first.</span>}
      </Step>

      <Step n={4} title="After Gusto runs payroll, upload its Payroll Journal">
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
  row: TimesheetRow;
  rateLabel: string | null;
  wagesCents: number | null;
  grossCents: number | null;
}

/** The timesheet in Gusto's row order, priced. */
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
          <th className={th}>Paycheck Tips</th>
          <th className={th}>Cash Tips</th>
          <th className={th}>Gross</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(({ row, rateLabel, wagesCents, grossCents }) => (
          <tr key={row.employeeId} className="border-b border-line">
            <td className="py-2 px-3">
              <div className="text-strong">{row.firstName} {row.lastName}</div>
              <div className="text-faint text-xs">
                {[row.title, rateLabel ?? "No pay rate", row.workerCode ?? "No worker code"].join(" · ")}
                {row.appHoursNotWritten != null &&
                  ` · ${row.appHoursNotWritten.toFixed(2)}h of shifts not added`}
              </div>
            </td>
            <td className={td}>
              {row.regularHours.toFixed(2)}
              {row.hoursSource === "standard" && <div className="text-faint text-xs font-sans">standard</div>}
            </td>
            <td className={td}>{wagesCents == null ? "—" : fmtCents(wagesCents)}</td>
            <td className={td}>{money(row.bonusCents)}</td>
            <td className={td}>{money(row.paycheckTipsCents)}</td>
            <td className={td}>{money(row.reportedCashTipsCents)}</td>
            <td className="py-2 px-3 text-right text-strong font-mono font-medium">
              {grossCents == null ? "—" : fmtCents(grossCents)}
            </td>
          </tr>
        ))}
      </tbody>
      <tfoot>
        <tr className="border-t-2 border-line-strong bg-surface-mid/40">
          <td className="py-2 px-3 text-strong text-xs font-semibold uppercase tracking-wide">
            Total{unpriced > 0 && <span className="text-faint normal-case font-normal"> (without {unpriced} unpriced)</span>}
          </td>
          <td className={td}>{sum((r) => r.row.regularHours).toFixed(2)}</td>
          <td className={td}>{fmtCents(sum((r) => r.wagesCents))}</td>
          <td className={td}>{fmtCents(sum((r) => r.row.bonusCents))}</td>
          <td className={td}>{fmtCents(sum((r) => r.row.paycheckTipsCents))}</td>
          <td className={td}>{fmtCents(sum((r) => r.row.reportedCashTipsCents))}</td>
          <td className="py-2 px-3 text-right text-strong font-mono font-semibold">{fmtCents(sum((r) => r.grossCents))}</td>
        </tr>
      </tfoot>
    </table></div>
  );
}
