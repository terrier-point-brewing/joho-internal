import type { Capability } from "./capabilities";
import { can } from "./resolve";
import { getSessionUser, type Session } from "./session";

/**
 * Throws a 401/403 Response unless the caller's grants satisfy the
 * capability. Same contract as the legacy requireRole: no session -> 401,
 * insufficient grant -> 403. Callers use
 * `try { await requirePermission(...) } catch (res) { return res as Response; }`.
 */
export async function requirePermission(cap: Capability): Promise<Session> {
  const session = await getSessionUser();

  if (!session) {
    throw Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  if (!can(session.grants, cap.scope, cap.level)) {
    // JSON, not bare text: every caller does `(await res.json()).error`, and a
    // text body surfaces as "Unexpected token 'F'" instead of the real reason.
    throw Response.json({ error: "Forbidden" }, { status: 403 });
  }

  return session;
}

/**
 * Same contract as requirePermission, satisfied by ANY of the given
 * capabilities. For an action that sits on one section's screen but belongs
 * to another's scope (Receive Beer on the Export Bay tab is a brewing act),
 * so the people who run that screen are not locked out of its own buttons.
 * List the action's home capability first.
 */
export async function requireAnyPermission(...caps: Capability[]): Promise<Session> {
  const session = await getSessionUser();

  if (!session) {
    throw Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  if (!caps.some((cap) => can(session.grants, cap.scope, cap.level))) {
    throw Response.json({ error: "Forbidden" }, { status: 403 });
  }

  return session;
}
