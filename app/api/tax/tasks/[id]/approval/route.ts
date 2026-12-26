/**
 * The finance controller's side of the general manager's approval.
 * POST sends the return for approval, which locks its figures and forms.
 * DELETE takes it back to change something, which also discards an approval
 * already given: the general manager approved what it said before.
 */
import { NextRequest, NextResponse } from "next/server";
import { requirePermission, CAP, type Session } from "@/lib/auth";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { apiError } from "@/lib/utils/api";
import { listTaskFiles } from "@/lib/tax/files";
import { getFilingGuide } from "@/lib/tax/guides";
import { approvalRequestProblems, formsNeeded } from "@/lib/tax/managerReview";
import { emailReport, requestApproval, withdrawApproval } from "@/lib/tax/reviews";
import { getTask } from "@/lib/tax/tasks";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

const MOVED_ON = "This return has moved on since you opened it. Reload the page.";

export async function POST(req: NextRequest, { params }: Params) {
  let session: Session;
  try { session = await requirePermission(CAP.taxOperate); } catch (res) { return res as Response; }

  const { id } = await params;
  try {
    const body = (await req.json().catch(() => ({}))) as { warnings_acknowledged?: unknown };
    const sb = createSupabaseAdminClient();
    const task = await getTask(sb, id);
    if (!task) return NextResponse.json({ error: "Task not found" }, { status: 404 });

    const guide = getFilingGuide(task.filing_key);
    const problems = approvalRequestProblems({
      computed: typeof task.worksheet?.meta?.computedAt === "string",
      warningCount: task.worksheet?.warnings?.length ?? 0,
      warningsAcknowledged: body.warnings_acknowledged === true,
      filesAttached: (await listTaskFiles(sb, id)).length,
      formsNeeded: formsNeeded(guide),
    });
    if (problems.length > 0) return NextResponse.json({ error: problems.join(" ") }, { status: 422 });

    const updated = await requestApproval(sb, id, session.user.id);
    if (!updated) return NextResponse.json({ error: MOVED_ON }, { status: 409 });
    await emailReport(sb, updated);
    return NextResponse.json(updated);
  } catch (err) {
    return apiError(err);
  }
}

export async function DELETE(_req: NextRequest, { params }: Params) {
  try { await requirePermission(CAP.taxOperate); } catch (res) { return res as Response; }

  const { id } = await params;
  try {
    const updated = await withdrawApproval(createSupabaseAdminClient(), id);
    if (!updated) return NextResponse.json({ error: MOVED_ON }, { status: 409 });
    return NextResponse.json(updated);
  } catch (err) {
    return apiError(err);
  }
}
