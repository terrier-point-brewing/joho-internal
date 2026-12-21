/**
 * Coding Ramp spend from this app: a person picks an account here, the matching
 * QuickBooks category is written to Ramp, and Ramp carries it to QuickBooks as
 * it always has.
 *
 * ── Ramp stays the source of truth ───────────────────────────────────────────
 * The app's account for a Ramp row has always been DERIVED from the category
 * Ramp holds (expense_account_mappings). Coding from here keeps that true: the
 * write goes to Ramp first, and only once Ramp has accepted it is the stored
 * row brought into line with what the next sync would have written anyway. If
 * Ramp refuses, nothing here changes — a row that says one thing while Ramp and
 * QuickBooks say another is the failure this ordering exists to rule out.
 *
 * ── What can and cannot be coded this way ────────────────────────────────────
 * Card transactions, and the lines of a PAID bill. Each limit below is Ramp's,
 * found by trying it, and `rampCodingBlocker` says which one applies in words a
 * person can act on:
 *   - reimbursements and bank withdrawals: no endpoint accepts a category;
 *   - anything already in QuickBooks: it would change Ramp and not the books;
 *   - a bill still open: editing one has not been tried, and Ramp may send an
 *     edited bill back through approval and hold its payment.
 */
import type { createSupabaseAdminClient } from "@/lib/supabase/admin";
import {
  codeRampTransaction,
  getRampBillForEdit,
  markRampReadyToSync,
  updateRampBillLines,
  type RampBillLineInput,
} from "@/lib/ramp";
import { closedPeriodRefusal } from "./balances/periodClose";

type AdminClient = ReturnType<typeof createSupabaseAdminClient>;

/** The columns of an `expenses` row this module decides from. */
export interface CodableExpense {
  id:                    string;
  source:                string;
  ramp_object:           string | null;
  source_transaction_id: string;
  state:                 string | null;
  qb_sync_status:        string | null;
  accounting_date:       string | null;
  ramp_line_item_id:     string | null;
  chart_of_accounts_id:  string | null;
  mapping_source:        string;
}

export const CODABLE_EXPENSE_COLUMNS =
  "id, source, ramp_object, source_transaction_id, state, qb_sync_status, accounting_date, ramp_line_item_id, chart_of_accounts_id, mapping_source";

/** A row of `ramp_gl_accounts`. */
export interface RampGlAccountRow {
  ramp_id:           string;
  external_id:       string;
  code:              string | null;
  name:              string;
  is_active:         boolean;
  field_ramp_id:     string | null;
  field_external_id: string | null;
}

const IN_QUICKBOOKS = new Set(["SYNCED", "BILL_SYNCED", "BILL_AND_PAYMENT_SYNCED"]);

/**
 * Why this row cannot be coded from here, or null when it can. The sentence is
 * shown to the reviewer as-is, so each one says where the work has to happen.
 */
export function rampCodingBlocker(row: Pick<CodableExpense, "source" | "ramp_object" | "state" | "qb_sync_status">): string | null {
  if (row.source !== "ramp") return "Only Ramp spend is coded this way.";
  const kind = row.ramp_object ?? "card";
  if (kind === "reimbursement") return "Ramp does not accept a category for a reimbursement from outside. Code it in Ramp.";
  if (kind === "bank") return "Ramp does not accept a category for a bank withdrawal from outside. Code it in Ramp.";
  if (kind !== "card" && kind !== "bill") return "Ramp does not accept a category for this kind of record from outside.";
  if (row.qb_sync_status && IN_QUICKBOOKS.has(row.qb_sync_status)) {
    return "This is already in QuickBooks, so changing it in Ramp would not change the books. Change it in QuickBooks.";
  }
  if (kind === "card" && row.state === "PENDING") return "This charge has not cleared yet. Ramp takes a category once it has.";
  if (kind === "bill" && row.state !== "PAID") {
    return "This bill is still open. Changing an open bill can send it back for approval and hold its payment, so code it in Ramp.";
  }
  return null;
}

/**
 * The Ramp category for a chart-of-accounts row, matched on the account number.
 *
 * Exactly one active match or nothing: with two, picking either would be a
 * guess written into the books, so it is reported instead.
 */
export function pickRampAccount(
  accountNumber: string | null,
  rampAccounts: RampGlAccountRow[],
): { account: RampGlAccountRow } | { problem: string } {
  const number = accountNumber?.trim();
  if (!number) return { problem: "This account has no account number, so it cannot be matched to a Ramp category." };
  // Nothing synced yet is a different problem from a missing category, and has a different fix.
  if (rampAccounts.length === 0) return { problem: "Ramp's category list has not been loaded yet. Run a Ramp sync from Expenses, then try again." };
  const matches = rampAccounts.filter((a) => a.is_active && a.code?.trim() === number);
  if (matches.length === 0) return { problem: `Ramp has no active category numbered ${number}. Add the account in QuickBooks and let Ramp pick it up.` };
  if (matches.length > 1) return { problem: `Ramp has ${matches.length} active categories numbered ${number}, so it is not clear which one is meant.` };
  return { account: matches[0] };
}

/** `<bill id>:<line index>` — how a bill line is keyed in `expenses`. */
export function parseBillLineKey(sourceTransactionId: string): { billId: string; index: number } | null {
  const at = sourceTransactionId.lastIndexOf(":");
  if (at <= 0) return null;
  const index = Number(sourceTransactionId.slice(at + 1));
  if (!Number.isInteger(index) || index < 0) return null;
  return { billId: sourceTransactionId.slice(0, at), index };
}

/**
 * The bill's lines with ONE line's category replaced and everything else
 * exactly as Ramp holds it. The line is found by its Ramp id when the row has
 * one, and by position only for a row stored before the id was kept.
 */
export function withLineRecoded(
  lines: RampBillLineInput[],
  target: { lineItemId: string | null; index: number },
  category: { fieldExternalId: string; optionExternalId: string },
): { lines: RampBillLineInput[] } | { problem: string } {
  const at = target.lineItemId ? lines.findIndex((l) => l.id === target.lineItemId) : target.index;
  if (at < 0 || at >= lines.length) return { problem: "This line is no longer on the bill in Ramp. Sync, then try again." };

  return {
    lines: lines.map((line, i) => i !== at ? line : {
      ...line,
      accounting_field_selections: [
        ...line.accounting_field_selections.filter((s) => s.field_external_id !== category.fieldExternalId),
        { field_external_id: category.fieldExternalId, field_option_external_id: category.optionExternalId },
      ],
    }),
  };
}

export type CodeResult =
  | { ok: true; expense_id: string; chart_of_accounts_id: string; ramp_account_name: string }
  | { ok: false; expense_id: string; status: 400 | 404 | 409 | 502; error: string };

/**
 * Code one Ramp row to a chart-of-accounts account: write the category to Ramp,
 * then bring the stored row into line with it.
 */
export async function codeExpenseInRamp(supabase: AdminClient, expenseId: string, coaId: string): Promise<CodeResult> {
  const fail = (status: 400 | 404 | 409 | 502, error: string): CodeResult => ({ ok: false, expense_id: expenseId, status, error });

  const { data: expense, error: expErr } = await supabase
    .from("expenses").select(CODABLE_EXPENSE_COLUMNS).eq("id", expenseId).maybeSingle();
  if (expErr) throw new Error(`Load expense failed: ${expErr.message}`);
  if (!expense) return fail(404, "That expense no longer exists.");
  const row = expense as unknown as CodableExpense;

  const blocker = rampCodingBlocker(row);
  if (blocker) return fail(409, blocker);

  // A closed month's figures do not move. Only refused when the account this
  // app books the row to would actually change; re-sending the account it
  // already has changes nothing here.
  if (row.chart_of_accounts_id !== coaId && row.accounting_date) {
    const refusal = await closedPeriodRefusal(supabase, row.accounting_date);
    if (refusal) return fail(409, refusal);
  }

  const { data: coa, error: coaErr } = await supabase
    .from("chart_of_accounts").select("id, account_number, account_name").eq("id", coaId).maybeSingle();
  if (coaErr) throw new Error(`Load account failed: ${coaErr.message}`);
  if (!coa) return fail(404, "That account no longer exists.");

  const { data: rampAccounts, error: glErr } = await supabase
    .from("ramp_gl_accounts")
    .select("ramp_id, external_id, code, name, is_active, field_ramp_id, field_external_id")
    .eq("code", coa.account_number ?? "");
  if (glErr) throw new Error(`Load Ramp categories failed: ${glErr.message}`);
  const picked = pickRampAccount(coa.account_number, (rampAccounts ?? []) as RampGlAccountRow[]);
  if ("problem" in picked) return fail(409, picked.problem);
  const category = picked.account;

  // ── Ramp first. Nothing below runs unless Ramp accepted the change. ──
  try {
    if ((row.ramp_object ?? "card") === "card") {
      if (!category.field_ramp_id) return fail(409, "Ramp did not say which field this category belongs to. Sync, then try again.");
      await codeRampTransaction(row.source_transaction_id, category.field_ramp_id, category.ramp_id);
    } else {
      const key = parseBillLineKey(row.source_transaction_id);
      if (!key) return fail(400, "This bill line is not stored in a form that can be sent to Ramp.");
      if (!category.field_external_id) return fail(409, "Ramp did not say which field this category belongs to. Sync, then try again.");

      // Read fresh, never from the stored copy: the update replaces every line.
      const bill = await getRampBillForEdit(key.billId);
      if (bill.approval_status && bill.approval_status !== "APPROVED") {
        return fail(409, "This bill is still waiting for approval in Ramp. Ramp only lets an approved bill be changed.");
      }
      const liveBlocker = rampCodingBlocker({ source: "ramp", ramp_object: "bill", state: bill.status.toUpperCase(), qb_sync_status: bill.sync_status });
      if (liveBlocker) return fail(409, liveBlocker);
      if (!bill.lines) return fail(409, `This bill cannot be changed from here: ${bill.unsendable}. Code it in Ramp.`);

      const next = withLineRecoded(
        bill.lines,
        { lineItemId: row.ramp_line_item_id, index: key.index },
        { fieldExternalId: category.field_external_id, optionExternalId: category.external_id },
      );
      if ("problem" in next) return fail(409, next.problem);
      await updateRampBillLines(key.billId, next.lines);
    }
  } catch (err) {
    return fail(502, err instanceof Error ? err.message : String(err));
  }

  // ── Then the stored row, as the next sync would write it. ──
  // The rule for this Ramp category decides the account, exactly as it does on
  // a sync. Created here if this is the first time the category has been used.
  const { data: rule, error: ruleErr } = await supabase
    .from("expense_account_mappings")
    .select("chart_of_accounts_id")
    .eq("source", "ramp").eq("external_account_id", category.ramp_id).maybeSingle();
  if (ruleErr) throw new Error(`Load expense mapping failed: ${ruleErr.message}`);

  let ruleCoaId = rule?.chart_of_accounts_id ?? null;
  if (!rule) {
    const { error } = await supabase.from("expense_account_mappings").upsert({
      source: "ramp", external_account_id: category.ramp_id, external_account_name: category.name,
      external_account_code: category.code, chart_of_accounts_id: coaId, auto_matched: true,
    }, { onConflict: "source,external_account_id" });
    if (error) throw new Error(`Insert expense mapping failed: ${error.message}`);
    ruleCoaId = coaId;
  }

  // Where the rule already points somewhere else, the reviewer's choice is
  // kept as a pin on this row rather than rewriting a rule that codes others.
  const { error: updErr } = await supabase
    .from("expenses")
    .update({
      external_account_id:  category.ramp_id,
      ramp_coding_source:   "WORKFLOW",
      chart_of_accounts_id: coaId,
      mapping_source:       ruleCoaId === coaId ? "rule" : "manual",
    })
    .eq("id", expenseId);
  if (updErr) {
    // Ramp has the category; this row does not show it yet. The next sync
    // brings it in, so say that rather than report the whole thing as failed.
    return fail(502, `Ramp was updated, but this row was not (${updErr.message}). It will catch up on the next sync.`);
  }

  return { ok: true, expense_id: expenseId, chart_of_accounts_id: coaId, ramp_account_name: category.name };
}

export interface ReadyToSyncResult {
  marked: number;
  /** Rows Ramp would not take, with its reason. */
  failed: { expense_id: string; error: string }[];
}

/**
 * Tell Ramp these rows are reviewed, so its next push to QuickBooks includes
 * them. Card transactions and reimbursements that have a category and are not
 * already on their way; anything else in `expenseIds` is left alone.
 *
 * Ramp takes a batch all-or-nothing, so a batch it refuses is retried one row
 * at a time: one bad row should cost one row.
 */
export async function markExpensesReadyToSync(supabase: AdminClient, expenseIds: string[]): Promise<ReadyToSyncResult> {
  const result: ReadyToSyncResult = { marked: 0, failed: [] };
  if (expenseIds.length === 0) return result;

  type Row = { id: string; ramp_object: string | null; source_transaction_id: string };
  const rows: Row[] = [];
  for (let i = 0; i < expenseIds.length; i += 200) {
    const { data, error } = await supabase
      .from("expenses")
      .select("id, ramp_object, source_transaction_id")
      .eq("source", "ramp")
      .in("ramp_object", ["card", "reimbursement"])
      .eq("qb_sync_status", "NOT_SYNC_READY")
      .not("external_account_id", "is", null)
      .is("excluded_at", null)
      .in("id", expenseIds.slice(i, i + 200));
    if (error) throw new Error(`Load expenses to mark ready failed: ${error.message}`);
    rows.push(...((data ?? []) as Row[]).filter((r) => r.source_transaction_id));
  }

  const markStored = async (ids: string[]) => {
    for (let i = 0; i < ids.length; i += 200) {
      const { error } = await supabase.from("expenses").update({ qb_sync_status: "SYNC_READY" }).in("id", ids.slice(i, i + 200));
      // Ramp has them; the stored status catches up on the next sync.
      if (error) console.warn("[rampCoding] marked ready in Ramp but not stored", { error: error.message });
    }
  };

  for (const [kind, objectType] of [["card", "TRANSACTION"], ["reimbursement", "REIMBURSEMENT"]] as const) {
    const batch = rows.filter((r) => (r.ramp_object ?? "card") === kind);
    if (batch.length === 0) continue;
    try {
      await markRampReadyToSync(objectType, batch.map((r) => r.source_transaction_id));
      await markStored(batch.map((r) => r.id));
      result.marked += batch.length;
    } catch {
      for (const r of batch) {
        try {
          await markRampReadyToSync(objectType, [r.source_transaction_id]);
          await markStored([r.id]);
          result.marked++;
        } catch (err) {
          result.failed.push({ expense_id: r.id, error: err instanceof Error ? err.message : String(err) });
        }
      }
    }
  }
  return result;
}
