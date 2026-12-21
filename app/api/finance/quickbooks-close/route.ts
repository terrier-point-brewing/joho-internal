/**
 * /api/finance/quickbooks-close — a month's journal entry for QuickBooks, and
 * the record that it was uploaded.
 *
 *   GET  ?periodEnd=YYYY-MM-DD        the stored entry for the month, if any
 *   GET  ?periodEnd=...&format=csv    that stored entry as QuickBooks' import file
 *   POST { periodEnd, action }
 *          "prepare"   build the catch-up entry from the books as they stand and store it as the draft
 *          "uploaded"  record that the draft is in QuickBooks
 *          "void"      withdraw that record (latest month only)
 *
 * The file served is always the STORED entry. Rebuilding it per download would
 * hand out a different file each time the P&L underneath moved, and the next
 * month would be measured against something QuickBooks never received.
 */
import { NextRequest, NextResponse } from "next/server";
import { requirePermission, CAP, getSessionUser } from "@/lib/auth";
import { apiError } from "@/lib/utils/api";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { monthEnd } from "@/lib/finance/manualEntries";
import { readPeriodClose } from "@/lib/finance/balances/periodCloseState";
import {
  closedPeriods,
  closesByUpload,
  earlierMonthOwed,
  journalCsv,
  loadUploadedPeriods,
  prepareJournal,
  readJournal,
} from "@/lib/finance/quickbooksClose";

export const dynamic = "force-dynamic";
// Preparing sums the P&L from inception, a year at a time.
export const maxDuration = 300;

function validPeriod(value: string | null | undefined): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && value === monthEnd(value);
}

type Admin = ReturnType<typeof createSupabaseAdminClient>;

async function closedHerePeriods(admin: Admin): Promise<Set<string>> {
  const { data, error } = await admin.from("balance_period_closes").select("period_end, action, created_at");
  if (error) throw new Error(error.message);
  return closedPeriods((data ?? []) as { period_end: string; action: "closed" | "reopened"; created_at: string }[]);
}

export async function GET(req: NextRequest) {
  try {
    await requirePermission(CAP.financeStatementsRead);
    await requirePermission(CAP.financeTransactionsRead);
  } catch (res) {
    return res as Response;
  }

  const periodEnd = req.nextUrl.searchParams.get("periodEnd");
  if (!validPeriod(periodEnd)) return apiError("periodEnd is required and must be a month end", 400);
  const wantsFile = req.nextUrl.searchParams.get("format") === "csv";

  try {
    // A month from before the upload began went to QuickBooks through Ramp's
    // sync. A journal for it would enter that spending twice, so none exists.
    if (!closesByUpload(periodEnd)) {
      if (wantsFile) return apiError("This month reached QuickBooks through Ramp's sync. A journal for it would count its spending twice.", 409);
      return NextResponse.json({ periodEnd, byUpload: false, closedHere: false, journal: null, earlierMonthOwed: null });
    }

    const admin = createSupabaseAdminClient();
    const journal = await readJournal(admin, periodEnd);

    if (wantsFile) {
      if (!journal) return apiError("Prepare the journal first.", 409);
      return new NextResponse(journalCsv(journal), {
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="quickbooks-journal-${periodEnd.slice(0, 7)}.csv"`,
          "Cache-Control": "no-store",
        },
      });
    }

    const [closedHere, uploaded] = await Promise.all([closedHerePeriods(admin), loadUploadedPeriods(admin)]);
    return NextResponse.json({
      periodEnd,
      byUpload: true,
      closedHere: closedHere.has(periodEnd),
      journal,
      earlierMonthOwed: earlierMonthOwed(periodEnd, closedHere, uploaded),
    });
  } catch (err) {
    console.error("[finance/quickbooks-close] failed", err);
    return apiError(err);
  }
}

export async function POST(req: NextRequest) {
  try { await requirePermission(CAP.financeTransactionsManage); } catch (res) { return res as Response; }

  try {
    const body = (await req.json()) as { periodEnd?: string; action?: string };
    if (!validPeriod(body.periodEnd)) return apiError("periodEnd is required and must be a month end", 400);
    const periodEnd = body.periodEnd;
    if (!closesByUpload(periodEnd)) return apiError("This month reached QuickBooks through Ramp's sync, not an upload.", 409);

    // Every write here is attributed, so it needs a real signed-in user.
    const session = await getSessionUser();
    if (!session) return apiError("Sign in again first.", 401);
    const admin = createSupabaseAdminClient();

    if (body.action === "prepare") {
      // Until the month is closed here its balances still move, and an entry
      // built from them would be out of date before it was imported.
      const close = await readPeriodClose(admin, periodEnd);
      if (!close?.closed) return apiError("Close the month here first.", 409);

      const existing = await readJournal(admin, periodEnd);
      if (existing?.status === "uploaded") return apiError("This month is already recorded as uploaded. Undo that first.", 409);

      const [closedHere, uploaded] = await Promise.all([closedHerePeriods(admin), loadUploadedPeriods(admin)]);
      const owed = earlierMonthOwed(periodEnd, closedHere, uploaded);
      if (owed) return apiError(`Upload ${owed.slice(0, 7)} first. Entries go in order.`, 409);

      const journal = await prepareJournal(admin, periodEnd, session.user.id);
      if (journal.unmappedCents !== 0) {
        return apiError("Money with no account has appeared since the last upload. Reopen the month, give every line an account, close it, then prepare again.", 409);
      }
      return NextResponse.json({ ok: true, journal: await readJournal(admin, periodEnd) });
    }

    if (body.action === "uploaded") {
      const journal = await readJournal(admin, periodEnd);
      if (!journal) return apiError("Prepare the journal first.", 409);
      if (journal.status === "uploaded") return NextResponse.json({ ok: true, journal });
      const { error } = await admin
        .from("quickbooks_journals")
        .update({ status: "uploaded", uploaded_by: session.user.id, uploaded_at: new Date().toISOString() })
        .eq("id", journal.id)
        .eq("status", "prepared");
      if (error) throw new Error(error.message);
      return NextResponse.json({ ok: true, journal: await readJournal(admin, periodEnd) });
    }

    if (body.action === "void") {
      const journal = await readJournal(admin, periodEnd);
      if (!journal || journal.status !== "uploaded") return apiError("This month is not recorded as uploaded.", 409);
      // A later entry was measured against this one. Withdrawing it from
      // underneath would leave that later entry wrong with nothing to say so.
      const uploaded = await loadUploadedPeriods(admin);
      const later = Array.from(uploaded).filter((p) => p > periodEnd).sort();
      if (later.length > 0) return apiError(`Undo ${later[later.length - 1].slice(0, 7)} first. Entries are undone newest first.`, 409);
      const { error } = await admin
        .from("quickbooks_journals")
        .update({ status: "voided", voided_by: session.user.id, voided_at: new Date().toISOString() })
        .eq("id", journal.id);
      if (error) throw new Error(error.message);
      return NextResponse.json({ ok: true, journal: null });
    }

    return apiError('action must be "prepare", "uploaded" or "void"', 400);
  } catch (err) {
    console.error("[finance/quickbooks-close] write failed", err);
    return apiError(err);
  }
}
