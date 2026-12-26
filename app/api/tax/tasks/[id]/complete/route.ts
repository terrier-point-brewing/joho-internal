/**
 * Records a filing as submitted and paid — the proof (confirmation number or
 * equivalent), the amount, the date, any note — plus who recorded it.
 *
 * This route is the gate, not the screen: it re-runs the same
 * `completionProblems` the task screen shows and refuses (422) while anything
 * is still missing, so a filing cannot be marked done by a request the screen
 * would not have sent. The amount due comes from the filing's guide, the same
 * function the screen reads.
 *
 * Finishing a filing hands it to the general manager. So does correcting one
 * they were already sent: they signed off what it said before. A filing
 * completed before reviews existed is corrected without starting one.
 */
import { NextRequest, NextResponse } from "next/server";
import { getSessionUser, requirePermission, CAP } from "@/lib/auth";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { apiError } from "@/lib/utils/api";
import { listTaskFiles } from "@/lib/tax/files";
import { emailReport } from "@/lib/tax/reviews";
import { completeTask, getTask } from "@/lib/tax/tasks";
import { completionProblems, filesNeeded, type CompletionInput } from "@/lib/tax/completeForm";
import { getFilingGuide } from "@/lib/tax/guides";
import { todayLocalDate } from "@/lib/utils/datetime";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try { await requirePermission(CAP.taxOperate); } catch (res) { return res as Response; }

  const { id } = await params;
  try {
    const session = await getSessionUser();
    if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const body = (await req.json()) as Partial<CompletionInput>;
    const input: CompletionInput = {
      confirmation_number: typeof body.confirmation_number === "string" ? body.confirmation_number.trim() : null,
      amount_paid_cents: typeof body.amount_paid_cents === "number" ? body.amount_paid_cents : null,
      submitted_on: typeof body.submitted_on === "string" ? body.submitted_on : null,
      notes: typeof body.notes === "string" && body.notes.trim() !== "" ? body.notes.trim() : null,
      warnings_acknowledged: body.warnings_acknowledged === true,
    };

    const sb = createSupabaseAdminClient();
    const existing = await getTask(sb, id);
    if (!existing) return NextResponse.json({ error: "Task not found" }, { status: 404 });

    const guide = getFilingGuide(existing.filing_key);
    const fields = existing.worksheet?.fields;
    const amountDueCents = guide && fields ? guide.amountDueCents(fields) : null;
    const problems = completionProblems(input, {
      isOpen: existing.status === "open",
      approved: existing.gm_approved_at != null,
      computed: typeof existing.worksheet?.meta?.computedAt === "string",
      warningCount: existing.worksheet?.warnings?.length ?? 0,
      amountDueCents,
      today: todayLocalDate(),
      referenceLabel: guide?.reference.label ?? "Confirmation number",
      filesAttached: (await listTaskFiles(sb, id)).length,
      filesNeeded: filesNeeded(guide, amountDueCents),
      byMail: !!guide?.mail,
    });
    if (problems.length > 0) {
      return NextResponse.json({ error: problems.join(" "), problems }, { status: 422 });
    }

    const handOff = existing.status === "open" || existing.gm_handed_off_at != null;
    const task = await completeTask(sb, id, {
      confirmation_number: input.confirmation_number,
      amount_paid_cents: input.amount_paid_cents,
      submitted_on: input.submitted_on,
      notes: input.notes,
      userId: session.user.id,
      handOff,
    });
    if (handOff) await emailReport(sb, task);
    return NextResponse.json(task);
  } catch (err) {
    return apiError(err);
  }
}
