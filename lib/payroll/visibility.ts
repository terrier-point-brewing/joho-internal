/**
 * Who a login may see payroll for.
 *
 *   payroll:manage (Finance, Admin)  everyone
 *   anything lower                   only employees who report directly to
 *                                    the caller (employees.manager_id), and
 *                                    nothing else — not the caller's own row,
 *                                    not their reports' reports
 *
 * The caller is matched to their employees row by login email. A login with
 * no employees row, or with no reports, sees nobody.
 *
 * Routes compute payroll over EVERYONE first (a tip pool is shared, so one
 * person's share depends on all the others' hours) and filter the per-person
 * output with this afterwards.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { can } from "@/lib/auth/resolve";
import { CAP } from "@/lib/auth/capabilities";
import type { Session } from "@/lib/auth/session";

export interface ReportingEmployee {
  id: string;
  email?: string | null;
  manager_id?: string | null;
}

/** Ids of the employees reporting directly to the login with `email`. */
export function directReportIds(employees: ReportingEmployee[], email: string | null | undefined): Set<string> {
  const key = email?.trim().toLowerCase();
  if (!key) return new Set();
  const selfIds = new Set(
    employees.filter((e) => e.email?.trim().toLowerCase() === key).map((e) => e.id),
  );
  return new Set(
    employees.filter((e) => e.manager_id != null && selfIds.has(e.manager_id)).map((e) => e.id),
  );
}

/** null = the caller sees everyone; otherwise the only employee ids they see. */
export function visibleEmployeeIds(session: Session, employees: ReportingEmployee[]): Set<string> | null {
  if (can(session.grants, CAP.payrollManage.scope, CAP.payrollManage.level)) return null;
  return directReportIds(employees, session.user.email);
}

/** visibleEmployeeIds, loading the reporting lines itself. Throws on a failed
 *  read rather than degrading to "sees everyone" or "sees no one". */
export async function loadVisibleEmployeeIds(session: Session, sb: SupabaseClient): Promise<Set<string> | null> {
  if (can(session.grants, CAP.payrollManage.scope, CAP.payrollManage.level)) return null;
  const { data, error } = await sb.from("employees").select("id, email, manager_id");
  if (error) throw new Error(`Load reporting lines failed: ${error.message}`);
  return directReportIds((data ?? []) as ReportingEmployee[], session.user.email);
}
