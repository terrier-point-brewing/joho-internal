import { describe, expect, it } from "vitest";
import { buildSpendReview, isTrusted, type ReviewSourceRow } from "./spendReview";
import { keepAccountRampNoLongerReports } from "./rampExpenses";

const row = (over: Partial<ReviewSourceRow> = {}): ReviewSourceRow => ({
  id: "e1", ramp_object: "card", source_transaction_id: "t1", merchant_name: "Facebook Ads", memo: null,
  amount_cents: -5000, accounting_date: "2026-12-10", card_holder_name: "Sam", state: "CLEARED",
  chart_of_accounts_id: null, unmapped_accepted: false, auto_coded_at: null, auto_coded_reason: null,
  ...over,
});
const coded = (merchant_name: string, chart_of_accounts_id: string, memo: string | null = null) => ({ merchant_name, memo, chart_of_accounts_id });

describe("buildSpendReview", () => {
  it("lists a row with no account, oldest first, with what the vendor's history suggests", () => {
    const history = [coded("Facebook Ads", "ads"), coded("Facebook Ads", "ads"), coded("Facebook Ads", "ads")];
    const out = buildSpendReview([row({ id: "late", accounting_date: "2026-12-20" }), row({ id: "early" })], history);
    expect(out.needsAccount.map((r) => r.id)).toEqual(["early", "late"]);
    expect(out.needsAccount[0].suggestion).toMatchObject({ chart_of_accounts_id: "ads", tier: "strong" });
  });

  it("leaves out rows that need no decision: accepted without an account, split, or a charge that has not cleared", () => {
    const rows = [
      row({ id: "accepted", unmapped_accepted: true }),
      row({ id: "split" }),
      row({ id: "pending", state: "PENDING" }),
      row({ id: "has", chart_of_accounts_id: "ads" }),
    ];
    expect(buildSpendReview(rows, [], new Set(["split"])).needsAccount).toEqual([]);
  });

  it("takes a reimbursement and an open bill line like any other row: nothing is sent to Ramp, so nothing blocks them", () => {
    const rows = [row({ id: "r", ramp_object: "reimbursement" }), row({ id: "b", ramp_object: "bill", state: "OPEN", source_transaction_id: "bill1:0" })];
    expect(buildSpendReview(rows, []).needsAccount.map((r) => r.id).sort()).toEqual(["b", "r"]);
  });

  it("ignores bank withdrawals, which are coded on the Bank Ledger", () => {
    expect(buildSpendReview([row({ ramp_object: "bank" })], []).needsAccount).toEqual([]);
  });

  it("lists what the import picked by itself, newest first, with its reason", () => {
    const rows = [
      row({ id: "old", chart_of_accounts_id: "ads", auto_coded_at: "2026-12-11T06:30:00Z", auto_coded_reason: "Facebook Ads has gone to this account 3 times.", accounting_date: "2026-12-10" }),
      row({ id: "new", chart_of_accounts_id: "ads", auto_coded_at: "2026-12-21T06:30:00Z", auto_coded_reason: "Same.", accounting_date: "2026-12-20" }),
      row({ id: "by-hand", chart_of_accounts_id: "ads" }),
    ];
    const out = buildSpendReview(rows, []);
    expect(out.pickedAutomatically.map((r) => r.id)).toEqual(["new", "old"]);
    expect(out.pickedAutomatically[1].auto_coded_reason).toBe("Facebook Ads has gone to this account 3 times.");
    expect(out.needsAccount).toEqual([]);
  });

  it("groups open bill lines into bills", () => {
    const rows = [
      row({ id: "a", ramp_object: "bill", state: "OPEN", source_transaction_id: "bill1:0", amount_cents: -100, chart_of_accounts_id: "malt" }),
      row({ id: "b", ramp_object: "bill", state: "OPEN", source_transaction_id: "bill1:1", amount_cents: -250, chart_of_accounts_id: "malt" }),
      row({ id: "c", ramp_object: "bill", state: "PAID", source_transaction_id: "bill2:0", chart_of_accounts_id: "malt" }),
    ];
    expect(buildSpendReview(rows, []).openBills).toEqual([
      { bill_id: "bill1", merchant_name: "Facebook Ads", amount_cents: -350, accounting_date: "2026-12-10", lines: 2 },
    ]);
  });
});

describe("isTrusted", () => {
  const strong = { chart_of_accounts_id: "ads", tier: "strong" as const, reason: "" };
  it("is a strong guess on a card charge and nothing else", () => {
    expect(isTrusted({ kind: "card", suggestion: strong })).toBe(true);
    expect(isTrusted({ kind: "bill", suggestion: strong })).toBe(false);
    expect(isTrusted({ kind: "reimbursement", suggestion: strong })).toBe(false);
    expect(isTrusted({ kind: "card", suggestion: { ...strong, tier: "likely" } })).toBe(false);
    expect(isTrusted({ kind: "card", suggestion: null })).toBe(false);
  });
});

describe("keepAccountRampNoLongerReports", () => {
  const unmapped = { chart_of_accounts_id: null, mapping_source: "unmapped" as const };
  const card = { external_account_id: null, counterparty_key: null };

  it("keeps the account a card charge already has when Ramp stops reporting its category", () => {
    expect(keepAccountRampNoLongerReports(card, { mapping_source: "rule", chart_of_accounts_id: "ads" }, unmapped))
      .toEqual({ chart_of_accounts_id: "ads", mapping_source: "manual" });
  });

  it("changes nothing when the row resolves, is new, or never had an account", () => {
    const resolved = { chart_of_accounts_id: "rent", mapping_source: "rule" as const };
    expect(keepAccountRampNoLongerReports({ ...card, external_account_id: "gl1" }, { mapping_source: "rule", chart_of_accounts_id: "ads" }, resolved)).toBe(resolved);
    expect(keepAccountRampNoLongerReports(card, undefined, unmapped)).toBe(unmapped);
    expect(keepAccountRampNoLongerReports(card, { mapping_source: "unmapped", chart_of_accounts_id: null }, unmapped)).toBe(unmapped);
  });

  it("still lets a Ramp category that maps to nothing, or a bank line's rule, clear the account", () => {
    expect(keepAccountRampNoLongerReports({ ...card, external_account_id: "gl-unmapped" }, { mapping_source: "rule", chart_of_accounts_id: "ads" }, unmapped)).toBe(unmapped);
    expect(keepAccountRampNoLongerReports({ ...card, counterparty_key: "gusto" }, { mapping_source: "rule", chart_of_accounts_id: "wages" }, unmapped)).toBe(unmapped);
  });
});
