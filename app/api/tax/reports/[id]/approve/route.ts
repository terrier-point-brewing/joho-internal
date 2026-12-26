/**
 * The general manager approves a return before it is submitted. This is their
 * digital signature: it records who and when, on figures that cannot change
 * while it stands, and nothing can be recorded as filed without it.
 */
import { NextRequest, NextResponse } from "next/server";
import { requirePermission, CAP, type Session } from "@/lib/auth";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { apiError } from "@/lib/utils/api";
import { approveTask, buildReport, emailApproved } from "@/lib/tax/reviews";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  let session: Session;
  try { session = await requirePermission(CAP.taxSignoff); } catch (res) { return res as Response; }

  const { id } = await params;
  try {
    const body = (await req.json()) as { requested_at?: unknown };
    const sb = createSupabaseAdminClient();
    const updated =
      typeof body.requested_at === "string"
        ? await approveTask(sb, id, { requestedAt: body.requested_at, userId: session.user.id })
        : null;
    if (!updated) {
      return NextResponse.json(
        { error: "This return has changed since you opened it. Reload the page and read it again before approving." },
        { status: 409 },
      );
    }
    await emailApproved(sb, updated);
    return NextResponse.json(await buildReport(sb, updated));
  } catch (err) {
    return apiError(err);
  }
}
