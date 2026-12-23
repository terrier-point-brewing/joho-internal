/**
 * /api/finance/quickbooks-close — a month's journal entry for QuickBooks, and
 * the record that it was uploaded.
 *
 *   GET  ?periodEnd=YYYY-MM-DD        the stored entry for the month, if any
 *   GET  ?periodEnd=...&format=csv    that stored entry as QuickBooks' import file
 *   POST { periodEnd, action }
 *          "trial-balance"  starting month only: store QuickBooks' own trial balance ({ csv, fileName })
 *          "empty-start"    starting month only: record that QuickBooks was reset and holds nothing
 *          "prepare"        build the entry from the books as they stand and store it as the draft
 *          "uploaded"       record that the draft is in QuickBooks
 *          "void"           withdraw that record (latest month only)
 *
 * The starting month (December 2026) is the one month whose entry is measured
 * against QuickBooks' own trial balance, uploaded here, and not against earlier
 * entries. Every month after is measured from it.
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
  BASELINE_PERIOD,
  closedPeriods,
  closesByUpload,
  earlierMonthOwed,
  isStartingPeriod,
  journalCsv,
  journalKindFor,
  loadAccounts,
  loadUploadedPeriods,
  prepareJournal,
  prepareStartingEntry,
  readJournal,
  readTrialBalance,
  saveEmptyStartingPoint,
  saveTrialBalance,
  type StoredTrialBalance,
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

/** A trial balance is a page or two of text. Anything near this is the wrong file. */
const MAX_TRIAL_BALANCE_CHARS = 1_000_000;

/** What the screen needs to show about the uploaded trial balance, without its every line. */
function summariseTrialBalance(tb: StoredTrialBalance | null) {
  if (!tb) return null;
  const withBalance = tb.lines.filter((l) => l.debitCents !== 0 || l.creditCents !== 0);
  return {
    fileName: tb.fileName,
    // No accounts at all: recorded as reset, not read from a file.
    empty: tb.lines.length === 0,
    uploadedAt: tb.uploadedAt,
    accounts: withBalance.length,
    totalCents: withBalance.reduce((sum, l) => sum + l.debitCents, 0),
    quickbooksOnly: withBalance.filter((l) => !l.coaId).map((l) => ({ name: l.name, debitCents: l.debitCents, creditCents: l.creditCents })),
  };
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
    // A month before the starting month is already inside the starting entry,
    // which is taken from QuickBooks' balances at the end of that month. A
    // journal of its own would enter it twice, so none exists.
    if (!closesByUpload(periodEnd)) {
      if (wantsFile) return apiError("This month is already inside the starting entry. A journal of its own would count it twice.", 409);
      return NextResponse.json({ periodEnd, byUpload: false, starting: false, closedHere: false, journal: null, earlierMonthOwed: null, trialBalance: null });
    }

    const admin = createSupabaseAdminClient();
    const starting = isStartingPeriod(periodEnd);
    const journal = await readJournal(admin, periodEnd, journalKindFor(periodEnd));

    if (wantsFile) {
      if (!journal) return apiError("Prepare the journal first.", 409);
      // The chart says which lines sit on receivables or payables and so need a name in QuickBooks.
      return new NextResponse(journalCsv(journal, await loadAccounts(admin)), {
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="quickbooks-${starting ? "starting-entry" : "journal"}-${periodEnd.slice(0, 7)}.csv"`,
          "Cache-Control": "no-store",
        },
      });
    }

    const [closedHere, uploaded, trialBalance] = await Promise.all([
      closedHerePeriods(admin),
      loadUploadedPeriods(admin),
      starting ? readTrialBalance(admin) : Promise.resolve(null),
    ]);
    return NextResponse.json({
      periodEnd,
      byUpload: true,
      starting,
      closedHere: closedHere.has(periodEnd),
      journal,
      // The starting entry is owed before any month, closed here yet or not.
      earlierMonthOwed: !starting && !uploaded.has(BASELINE_PERIOD) ? BASELINE_PERIOD : earlierMonthOwed(periodEnd, closedHere, uploaded),
      trialBalance: summariseTrialBalance(trialBalance),
    });
  } catch (err) {
    console.error("[finance/quickbooks-close] failed", err);
    return apiError(err);
  }
}

export async function POST(req: NextRequest) {
  try { await requirePermission(CAP.financeTransactionsManage); } catch (res) { return res as Response; }

  try {
    const body = (await req.json()) as { periodEnd?: string; action?: string; csv?: string; fileName?: string };
    if (!validPeriod(body.periodEnd)) return apiError("periodEnd is required and must be a month end", 400);
    const periodEnd = body.periodEnd;
    if (!closesByUpload(periodEnd)) return apiError("This month is already inside the starting entry, so it has no upload of its own.", 409);
    const starting = isStartingPeriod(periodEnd);
    const kind = journalKindFor(periodEnd);

    // Every write here is attributed, so it needs a real signed-in user.
    const session = await getSessionUser();
    if (!session) return apiError("Sign in again first.", 401);
    const admin = createSupabaseAdminClient();

    if (body.action === "trial-balance") {
      if (!starting) return apiError("QuickBooks' trial balance is only needed once, for the starting month.", 409);
      if (typeof body.csv !== "string" || body.csv.trim() === "") return apiError("Choose the trial balance file first.", 400);
      if (body.csv.length > MAX_TRIAL_BALANCE_CHARS) return apiError("That file is far too large to be a trial balance.", 400);
      const existing = await readJournal(admin, periodEnd, kind);
      // Every later month is measured from this. Swapping it after the starting
      // entry went in would move that starting point with nothing to say so.
      if (existing?.status === "uploaded") return apiError("The starting entry is already recorded as imported. Undo that first.", 409);
      try {
        const saved = await saveTrialBalance(admin, body.csv, typeof body.fileName === "string" ? body.fileName.slice(0, 200) : null, session.user.id);
        return NextResponse.json({ ok: true, trialBalance: summariseTrialBalance(saved) });
      } catch (err) {
        // A file that is not a trial balance is the reader's to fix, in the words parseTrialBalance chose.
        if (err instanceof Error && /trial balance|No accounts were found/i.test(err.message)) return apiError(err.message, 400);
        throw err;
      }
    }

    if (body.action === "empty-start") {
      if (!starting) return apiError("The starting point is only set once, for the starting month.", 409);
      const existing = await readJournal(admin, periodEnd, kind);
      if (existing?.status === "uploaded") return apiError("The starting entry is already recorded as imported. Undo that first.", 409);
      const saved = await saveEmptyStartingPoint(admin, session.user.id);
      return NextResponse.json({ ok: true, trialBalance: summariseTrialBalance(saved) });
    }

    if (body.action === "prepare") {
      // Until the month is closed here its balances still move, and an entry
      // built from them would be out of date before it was imported.
      const close = await readPeriodClose(admin, periodEnd);
      if (!close?.closed) return apiError("Close the month here first.", 409);

      const existing = await readJournal(admin, periodEnd, kind);
      if (existing?.status === "uploaded") return apiError("This month is already recorded as uploaded. Undo that first.", 409);

      if (starting) {
        if (!(await readTrialBalance(admin))) return apiError("Upload QuickBooks' trial balance first.", 409);
        await prepareStartingEntry(admin, session.user.id);
        return NextResponse.json({ ok: true, journal: await readJournal(admin, periodEnd, kind) });
      }

      const [closedHere, uploaded] = await Promise.all([closedHerePeriods(admin), loadUploadedPeriods(admin)]);
      // Without the starting entry there is nothing true to measure a month from.
      if (!uploaded.has(BASELINE_PERIOD)) return apiError(`Do the starting entry on ${BASELINE_PERIOD.slice(0, 7)} first. Every month is measured from it.`, 409);
      const owed = earlierMonthOwed(periodEnd, closedHere, uploaded);
      if (owed) return apiError(`Upload ${owed.slice(0, 7)} first. Entries go in order.`, 409);

      const journal = await prepareJournal(admin, periodEnd, session.user.id);
      if (journal.unmappedCents !== 0) {
        return apiError("Money with no account has appeared since the last upload. Reopen the month, give every line an account, close it, then prepare again.", 409);
      }
      return NextResponse.json({ ok: true, journal: await readJournal(admin, periodEnd, kind) });
    }

    if (body.action === "uploaded") {
      const journal = await readJournal(admin, periodEnd, kind);
      if (!journal) return apiError("Prepare the journal first.", 409);
      if (journal.status === "uploaded") return NextResponse.json({ ok: true, journal });
      const { error } = await admin
        .from("quickbooks_journals")
        .update({ status: "uploaded", uploaded_by: session.user.id, uploaded_at: new Date().toISOString() })
        .eq("id", journal.id)
        .eq("status", "prepared");
      if (error) throw new Error(error.message);
      return NextResponse.json({ ok: true, journal: await readJournal(admin, periodEnd, kind) });
    }

    if (body.action === "void") {
      const journal = await readJournal(admin, periodEnd, kind);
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

    return apiError('action must be "trial-balance", "empty-start", "prepare", "uploaded" or "void"', 400);
  } catch (err) {
    console.error("[finance/quickbooks-close] write failed", err);
    return apiError(err);
  }
}
