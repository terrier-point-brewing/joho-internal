"use client";

import { useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useHomeAlerts } from "@/app/home/useHomeAlerts";
import { CHECKLISTS, checklistStatus, type StepStatus } from "@/lib/alerts/checklists";

/**
 * The checklist, following its owner around the app.
 *
 * Home lists what to do; the work happens on other screens. Without this, every
 * item is a round trip: open it from Home, fix it, go back to Home to find the
 * next one. The dock keeps the list one click away on every screen and names
 * the next thing, so a person can go from item to item and never return.
 *
 * It reads the same cache entry as Home (useHomeAlerts), which re-checks on
 * every change of screen, every saved change and every return to the tab — an
 * item finished on this screen is gone from the dock by the time it is looked
 * at. Shown only to someone who owns a checklist, and not on Home itself,
 * where the whole list is already on the page.
 */
export default function ChecklistDock() {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const { data } = useHomeAlerts();

  const hidden =
    pathname === "/home" || pathname.startsWith("/login") || pathname.startsWith("/auth") || pathname.startsWith("/partner");
  if (hidden || !data || data.checklists.length === 0) return null;

  const lists = data.checklists.map((key) => ({ checklist: CHECKLISTS[key], steps: checklistStatus(CHECKLISTS[key], data.groups) }));
  const all = lists.flatMap((l) => l.steps);
  const left = all.reduce((n, s) => n + s.count, 0);
  const urgent = all.some((s) => s.state === "urgent");
  const next = all.flatMap((s) => s.groups.flatMap((g) => g.items))[0];

  const tone = left === 0 ? "border-success-border text-success" : urgent ? "border-danger-border text-danger" : "border-info-border text-info";

  return (
    <div className="fixed right-4 z-40 bottom-[calc(var(--mobile-nav-space)+0.75rem)] md:bottom-4 flex flex-col items-end gap-2 print:hidden">
      {open && (
        <div className="w-80 max-w-[calc(100vw-2rem)] max-h-[60vh] overflow-y-auto rounded-lg border border-line bg-surface shadow-lg">
          {next && (
            <Link href={next.href} className="block border-b border-line/60 px-3 py-2 hover:bg-surface-mid">
              <span className="block text-xs text-muted">Next up</span>
              <span className="block text-sm text-strong">{next.title}</span>
            </Link>
          )}
          {lists.map(({ checklist, steps }) => (
            <div key={checklist.key} className="px-3 py-2">
              <div className="text-xs font-semibold uppercase tracking-wide text-secondary">{checklist.label}</div>
              <ol className="mt-1 flex flex-col">
                {steps.map((s, i) => <DockStep key={s.step.key} index={i + 1} status={s} />)}
              </ol>
            </div>
          ))}
          <Link href="/home" className="block border-t border-line/60 px-3 py-2 text-xs text-muted hover:text-body">
            Open the full list →
          </Link>
        </div>
      )}
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={`rounded-full border bg-surface px-3 py-1.5 text-xs font-medium shadow-lg ${tone}`}
      >
        {left === 0 ? "Checklist · all done" : `Checklist · ${left} to do`}
      </button>
    </div>
  );
}

function DockStep({ index, status }: { index: number; status: StepStatus }) {
  const { step, state, count, groups } = status;
  const first = groups.flatMap((g) => g.items)[0];
  const done = state === "done";
  const mark = done ? "text-success" : state === "urgent" ? "text-danger" : state === "no_access" ? "text-faint" : "text-info";
  const body = (
    <span className="flex items-baseline gap-2 py-1">
      <span aria-hidden className={`w-4 shrink-0 text-xs font-semibold ${mark}`}>{done ? "✓" : index}</span>
      <span className={`min-w-0 flex-1 text-sm ${done ? "text-muted" : "text-body"}`}>{step.title}</span>
      {count > 0 && <span className={`text-xs font-mono ${mark}`}>{count}</span>}
    </span>
  );
  return <li>{first ? <Link href={first.href} className="block hover:text-strong">{body}</Link> : body}</li>;
}
