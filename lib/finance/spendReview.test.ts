import { describe, it, expect } from "vitest";
import { buildSpendReview, isTrusted, type ReviewSourceRow } from "./spendReview";
import type { RampGlAccountRow } from "./rampCoding";
import type { CodedHistoryRow } from "./codingSuggestions";

let n = 0;
function row(over: Partial<ReviewSourceRow> = {}): ReviewSourceRow {
  n++;
  return {
    id: `e${n}`, ramp_object: "card", source_transaction_id: `t${n}`, merchant_name: "Facebook Ads", memo: null,
    amount_cents: -1000, accounting_date: "2026-12-10", card_holder_name: "Sam Doe", state: "CLEARED",
    qb_sync_status: "NOT_SYNC_READY", external_account_id: null, chart_of_accounts_id: null,
    ...over,
  };
}

const ADS = "coa-ads";
const history: CodedHistoryRow[] = Array.from({ length: 3 }, () => ({ merchant_name: "Facebook Ads", memo: null, chart_of_accounts_id: ADS }));
const numbers = new Map<string, string | null>([[ADS, "6310"], ["coa-rent", "6210"], ["coa-nonum", null]]);
const ramp: RampGlAccountRow[] = [
  { ramp_id: "r-ads", external_id: "x-ads", code: "6310", name: "Advertising", is_active: true, field_ramp_id: "f", field_external_id: "QuickbooksCategory" },
];

const build = (rows: ReviewSourceRow[]) => buildSpendReview(rows, history, numbers, ramp);

describe("buildSpendReview", () => {
  it("puts an uncoded row under needs-a-category with a suggestion from the vendor's history", () => {
    const out = build([row()]);
    expect(out.needsCategory).toHaveLength(1);
    expect(out.needsCategory[0]).toMatchObject({ kind: "card", blocker: null, suggestionProblem: null, suggestion: { chart_of_accounts_id: ADS, tier: "strong" } });
    expect(isTrusted(out.needsCategory[0])).toBe(true);
    expect(out.readyToSend).toHaveLength(0);
  });

  // The app already books it (a pin or a counterparty rule); Ramp just has no
  // category. That is the app's own decision, so it outranks a guess.
  it("suggests the account the app already books an uncoded row to", () => {
    const out = build([row({ merchant_name: "Somewhere New", chart_of_accounts_id: ADS })]);
    expect(out.needsCategory[0].suggestion).toMatchObject({ chart_of_accounts_id: ADS, tier: "app" });
    expect(isTrusted(out.needsCategory[0])).toBe(true);
  });

  it("flags a suggestion whose account has no Ramp category, and does not trust it", () => {
    const out = build([row({ merchant_name: "Landlord", chart_of_accounts_id: "coa-rent" })]);
    expect(out.needsCategory[0].suggestionProblem).toMatch(/no active category numbered 6210/);
    expect(isTrusted(out.needsCategory[0])).toBe(false);
  });

  it("keeps a reimbursement in the queue but says it has to be coded in Ramp", () => {
    const out = build([row({ ramp_object: "reimbursement" })]);
    expect(out.needsCategory[0].blocker).toMatch(/Code it in Ramp/);
    expect(isTrusted(out.needsCategory[0])).toBe(false);
  });

  // Replayed on real history, a strong guess on a bill line was wrong 1 in 10.
  it("offers a strong guess on a paid bill line but leaves it for a person", () => {
    const out = build([row({ ramp_object: "bill", source_transaction_id: "b9:0", state: "PAID", qb_sync_status: "NOT_SYNCED" })]);
    expect(out.needsCategory[0]).toMatchObject({ kind: "bill", blocker: null, suggestion: { tier: "strong" } });
    expect(isTrusted(out.needsCategory[0])).toBe(false);
  });

  it("does not trust a guess that is only likely, or a row with no guess", () => {
    const out = build([row({ merchant_name: "Never Seen" })]);
    expect(out.needsCategory[0].suggestion).toBeNull();
    expect(isTrusted(out.needsCategory[0])).toBe(false);
  });

  it("leaves out a card charge that has not cleared, and bank withdrawals", () => {
    const out = build([row({ state: "PENDING" }), row({ ramp_object: "bank" })]);
    expect(out.needsCategory).toHaveLength(0);
    expect(out.readyToSend).toHaveLength(0);
  });

  it("puts coded card and reimbursement rows under ready-to-send, and counts the ones already marked", () => {
    const out = build([
      row({ external_account_id: "r-ads" }),
      row({ ramp_object: "reimbursement", external_account_id: "r-ads" }),
      row({ external_account_id: "r-ads", qb_sync_status: "SYNC_READY" }),
    ]);
    expect(out.readyToSend.map((r) => r.kind)).toEqual(["card", "reimbursement"]);
    expect(out.onItsWay).toBe(1);
    expect(out.needsCategory).toHaveLength(0);
  });

  // Ramp takes no ready flag for a bill, so a coded bill is never "ready to send".
  it("counts coded, unsynced bills once per bill rather than per line", () => {
    const out = build([
      row({ ramp_object: "bill", source_transaction_id: "b1:0", state: "PAID", qb_sync_status: "NOT_SYNCED", external_account_id: "r-ads" }),
      row({ ramp_object: "bill", source_transaction_id: "b1:1", state: "PAID", qb_sync_status: "NOT_SYNCED", external_account_id: "r-ads" }),
      row({ ramp_object: "bill", source_transaction_id: "b2:0", state: "PAID", qb_sync_status: "NOT_SYNCED", external_account_id: "r-ads" }),
    ]);
    expect(out.billsToPush).toBe(2);
    expect(out.readyToSend).toHaveLength(0);
  });

  it("lists each open bill once with its total, whether or not it is in QuickBooks", () => {
    const out = build([
      row({ ramp_object: "bill", source_transaction_id: "b1:0", state: "OPEN", qb_sync_status: "BILL_SYNCED", external_account_id: "r-ads", amount_cents: -10000, merchant_name: "RahrBSG", accounting_date: "2026-12-12" }),
      row({ ramp_object: "bill", source_transaction_id: "b1:1", state: "OPEN", qb_sync_status: "BILL_SYNCED", external_account_id: "r-ads", amount_cents: -3044, merchant_name: "RahrBSG", accounting_date: "2026-12-12" }),
      row({ ramp_object: "bill", source_transaction_id: "b0:0", state: "OPEN", qb_sync_status: "NOT_SYNCED", external_account_id: "r-ads", amount_cents: -500, merchant_name: "CDP", accounting_date: "2026-12-01" }),
    ]);
    expect(out.openBills).toEqual([
      { bill_id: "b0", merchant_name: "CDP", amount_cents: -500, accounting_date: "2026-12-01", lines: 1 },
      { bill_id: "b1", merchant_name: "RahrBSG", amount_cents: -13044, accounting_date: "2026-12-12", lines: 2 },
    ]);
  });

  it("orders the queue oldest first", () => {
    const out = build([row({ accounting_date: "2026-12-15" }), row({ accounting_date: "2026-10-02" }), row({ accounting_date: null })]);
    expect(out.needsCategory.map((r) => r.accounting_date)).toEqual(["2026-10-02", "2026-12-15", null]);
  });
});
