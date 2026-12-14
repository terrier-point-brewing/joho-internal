"use client";

// Finance → Payroll → Trends. Presentation only: every number is derived from
// the PayPeriodSummary rows the periods table shows (lib/payroll/trends.ts).

import { useMemo } from "react";
import {
  ResponsiveContainer, ComposedChart, Bar, Line,
  XAxis, YAxis, CartesianGrid, Tooltip, ReferenceLine,
} from "recharts";
import Card from "@/app/components/ui/Card";
import { formatCurrency, formatNumber } from "@/lib/format";
import { buildTrendPoints, trendStat, type TrendPoint, type TrendStat } from "@/lib/payroll/trends";
import type { PayPeriodSummary } from "@/lib/payroll/types";

type Fmt = (v: number) => string;
const usd0: Fmt = (v) => formatCurrency(v, 0);
const usd2: Fmt = (v) => formatCurrency(v, 2);
const pct1: Fmt = (v) => `${formatNumber(v, 1)}%`;
const pts1: Fmt = (v) => `${formatNumber(v, 1)} pts`;
const hrs: Fmt = (v) => `${formatNumber(v, 1)} h`;
const axisUsd: Fmt = (v) => (Math.abs(v) >= 1000 ? `$${formatNumber(v / 1000, v % 1000 === 0 ? 0 : 1)}k` : `$${formatNumber(v, 0)}`);

interface Series {
  key: keyof TrendPoint;
  label: string;
  color: string;
  kind: "bar" | "line";
}

function Tile({
  label, stat, fmt, changeFmt = fmt, hint,
}: {
  label: string;
  stat: TrendStat;
  fmt: Fmt;
  /** A change in a percentage is points, not percent. */
  changeFmt?: Fmt;
  hint: string;
}) {
  const { latest, change, average } = stat;
  return (
    <Card title={hint}>
      <div className="text-xs text-muted">{label}</div>
      <div className="mt-1 text-xl font-semibold text-strong tabular-nums">{latest === null ? "—" : fmt(latest)}</div>
      <div className="mt-1 text-xs text-secondary tabular-nums">
        {change === null ? (
          <span className="text-faint">No prior period</span>
        ) : (
          <span>
            {change > 0 ? "▲" : change < 0 ? "▼" : "•"} {changeFmt(Math.abs(change))} vs prior
          </span>
        )}
        {average !== null && <span className="text-muted"> · avg {fmt(average)}</span>}
      </div>
    </Card>
  );
}

function TrendTooltip({
  active, payload, series, fmt, extra,
}: {
  active?: boolean;
  payload?: { payload: TrendPoint }[];
  series: Series[];
  fmt: Fmt;
  extra?: (p: TrendPoint) => { label: string; value: string }[];
}) {
  const point = payload?.[0]?.payload;
  if (!active || !point) return null;
  const rows = [
    ...series.map((s) => {
      const v = point[s.key] as number | null;
      return { label: s.label, value: v === null ? "—" : fmt(v), color: s.color };
    }),
    ...(extra?.(point) ?? []).map((r) => ({ ...r, color: undefined as string | undefined })),
  ];
  return (
    <div className="bg-surface-mid border border-line-strong rounded px-3 py-2 text-xs shadow-lg">
      <div className="text-body font-medium mb-1">{point.range}</div>
      {rows.map((r) => (
        <div key={r.label} className="flex justify-between gap-4 text-secondary">
          <span className="flex items-center gap-1.5">
            {r.color && <span className="w-2 h-2 rounded-sm inline-block" style={{ background: r.color }} />}
            {r.label}
          </span>
          <span className="tabular-nums text-strong">{r.value}</span>
        </div>
      ))}
    </div>
  );
}

function TrendCard({
  title, note, points, series, fmt, axisFmt = fmt, stacked = false, average, extra,
}: {
  title: string;
  note: string;
  points: TrendPoint[];
  series: Series[];
  fmt: Fmt;
  axisFmt?: Fmt;
  stacked?: boolean;
  /** Draws a dashed all-period average line. */
  average?: number | null;
  extra?: (p: TrendPoint) => { label: string; value: string }[];
}) {
  return (
    <Card>
      <h3 className="text-sm font-medium text-strong">{title}</h3>
      <p className="text-xs text-muted mt-0.5 mb-3">{note}</p>
      <div className="chart-box">
        <ResponsiveContainer width="100%" height="100%">
          <ComposedChart data={points} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="#3f3f46" vertical={false} />
            <XAxis dataKey="label" tick={{ fill: "#a1a1aa", fontSize: 11 }} axisLine={false} tickLine={false} minTickGap={16} />
            <YAxis tickFormatter={axisFmt} tick={{ fill: "#a1a1aa", fontSize: 11 }} axisLine={false} tickLine={false} width={48} />
            <Tooltip cursor={{ fill: "#27272a", opacity: 0.4 }} content={<TrendTooltip series={series} fmt={fmt} extra={extra} />} />
            {average != null && <ReferenceLine y={average} stroke="#71717a" strokeDasharray="4 4" />}
            {series.map((s) =>
              s.kind === "bar" ? (
                <Bar key={s.key} dataKey={s.key} name={s.label} fill={s.color} stackId={stacked ? "a" : undefined} isAnimationActive={false} />
              ) : (
                <Line
                  key={s.key}
                  type="linear"
                  dataKey={s.key}
                  name={s.label}
                  stroke={s.color}
                  strokeWidth={2}
                  dot={{ r: 3, fill: s.color, strokeWidth: 0 }}
                  activeDot={{ r: 4 }}
                  connectNulls
                  isAnimationActive={false}
                />
              ),
            )}
          </ComposedChart>
        </ResponsiveContainer>
      </div>
      {(series.length > 1 || average != null) && (
        <div className="scroll-x flex sm:flex-wrap gap-3 mt-2">
          {series.length > 1 &&
            series.map((s) => (
              <span key={s.key} className="flex shrink-0 items-center gap-1.5 text-xs text-secondary whitespace-nowrap">
                <span className="w-2.5 h-2.5 rounded-sm inline-block" style={{ background: s.color }} />
                {s.label}
              </span>
            ))}
          {average != null && (
            <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted whitespace-nowrap">
              <span className="w-3 border-t border-dashed border-text-muted inline-block" />
              Average {fmt(average)}
            </span>
          )}
        </div>
      )}
    </Card>
  );
}

const COST_SERIES: Series[] = [
  { key: "taproomWages", label: "Taproom wages", color: "#f59e0b", kind: "bar" },
  { key: "salariedWages", label: "Salaried wages", color: "#60a5fa", kind: "bar" },
  { key: "tips", label: "Tips", color: "#4ade80", kind: "bar" },
  { key: "employerTax", label: "Employer taxes", color: "#a78bfa", kind: "bar" },
];
const LABOUR_SERIES: Series[] = [{ key: "labourPct", label: "Labour % of sales", color: "#f59e0b", kind: "line" }];
const HOURS_SERIES: Series[] = [{ key: "hours", label: "Hours worked", color: "#60a5fa", kind: "bar" }];
const EARN_SERIES: Series[] = [
  { key: "hourlyEarnings", label: "Pay + tips per hour", color: "#f59e0b", kind: "line" },
  { key: "tipsPerHour", label: "Tips per hour", color: "#4ade80", kind: "line" },
];

export default function PayrollTrends({ periods }: { periods: PayPeriodSummary[] }) {
  const points = useMemo(() => buildTrendPoints(periods), [periods]);

  if (points.length === 0) {
    return (
      <p className="text-faint text-sm py-8 text-center">
        Nothing to chart yet — a period appears here once it is locked and its Gusto report is uploaded.
      </p>
    );
  }

  const labour = trendStat(points, (p) => p.labourPct);
  const cost = trendStat(points, (p) => p.totalCost);
  const hours = trendStat(points, (p) => p.hours);
  const earn = trendStat(points, (p) => p.hourlyEarnings);
  const latest = points[points.length - 1];

  return (
    <div>
      <p className="text-xs text-muted mb-3">
        {points.length} locked pay periods with a Gusto report · latest {latest.range}
      </p>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-4">
        <Tile label="Labour % of taproom sales" stat={labour} fmt={pct1} changeFmt={pts1} hint="Taproom wages ÷ taproom net sales. Tips and employer taxes are not in it." />
        <Tile label="Total payroll cost" stat={cost} fmt={usd0} hint="What Gusto says the period cost — the periods table's Total." />
        <Tile label="Taproom hours" stat={hours} fmt={hrs} hint="Hours worked on Square shifts, as locked." />
        <Tile label="Pay + tips per hour" stat={earn} fmt={usd2} hint="Base pay, bonus, paycheck tips and cash tips ÷ hours worked." />
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <TrendCard
          title="Labour as a share of taproom sales"
          note="Taproom wages ÷ taproom net sales. Tips and employer taxes are left out."
          points={points}
          series={LABOUR_SERIES}
          fmt={pct1}
          axisFmt={(v) => `${formatNumber(v, 0)}%`}
          average={labour.average}
          extra={(p) => [
            { label: "Taproom wages", value: usd0(p.taproomWages) },
            { label: "Taproom sales", value: p.sales === null ? "—" : usd0(p.sales) },
            { label: "Sales per hour", value: p.salesPerHour === null ? "—" : usd0(p.salesPerHour) },
          ]}
        />
        <TrendCard
          title="Payroll cost"
          note="What Gusto says each period cost. The four parts add up to the table's Total."
          points={points}
          series={COST_SERIES}
          fmt={usd0}
          axisFmt={axisUsd}
          stacked
          extra={(p) => [{ label: "Total", value: usd0(p.totalCost) }]}
        />
        <TrendCard
          title="Taproom hours"
          note="Hours worked on Square shifts, as locked."
          points={points}
          series={HOURS_SERIES}
          fmt={hrs}
          axisFmt={(v) => formatNumber(v, 0)}
          average={hours.average}
          extra={(p) => [{ label: "Staff paid", value: String(p.staff) }]}
        />
        <TrendCard
          title="What an hour pays"
          note="Base pay, bonus and all tips ÷ hours worked — and the tips part on its own."
          points={points}
          series={EARN_SERIES}
          fmt={usd2}
          axisFmt={axisUsd}
        />
      </div>
    </div>
  );
}
