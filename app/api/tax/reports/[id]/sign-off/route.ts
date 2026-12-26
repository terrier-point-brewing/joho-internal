/**
 * The general manager signs off a finished return, with the date they posted
 * it when it goes by mail. Its own scope, which finance does not hold: the
 * person who filed a return is not the one who reviews it.
 */
import { NextRequest, NextResponse } from "next/server";
import { requirePermission, CAP, type Session } from "@/lib/auth";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { apiError } from "@/lib/utils/api";
import { todayLocalDate } from "@/lib/utils/datetime";
import { getFilingGuide } from "@/lib/tax/guides";
import { signOffProblems } from "@/lib/tax/managerReview";
import { buildReport, signOffTask } from "@/lib/tax/reviews";
import { getTask } from "@/lib/tax/tasks";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  let session: Session;
  try { session = await requirePermission(CAP.taxSignoff); } catch (res) { return res as Response; }

  const { id } = await params;
  try {
    const body = (await req.json()) as { handed_off_at?: unknown; mailed_on?: unknown };
    const sb = createSupabaseAdminClient();
    const task = await getTask(sb, id);
    if (!task || !task.gm_handed_off_at) {
      return NextResponse.json({ error: "There is no report for this return yet." }, { status: 404 });
    }

    const byMail = !!getFilingGuide(task.filing_key)?.mail;
    const mailedOn = byMail && typeof body.mailed_on === "string" ? body.mailed_on : null;
    const problems = signOffProblems({ mailed_on: mailedOn }, { byMail, today: todayLocalDate() });
    if (problems.length > 0) return NextResponse.json({ error: problems.join(" ") }, { status: 422 });

    const updated =
      typeof body.handed_off_at === "string"
        ? await signOffTask(sb, id, { handedOffAt: body.handed_off_at, mailedOn, userId: session.user.id })
        : null;
    if (!updated) {
      return NextResponse.json(
        { error: "This report has changed since you opened it. Reload the page and read it again before signing off." },
        { status: 409 },
      );
    }
    return NextResponse.json(await buildReport(sb, updated));
  } catch (err) {
    return apiError(err);
  }
}
