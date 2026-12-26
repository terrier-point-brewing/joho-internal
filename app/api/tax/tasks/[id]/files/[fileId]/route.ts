/**
 * Single confirmation file. GET returns a short-lived signed URL (the
 * bucket is private, so this is the only way to download it); DELETE
 * removes the storage object then the row. Manager+ (same gate as the
 * other task routes). The task `id` in the path IS required by both
 * operations — it scopes the file lookup so a fileId belonging to a
 * different task can't be read or deleted through this route.
 */
import { NextRequest, NextResponse } from "next/server";
import { requireAnyPermission, requirePermission, CAP } from "@/lib/auth";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { apiError } from "@/lib/utils/api";
import { signedUrlForFile, deleteTaskFile, listTaskFiles } from "@/lib/tax/files";
import { LOCKED_MESSAGE } from "@/lib/tax/managerReview";
import { getTask } from "@/lib/tax/tasks";

export const dynamic = "force-dynamic";

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string; fileId: string }> }
) {
  try { await requireAnyPermission(CAP.taxRead, CAP.taxSignoffRead); } catch (res) { return res as Response; }

  const { id, fileId } = await params;
  try {
    const sb = createSupabaseAdminClient();
    const url = await signedUrlForFile(sb, id, fileId);
    return NextResponse.json({ url });
  } catch (err) {
    return apiError(err);
  }
}

export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string; fileId: string }> }
) {
  try { await requirePermission(CAP.taxOperate); } catch (res) { return res as Response; }

  const { id, fileId } = await params;
  try {
    const sb = createSupabaseAdminClient();
    // What the general manager was sent stays as they saw it. Files added
    // since (the payment proof) can still be swapped.
    const task = await getTask(sb, id);
    const sentAt = task?.gm_approval_requested_at;
    if (sentAt) {
      const file = (await listTaskFiles(sb, id)).find((f) => f.id === fileId);
      if (file && Date.parse(file.uploaded_at) <= Date.parse(sentAt)) {
        return NextResponse.json({ error: LOCKED_MESSAGE }, { status: 409 });
      }
    }
    await deleteTaskFile(sb, id, fileId);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return apiError(err);
  }
}
