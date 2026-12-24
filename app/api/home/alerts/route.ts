/**
 * GET /api/home/alerts — the Home alert center's one read.
 *
 * Session-gated only, and deliberately so: the page exists for every staff
 * login. What it CONTAINS is gated per group, by the same capability each
 * group's own screen enforces, so the list a person sees is the list they can
 * act on and nothing more. A viewer with no production, finance or org grants
 * gets an empty list and no queries are run on their behalf.
 */
import { NextResponse, type NextRequest } from "next/server";
import { getSessionUser } from "@/lib/auth";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { collectAlerts, countItems } from "@/lib/alerts/collect";
import { shareSources } from "@/lib/alerts/sharedSources";
import { ALERT_SOURCES } from "@/lib/alerts/sources";
import { isChecklistKey } from "@/lib/alerts/checklists";
import { CAP, can } from "@/lib/auth";
import { getBreweryTimezone } from "@/lib/settings/breweryTimezone.server";
import { todayLocalDate } from "@/lib/utils/datetime";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const session = await getSessionUser();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  // The portal is a partner's whole world; proxy.ts already turns them away
  // from this path, and this is the inner wall.
  if (session.partnerId) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  // ?fresh=1 follows a save; every other read may share a run a few seconds old.
  const sources = shareSources(ALERT_SOURCES, { fresh: req.nextUrl.searchParams.get("fresh") === "1" });
  const admin = createSupabaseAdminClient();
  const today = todayLocalDate(await getBreweryTimezone());
  const [groups, { data: profile }] = await Promise.all([
    collectAlerts(admin, { grants: session.grants, today, sources }),
    admin.from("profiles").select("alert_emails_enabled, checklists").eq("id", session.user.id).maybeSingle(),
  ]);

  const row = profile as { alert_emails_enabled?: boolean; checklists?: unknown[] } | null;

  return NextResponse.json({
    today,
    generated_at: new Date().toISOString(),
    groups,
    counts: countItems(groups),
    // So the page can say whether this person also gets the morning email.
    email_enabled: row?.alert_emails_enabled === true,
    // The standing checklists this person owns; Home leads with them.
    checklists: (row?.checklists ?? []).filter(isChecklistKey),
    // Whoever assigns checklists may look at any of them.
    can_view_all_checklists: can(session.grants, CAP.usersManage.scope, CAP.usersManage.level),
  });
}
