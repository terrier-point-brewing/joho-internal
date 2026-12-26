/**
 * Reads and writes behind the general manager's tax reports. Thin DB wrappers
 * taking an injected client, same convention as ./tasks.
 */
import "@/lib/tax/parties";
import type { SupabaseClient } from "@supabase/supabase-js";
import { sendEmail } from "@/lib/resend";
import { getEntityProfile } from "./entity";
import { getFilingGuide } from "./guides";
import { buildIdentityValues } from "./identityValues";
import { getLegalRepresentative } from "./legalRepresentative";
import { reviewState, waitsOnManager, type ReviewState } from "./managerReview";
import { getParty } from "./registry";
import {
  BASE_REQUIRED_REGISTRATIONS,
  listRegistrations,
  maskResolvedRegistrations,
  resolveRequiredRegistrations,
} from "./registrations";
import { renderApprovedEmail, renderReviewEmail, type RenderedEmail } from "./reviewEmail";
import type { TaxTask } from "./types";

/** One report, as `GET /api/tax/reports/[id]` returns it. */
export interface TaxReport {
  task: TaxTask;
  label: string;
  /** For the guide's box-by-box list (`GuideContext.identity`). */
  identity: Record<string, string>;
  requestedBy: string | null;
  approvedBy: string | null;
  completedBy: string | null;
  reviewedBy: string | null;
}

export interface TaxReportSummary {
  id: string;
  label: string;
  period_start: string;
  period_end: string;
  due_date: string;
  state: ReviewState;
  byMail: boolean;
}

export function filingLabel(key: string): string {
  try { return getParty(key).label; } catch { return key; }
}

/** Every return sent to the general manager, the ones waiting on them first. */
export async function listReviewTasks(sb: SupabaseClient, filter: { waitingOnly?: boolean } = {}): Promise<TaxTask[]> {
  let query = sb
    .from("tax_tasks")
    .select("*")
    .or("gm_approval_requested_at.not.is.null,gm_handed_off_at.not.is.null");
  if (filter.waitingOnly) query = query.is("gm_reviewed_at", null);
  const { data, error } = await query.order("due_date", { ascending: false });
  if (error) throw new Error(error.message);
  const tasks = ((data ?? []) as TaxTask[]).filter((t) => reviewState(t) !== "none");
  const waiting = tasks.filter((t) => waitsOnManager(reviewState(t)));
  return filter.waitingOnly ? waiting : [...waiting, ...tasks.filter((t) => !waiting.includes(t))];
}

export async function buildReport(sb: SupabaseClient, task: TaxTask): Promise<TaxReport> {
  const people = [task.gm_approval_requested_by, task.gm_approved_by, task.completed_by, task.gm_reviewed_by].filter((id): id is string => !!id);
  const [entity, representative, registrations, { data: profiles, error }] = await Promise.all([
    getEntityProfile(sb),
    getLegalRepresentative(sb),
    listRegistrations(sb),
    sb.from("profiles").select("id, email").in("id", people),
  ]);
  if (error) throw new Error(error.message);
  const emails = new Map(((profiles ?? []) as { id: string; email: string }[]).map((p) => [p.id, p.email]));
  const required = maskResolvedRegistrations(
    resolveRequiredRegistrations(
      [...getParty(task.filing_key).requiredRegistrations, ...BASE_REQUIRED_REGISTRATIONS],
      registrations,
    ),
  );
  return {
    task,
    label: filingLabel(task.filing_key),
    identity: buildIdentityValues(entity, representative, required),
    requestedBy: emails.get(task.gm_approval_requested_by ?? "") ?? null,
    approvedBy: emails.get(task.gm_approved_by ?? "") ?? null,
    completedBy: emails.get(task.completed_by ?? "") ?? null,
    reviewedBy: emails.get(task.gm_reviewed_by ?? "") ?? null,
  };
}

/** Sends an open return for approval. `null` when it is not open or already sent. */
export async function requestApproval(sb: SupabaseClient, id: string, userId: string): Promise<TaxTask | null> {
  const { data, error } = await sb
    .from("tax_tasks")
    .update({ gm_approval_requested_at: new Date().toISOString(), gm_approval_requested_by: userId })
    .eq("id", id)
    .eq("status", "open")
    .is("gm_approval_requested_at", null)
    .select("*")
    .maybeSingle();
  if (error) throw new Error(error.message);
  return (data as TaxTask | null) ?? null;
}

/** Unlocks an open return for changes, discarding the request and any approval. */
export async function withdrawApproval(sb: SupabaseClient, id: string): Promise<TaxTask | null> {
  const { data, error } = await sb
    .from("tax_tasks")
    .update({ gm_approval_requested_at: null, gm_approval_requested_by: null, gm_approved_at: null, gm_approved_by: null })
    .eq("id", id)
    .eq("status", "open")
    .select("*")
    .maybeSingle();
  if (error) throw new Error(error.message);
  return (data as TaxTask | null) ?? null;
}

/** Approves exactly the version that was read. `null` when it was taken back, resent or already approved. */
export async function approveTask(
  sb: SupabaseClient,
  id: string,
  input: { requestedAt: string; userId: string },
): Promise<TaxTask | null> {
  const { data, error } = await sb
    .from("tax_tasks")
    .update({ gm_approved_at: new Date().toISOString(), gm_approved_by: input.userId })
    .eq("id", id)
    .eq("status", "open")
    .eq("gm_approval_requested_at", input.requestedAt)
    .is("gm_approved_at", null)
    .select("*")
    .maybeSingle();
  if (error) throw new Error(error.message);
  return (data as TaxTask | null) ?? null;
}

/**
 * Signs off exactly the version the person read. `null` when it has moved on —
 * already signed off, or corrected and sent again since they opened it.
 */
export async function signOffTask(
  sb: SupabaseClient,
  id: string,
  input: { handedOffAt: string; mailedOn: string | null; userId: string },
): Promise<TaxTask | null> {
  const { data, error } = await sb
    .from("tax_tasks")
    .update({ gm_reviewed_at: new Date().toISOString(), gm_reviewed_by: input.userId, mailed_on: input.mailedOn })
    .eq("id", id)
    .eq("status", "completed")
    .eq("gm_handed_off_at", input.handedOffAt)
    .is("gm_reviewed_at", null)
    .select("*")
    .maybeSingle();
  if (error) throw new Error(error.message);
  return (data as TaxTask | null) ?? null;
}

async function send(to: (string | null)[], email: RenderedEmail): Promise<void> {
  await Promise.all(to.filter((e): e is string => !!e).map((e) => sendEmail(e, email.subject, email.html)));
}

/**
 * Emails a return to whoever owns the General Manager checklist: to approve,
 * or as the final report, whichever stage it is at. Never throws — the step is
 * already recorded, and it is on their Home page whether or not this arrives.
 */
export async function emailReport(sb: SupabaseClient, task: TaxTask): Promise<void> {
  try {
    const { data, error } = await sb.from("profiles").select("email").contains("checklists", ["general_manager"]);
    if (error) throw new Error(error.message);
    const to = ((data ?? []) as { email: string | null }[]).map((p) => p.email);
    await send(to, renderReviewEmail(await buildReport(sb, task), getFilingGuide(task.filing_key)));
  } catch (err) {
    console.error("[tax-review] could not email the general manager", { task: task.id, err });
  }
}

/** Tells whoever asked for the approval that they have it. Never throws. */
export async function emailApproved(sb: SupabaseClient, task: TaxTask): Promise<void> {
  try {
    const report = await buildReport(sb, task);
    await send([report.requestedBy], renderApprovedEmail(report, getFilingGuide(task.filing_key)));
  } catch (err) {
    console.error("[tax-review] could not email the approval", { task: task.id, err });
  }
}
