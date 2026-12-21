/**
 * Taproom alerts: the hours behind a pay period, clock-outs nobody made, and
 * the cash in the drawer. The taproom manager's half of payroll and banking.
 */
import { CAP } from "@/lib/auth/capabilities";
import { squareLocationId, squarePostAll } from "@/lib/square/client";
import { cashAttention, loadCashDeposits } from "@/lib/taproom/cashDeposits";
import { loadSquareSetup } from "@/lib/production/squareSetupData";
import { findLinkFindings } from "@/lib/square/linkHealth";
import type { AlertItem, AlertSource } from "../types";
import { agedSeverity, dollars, isoDate, periodLabel, shortDate } from "./helpers";

// ── Hours for payroll ────────────────────────────────────────────────────────
// An open pay period that has ended, or ends tomorrow. The hours live in
// Square; the period page is where they are read back and checked. Nothing is
// raised mid-period, because nothing can be finished then.

export const payrollHours: AlertSource = {
  key: "payroll-hours",
  label: "Hours to check for payroll",
  section: "taproom",
  href: "/taproom/payroll",
  requires: CAP.payrollOperate,
  async load(admin, { today }) {
    const { data, error } = await admin
      .from("pay_periods")
      .select("id, start_date, end_date, due_date")
      .eq("status", "open")
      .order("start_date", { ascending: true });
    if (error) throw new Error(error.message);
    type Row = { id: string; start_date: string; end_date: string; due_date: string | null };

    const items: AlertItem[] = [];
    for (const p of (data ?? []) as Row[]) {
      const ended = today > p.end_date;
      const endsTomorrow = !ended && daysUntil(today, p.end_date) <= 1;
      if (!ended && !endsTomorrow) continue;
      items.push({
        key: `payroll-hours:${p.id}`,
        title: ended
          ? `Check the hours for ${periodLabel(p.start_date, p.end_date)}`
          : `The pay period ${periodLabel(p.start_date, p.end_date)} is about to end`,
        detail:
          `${p.due_date ? `Payroll is due ${shortDate(p.due_date)}. ` : ""}` +
          `Fix any missing or wrong shifts in Square, then read the period through here. Finance locks it and runs payroll once it is right.`,
        href: `/taproom/payroll/${p.id}`,
        severity: p.due_date && today >= p.due_date ? "danger" : "info",
        when: p.due_date ?? p.end_date,
      });
    }
    return items;
  },
};

function daysUntil(today: string, date: string): number {
  return Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
}

// ── Clock-outs nobody made ───────────────────────────────────────────────────
// Read live from Square: a shift still open long after anyone would be on it.
// Square counts no hours for an open shift, so the person is short on payday
// until somebody closes it. Its own source so that Square being unreachable
// says "could not check" here and leaves the pay-period item above standing.

/** A shift open this long is a missed clock-out, not somebody at work. */
const STALE_SHIFT_HOURS = 16;

interface OpenShift { id: string; employee_id: string; start_at: string }

export const openShifts: AlertSource = {
  key: "square-open-shifts",
  label: "Clock-outs to fix in Square",
  section: "taproom",
  href: "/taproom/payroll",
  requires: CAP.payrollOperate,
  async load(admin, { today }) {
    const shifts = await squarePostAll<OpenShift>("/labor/shifts/search", "shifts", {
      query: { filter: { location_ids: [squareLocationId()], status: "OPEN" } },
    });
    const cutoff = Date.now() - STALE_SHIFT_HOURS * 3_600_000;
    const stale = shifts.filter((s) => Date.parse(s.start_at) < cutoff);
    if (stale.length === 0) return [];

    const { data, error } = await admin
      .from("employees")
      .select("first_name, last_name, square_team_member_id")
      .in("square_team_member_id", Array.from(new Set(stale.map((s) => s.employee_id))));
    if (error) throw new Error(error.message);
    const name = new Map(
      ((data ?? []) as { first_name: string; last_name: string; square_team_member_id: string }[])
        .map((e) => [e.square_team_member_id, `${e.first_name} ${e.last_name}`.trim()]),
    );

    return stale.map((s) => ({
      key: `open-shift:${s.id}`,
      title: `${name.get(s.employee_id) ?? "Someone"} is still clocked in from ${shortDate(s.start_at.slice(0, 10))}`,
      detail: "Square counts no hours for a shift that was never closed. Set the clock-out time in Square.",
      href: "/taproom/payroll",
      severity: agedSeverity(s.start_at, today, 3),
      when: isoDate(s.start_at),
    }));
  },
};

// ── Cash to count and deposit ────────────────────────────────────────────────

export const cashDeposit: AlertSource = {
  key: "cash-deposit",
  label: "Cash to count and deposit",
  section: "taproom",
  href: "/taproom/cash",
  requires: CAP.cashDepositsRecord,
  async load(admin, { today }) {
    const deposits = await loadCashDeposits(admin);
    return cashAttention(deposits, today).map((a): AlertItem => {
      if (a.kind === "not_deposited") {
        return {
          key: `cash-not-deposited:${a.deposit.id}`,
          title: `${dollars(a.deposit.counted_cents)} counted and not yet deposited`,
          detail: `Cash for ${periodLabel(a.deposit.covers_from, a.deposit.covers_through)}. Deposit it at the ATM with the employee deposit card, then enter the date.`,
          href: "/taproom/cash",
          severity: a.urgent ? "danger" : "info",
          when: isoDate(a.deposit.created_at),
        };
      }
      if (a.kind === "not_in_bank") {
        return {
          key: `cash-not-in-bank:${a.deposit.id}`,
          title: `${dollars(a.deposit.counted_cents)} deposited ${shortDate(a.deposit.deposited_on!)} has not reached the bank`,
          detail: "No deposit of that amount has appeared on the Chase feed. Check the ATM receipt against the amount entered.",
          href: "/taproom/cash",
          severity: "danger",
          when: a.deposit.deposited_on,
        };
      }
      return {
        key: "cash-count-due",
        title: a.since ? `Cash has not been deposited since ${shortDate(a.since)}` : "No cash deposit has been recorded yet",
        detail: "Count the drawer, deposit it at the ATM with the employee deposit card, and record the amount.",
        href: "/taproom/cash",
        severity: a.urgent ? "danger" : "info",
        when: a.dueOn,
      };
    });
  },
};

// ── Beers to set up in Square ────────────────────────────────────────────────
// The handover from the brewer to the taproom manager. A beer appears the
// moment its recipe has a packaging with no Square item behind it, and leaves
// when the last one is linked or marked as not sold in Square. Nothing is
// stored: this is the Square Item Mappings grid, read for its gaps.

export const squareSetup: AlertSource = {
  key: "square-setup",
  label: "Beers to set up in Square",
  section: "taproom",
  href: "/settings/catalog?setup=1",
  requires: CAP.catalogOperate,
  async load(admin) {
    const { pending } = await loadSquareSetup(admin);
    return pending.map((beer): AlertItem => {
      const ready = beer.missing.filter((m) => m.hasMatch).length;
      const toCreate = beer.missing.length - ready;
      const parts: string[] = [];
      if (toCreate > 0) parts.push(`${toCreate} to create in Square (${list(beer.missing.filter((m) => !m.hasMatch).map((m) => m.label))})`);
      if (ready > 0) parts.push(`${ready} already there and waiting for you to confirm the link`);
      return {
        key: `square-setup:${beer.recipeId}`,
        title: toCreate > 0 ? `Set up ${beer.recipeName} in Square` : `Confirm the Square links for ${beer.recipeName}`,
        detail: `${parts.join("; ")}. Open it for the exact names to type.`,
        href: `/settings/catalog?setup=1&q=${encodeURIComponent(beer.recipeName)}`,
        severity: "info",
      };
    });
  },
};

function list(labels: string[]): string {
  const unique = [...new Set(labels)];
  return unique.length > 4 ? `${unique.slice(0, 4).join(", ")} and ${unique.length - 4} more` : unique.join(", ");
}

// ── Square links that are quietly wrong ──────────────────────────────────────
// Not dead links (Settings reports those): links that still resolve but cannot
// be doing what anyone meant. See the notes in lib/square/linkHealth.ts for
// which checks are faults, and why the judgement calls stay off this list.

export const squareLinkFaults: AlertSource = {
  key: "square-link-faults",
  label: "Square links to fix",
  section: "taproom",
  href: "/settings/catalog",
  requires: CAP.catalogOperate,
  async load(admin) {
    const found = await findLinkFindings(admin);
    const href = (beer: string) => `/settings/catalog?q=${encodeURIComponent(beer)}`;
    return [
      ...found.archived.map((a): AlertItem => ({
        key: `square-archived:${a.linkId}`,
        title: `${a.beer} is linked to an archived Square item`,
        detail: `${a.squareName} is archived in Square, so it cannot be sold and its count means nothing. Link the ${a.packaging} to the item in use, or un-archive it in Square.`,
        href: href(a.beer),
        severity: "info",
      })),
      ...found.undeclared.map((u): AlertItem => ({
        key: `square-undeclared:${u.recipeId}:${u.squareName}`,
        title: `${u.beer}: ${u.packagings} packagings sell from one Square button`,
        detail: `${u.squareName} is linked from ${u.packagings} packagings and nothing says that is intended, so a sale cannot tell which one to take stock from. Open one and choose to move it or to sell both from the same button.`,
        href: href(u.beer),
        severity: "info",
      })),
    ];
  },
};

export const TAPROOM_SOURCES: AlertSource[] = [payrollHours, openShifts, cashDeposit, squareSetup, squareLinkFaults];
