import { describe, it, expect } from "vitest";
import { classifyBankLine, partitionBankLines, buildBillTotals, linkedOwnAccounts, selectPrunableExpenseIds, setAsideReason } from "./bankLedger";
import { normalizeCounterparty, type RampBankLine } from "@/lib/ramp";

const OWN = new Set(["operating account", "investment account"].map(normalizeCounterparty));

function line(over: Partial<RampBankLine> = {}): RampBankLine {
  return {
    id: "k1", amount: 150.39, currency_code: "USD", date: "2026-07-07T00:00:00Z",
    description: "Withdrawal", source_account_name: "Operating Account", destination_account_name: "GUSTO",
    sync_status: "NOT_SYNC_READY",
    ...over,
  };
}

describe("classifyBankLine", () => {
  it("Withdrawal to an external party is an operating expense (routes to expenses)", () => {
    const c = classifyBankLine(line(), OWN);
    expect(c).toMatchObject({ flow_type: "operating_expense", is_expense: true, affects_pl: true, direction: "outflow", counterparty_key: "gusto" });
  });

  it("Interest is income, not an expense", () => {
    const c = classifyBankLine(line({ description: "Interest", source_account_name: null, destination_account_name: "Operating Account" }), OWN);
    expect(c).toMatchObject({ flow_type: "other_income", is_expense: false, affects_pl: true, direction: "inflow" });
  });

  it("an investment-account dividend is income coming in, not an unclassified outflow", () => {
    const c = classifyBankLine(line({ description: "CASH_DIVIDEND", source_account_name: null, destination_account_name: "Investment Account" }), OWN);
    expect(c).toMatchObject({ flow_type: "other_income", is_expense: false, affects_pl: true, direction: "inflow", counterparty_key: "dividend" });
  });

  it("Vendor Payment is a bill settlement, excluded from P&L (no double-count with bills)", () => {
    const c = classifyBankLine(line({ description: "Vendor Payment", destination_account_name: null }), OWN);
    expect(c).toMatchObject({ flow_type: "bill_settlement", is_expense: false, affects_pl: false, direction: "outflow" });
  });

  it("Withdrawal between own accounts is an internal transfer", () => {
    const c = classifyBankLine(line({ destination_account_name: "Investment Account" }), OWN);
    expect(c).toMatchObject({ flow_type: "internal_transfer", is_expense: false, affects_pl: false, direction: "outflow" });
  });

  // A Ramp "Deposit" is the receiving end of a Chase -> Ramp wallet funding, and
  // the Chase side of that same movement is an internal transfer. Both ends now
  // say so; before, one movement was described two ways.
  it("Deposit is the receiving half of an internal transfer", () => {
    const c = classifyBankLine(line({ description: "Deposit", source_account_name: "OUTSIDE BANK", destination_account_name: "Operating Account" }), OWN);
    expect(c).toMatchObject({ flow_type: "internal_transfer", is_expense: false, affects_pl: false, direction: "inflow" });
  });

  it("a Withdrawal with no counterparty is unclassified (never silently an expense)", () => {
    const c = classifyBankLine(line({ destination_account_name: null }), OWN);
    expect(c).toMatchObject({ flow_type: "unclassified", is_expense: false, affects_pl: false, direction: "outflow" });
  });

  it.each(["WITHDRAWAL", "DEPOSIT"])("%s between two own accounts is an internal transfer", (description) => {
    const c = classifyBankLine(line({ description, source_account_name: "Investment Account", destination_account_name: "Operating Account" }), OWN);
    expect(c).toMatchObject({ flow_type: "internal_transfer", is_expense: false, affects_pl: false, direction: "outflow" });
  });

  it("money sent back to the linked bank account that funds the wallet is a transfer, not an expense", () => {
    const chase = "TPB OPERATING FUNDS (···· 4077)";
    const own = new Set([...OWN, ...linkedOwnAccounts([line({ description: "Deposit", source_account_name: chase })])]);
    expect(classifyBankLine(line({ destination_account_name: chase }), own)).toMatchObject({ flow_type: "internal_transfer", is_expense: false });
  });

  it("a vendor's refund deposit does not make the vendor an own account", () => {
    expect(linkedOwnAccounts([
      line({ description: "Deposit", source_account_name: "ERIE INS GROUP" }),
      line({ description: "Deposit", source_account_name: null }),
      line({ description: "Withdrawal", source_account_name: "OTHER (···· 1234)" }),
    ])).toEqual([]);
  });

  it("an unknown description is unclassified", () => {
    const c = classifyBankLine(line({ description: "Adjustment" }), OWN);
    expect(c).toMatchObject({ flow_type: "unclassified", is_expense: false, affects_pl: false });
  });

  it("a Withdrawal to a whitespace-only destination is unclassified, never a silent expense (regression)", () => {
    const c = classifyBankLine(line({ destination_account_name: "   " }), OWN);
    expect(c).toMatchObject({ flow_type: "unclassified", is_expense: false });
  });

  it("a Withdrawal to an own account whose name contains 'ramp' is an internal transfer, not a card settlement", () => {
    const ownWithRamp = new Set([...OWN, normalizeCounterparty("Ramp Reserve")]);
    const c = classifyBankLine(line({ destination_account_name: "Ramp Reserve" }), ownWithRamp);
    expect(c).toMatchObject({ flow_type: "internal_transfer", is_expense: false, affects_pl: false });
  });

  it("a Withdrawal whose amount+counterparty matches a recorded bill's total is a bill settlement, not a second expense", () => {
    const billTotals = buildBillTotals([
      { source_transaction_id: "bill-1:0", amount_cents: -400000, merchant_name: "Duke Energy" },
      { source_transaction_id: "bill-1:1", amount_cents: -83355, merchant_name: "Duke Energy" },
    ]);
    const c = classifyBankLine(
      line({ destination_account_name: "DUKEENERGY", amount: 4833.55 }),
      OWN,
      billTotals,
    );
    expect(c).toMatchObject({ flow_type: "bill_settlement", is_expense: false, affects_pl: false, direction: "outflow", counterparty_key: "dukeenergy" });
  });

  it("a Withdrawal that doesn't match any recorded bill total is still a plain operating expense", () => {
    const billTotals = buildBillTotals([{ source_transaction_id: "bill-1:0", amount_cents: -400000, merchant_name: "Duke Energy" }]);
    const c = classifyBankLine(line({ destination_account_name: "DUKEENERGY", amount: 999.99 }), OWN, billTotals);
    expect(c).toMatchObject({ flow_type: "operating_expense", is_expense: true, affects_pl: true });
  });
});

describe("buildBillTotals", () => {
  it("sums a bill's line items (stripping the :N suffix) keyed by normalized vendor", () => {
    const totals = buildBillTotals([
      { source_transaction_id: "b1:0", amount_cents: -10412, merchant_name: "Duke Energy" },
      { source_transaction_id: "b1:1", amount_cents: -472943, merchant_name: "Duke Energy" },
      { source_transaction_id: "b2:0", amount_cents: -50000, merchant_name: "Erie Insurance" },
    ]);
    expect(totals.get("dukeenergy")).toEqual(new Set([483355]));
    expect(totals.get("erieinsurance")).toEqual(new Set([50000]));
  });

  it("keeps multiple distinct totals for a vendor with more than one bill", () => {
    const totals = buildBillTotals([
      { source_transaction_id: "b1:0", amount_cents: -100000, merchant_name: "Duke Energy" },
      { source_transaction_id: "b2:0", amount_cents: -200000, merchant_name: "Duke Energy" },
    ]);
    expect(totals.get("dukeenergy")).toEqual(new Set([100000, 200000]));
  });
});

describe("buildBillTotals — duplicate line suppression", () => {
  // The real Duke Energy bill (7e05e00b…): 12 line items summing to 483355 cents.
  const DUKE_CENTS = [2200, 9891, 10412, 324205, 13958, 105540, 112, 900, 4167, 5010, 5952, 1008];
  const dukeLines = DUKE_CENTS.map((c, i) => ({
    source_transaction_id: `7e05e00b-f3c1-4e65-a5bf-ec8d3b47ac6e:${i}`,
    amount_cents: -c,
    merchant_name: "Duke Energy",
  }));

  it("totals a bill supplied once", () => {
    expect(buildBillTotals(dukeLines).get("dukeenergy")).toEqual(new Set([483355]));
  });

  it("does not double-count a bill supplied by both DB history and API batch", () => {
    expect(buildBillTotals([...dukeLines, ...dukeLines]).get("dukeenergy")).toEqual(new Set([483355]));
  });

  it("still classifies the bank debit as a settlement when the bill arrives twice", () => {
    const totals = buildBillTotals([...dukeLines, ...dukeLines]);
    const bankLine: RampBankLine = {
      id: "38ba080d-012d-43dc-bb34-d7942a6b6d90",
      amount: 4833.55,
      currency_code: "USD",
      date: "2026-07-16",
      description: "Withdrawal",
      source_account_name: "Checking",
      destination_account_name: "DUKEENERGY",
      sync_status: null,
    };
    expect(classifyBankLine(bankLine, new Set(["checking"]), totals).flow_type).toBe("bill_settlement");
  });

  it("keeps distinct bills from the same vendor as separate totals", () => {
    const second = [
      { source_transaction_id: "other-bill:0", amount_cents: -1000, merchant_name: "Duke Energy" },
      { source_transaction_id: "other-bill:1", amount_cents: -500, merchant_name: "Duke Energy" },
    ];
    expect(buildBillTotals([...dukeLines, ...second]).get("dukeenergy")).toEqual(new Set([483355, 1500]));
  });
});

describe("partitionBankLines", () => {
  const lines = [
    line({ id: "exp", description: "Withdrawal", destination_account_name: "ERIE INSURANCE", amount: 271.05 }),
    line({ id: "int", description: "Interest", source_account_name: null, destination_account_name: "Operating Account", amount: 40.01 }),
    line({ id: "xfer", description: "Withdrawal", destination_account_name: "Investment Account", amount: 5000 }),
  ];
  const { expenseRecords, ledgerRecords } = partitionBankLines(lines, OWN);

  it("routes operating expenses to expense records (ramp_object=bank, outflow-negative)", () => {
    expect(expenseRecords).toHaveLength(1);
    expect(expenseRecords[0]).toMatchObject({
      source: "ramp", ramp_object: "bank", source_transaction_id: "exp",
      amount_cents: -27105, merchant_name: "ERIE INSURANCE", counterparty_key: "erie insurance",
      external_account_id: null, qb_sync_status: "NOT_SYNC_READY", qb_synced_at: null, qb_remote_id: null,
    });
  });

  it("settles bank expenses as upper-case CLEARED", () => {
    // This writer emitted lower-case "cleared" for a long time, which is what
    // dropped every bank/payroll row off the cash-flow statement. expenses.state
    // now carries an upper-case-only CHECK (expenses_state_upper_check) and the
    // statements match it exactly, so lower-case here would both fail the insert
    // and, if the constraint were ever dropped, silently re-break cash flow.
    expect(expenseRecords[0].state).toBe("CLEARED");
  });

  it("routes interest + transfer to ledger records with flow_type + affects_pl and correct sign", () => {
    expect(ledgerRecords.map((r) => r.flow_type).sort()).toEqual(["internal_transfer", "other_income"]);
    const interest = ledgerRecords.find((r) => r.flow_type === "other_income")!;
    expect(interest).toMatchObject({ amount_cents: 4001, affects_pl: true, qb_sync_status: "NOT_SYNC_READY" });   // inflow positive
    const xfer = ledgerRecords.find((r) => r.flow_type === "internal_transfer")!;
    expect(xfer.amount_cents).toBe(-500000);                                     // outflow negative
    expect(xfer.affects_pl).toBe(false);
  });

  it("ledger records carry the normalized counterparty_key for auto-map", () => {
    // A Deposit from an outside bank is ledger-bound (not an expense) and has a
    // counterparty; its key must be persisted so counterparty rules can map it.
    const { ledgerRecords } = partitionBankLines(
      [line({ description: "Deposit", source_account_name: "STRIPE PAYMENTS", destination_account_name: "Operating Account" })],
      OWN,
    );
    expect(ledgerRecords[0]).toMatchObject({ counterparty_key: normalizeCounterparty("STRIPE PAYMENTS") });
  });

  it("routes a Withdrawal that settles a recorded bill to the ledger (bill_settlement), not to expenses (Duke Energy regression)", () => {
    const billTotals = buildBillTotals([
      { source_transaction_id: "duke-bill:0", amount_cents: -400000, merchant_name: "Duke Energy" },
      { source_transaction_id: "duke-bill:1", amount_cents: -83355, merchant_name: "Duke Energy" },
    ]);
    const { expenseRecords, ledgerRecords } = partitionBankLines(
      [line({ id: "duke-payment", destination_account_name: "DUKEENERGY", amount: 4833.55 })],
      OWN,
      billTotals,
    );
    expect(expenseRecords).toHaveLength(0);
    expect(ledgerRecords).toMatchObject([{ source_transaction_id: "duke-payment", flow_type: "bill_settlement", affects_pl: false, amount_cents: -483355 }]);
  });
});

import { syncBankLedger, type BankLedgerRecord } from "./bankLedger";

function fakeSupabase(
  existing: Record<string, { mapping_source: string; chart_of_accounts_id: string | null; flow_type?: string; affects_pl?: boolean }> = {},
  /** "<feed> <counterparty>" -> account id. A rule belongs to one bank feed. */
  counterpartyRules: Record<string, string> = {},
) {
  const upserts: BankLedgerRecord[] = [];
  return {
    upserts,
    from(table: string) {
      if (table === "expense_counterparty_mappings") {
        return {
          select() {
            return {
              // No .eq("source", ...) any more: rules are fetched for every feed
              // and matched to a record by (feed, counterparty).
              not: async () => ({
                data: Object.entries(counterpartyRules).map(([id, chart_of_accounts_id]) => {
                  const [source, ...rest] = id.split(" ");
                  return { source, counterparty_key: rest.join(" "), chart_of_accounts_id };
                }),
                error: null,
              }),
            };
          },
        };
      }
      return {
        select() { return { eq() { return { in: async () => ({ data: Object.entries(existing).map(([source_transaction_id, v]) => ({ source_transaction_id, ...v })), error: null }) }; } }; },
        upsert: async (rows: BankLedgerRecord[]) => { upserts.push(...rows); return { error: null }; },
      };
    },
  };
}

describe("syncBankLedger", () => {
  const rec: BankLedgerRecord = {
    source: "ramp", source_transaction_id: "int", amount_cents: 4001, currency_code: "USD",
    description: "Interest", counterparty_name: "Interest", counterparty_key: "interest", source_account_name: null,
    destination_account_name: "Operating Account", flow_type: "other_income", affects_pl: true, transaction_date: "2026-07-01",
    qb_sync_status: null, qb_synced_at: null, qb_remote_id: null,
  };

  it("upserts ledger rows and reports counts by flow_type", async () => {
    const sb = fakeSupabase();
    const res = await syncBankLedger(sb as never, [rec]);
    expect(res.imported).toBe(1);
    expect(res.by_flow_type.other_income).toBe(1);
    expect(sb.upserts[0]).toMatchObject({ source_transaction_id: "int", mapping_source: "unmapped", chart_of_accounts_id: null });
  });

  it("preserves a manually-coded row's mapping_source + chart_of_accounts_id across re-sync", async () => {
    const sb = fakeSupabase({ int: { mapping_source: "manual", chart_of_accounts_id: "coa-interest", flow_type: "other_income", affects_pl: true } });
    await syncBankLedger(sb as never, [rec]);
    expect(sb.upserts[0]).toMatchObject({ mapping_source: "manual", chart_of_accounts_id: "coa-interest" });
  });

  it("preserves a non-manual (e.g. rule-derived) prior chart_of_accounts_id across re-sync (fill-nulls-only)", async () => {
    const sb = fakeSupabase({ int: { mapping_source: "rule", chart_of_accounts_id: "coa-old-rule", flow_type: "other_income", affects_pl: true } });
    await syncBankLedger(sb as never, [rec]);
    expect(sb.upserts[0]).toMatchObject({ mapping_source: "rule", chart_of_accounts_id: "coa-old-rule" });
  });

  it("resolves chart_of_accounts_id from a counterparty rule for a fresh unmapped row", async () => {
    const sb = fakeSupabase({}, { "ramp interest": "coa-interest-income" });
    await syncBankLedger(sb as never, [rec]);
    expect(sb.upserts[0]).toMatchObject({ mapping_source: "rule", chart_of_accounts_id: "coa-interest-income" });
  });

  it("leaves a row unmapped when no counterparty rule matches", async () => {
    const sb = fakeSupabase({}, { "ramp gusto": "coa-payroll" });
    await syncBankLedger(sb as never, [rec]);
    expect(sb.upserts[0]).toMatchObject({ mapping_source: "unmapped", chart_of_accounts_id: null });
  });

  it("ignores another bank feed's rule for the same counterparty name", async () => {
    // A rule belongs to one feed. Matching on the name alone would code this Ramp
    // interest line to whatever account somebody chose for a Chase payee that
    // happens to share the name.
    const sb = fakeSupabase({}, { "plaid interest": "coa-somebody-elses-choice" });
    await syncBankLedger(sb as never, [rec]);
    expect(sb.upserts[0]).toMatchObject({ mapping_source: "unmapped", chart_of_accounts_id: null });
  });

  it("preserves a manual flow_type recode across re-sync, even when re-classification would revert it", async () => {
    // Prior human recode: an unclassified row was manually set to internal_transfer.
    const sb = fakeSupabase({
      unc: { mapping_source: "manual", chart_of_accounts_id: null, flow_type: "internal_transfer", affects_pl: false },
    });
    const reclassified: BankLedgerRecord = {
      source: "ramp", source_transaction_id: "unc", amount_cents: -500000, currency_code: "USD",
      description: "Withdrawal", counterparty_name: "Mystery Co", counterparty_key: "mystery co", source_account_name: "Operating Account",
      destination_account_name: "Mystery Co", flow_type: "unclassified", affects_pl: false, transaction_date: "2026-07-01",
      qb_sync_status: null, qb_synced_at: null, qb_remote_id: null,
    };
    await syncBankLedger(sb as never, [reclassified]);
    expect(sb.upserts[0]).toMatchObject({ flow_type: "internal_transfer", affects_pl: false, mapping_source: "manual" });
  });

  it("lets the freshly-classified flow_type through for a non-manual prior row", async () => {
    const sb = fakeSupabase({ int: { mapping_source: "unmapped", chart_of_accounts_id: null, flow_type: "unclassified", affects_pl: false } });
    await syncBankLedger(sb as never, [rec]);
    expect(sb.upserts[0]).toMatchObject({ flow_type: "other_income", affects_pl: true, mapping_source: "unmapped" });
  });
});

describe("selectPrunableExpenseIds", () => {
  const uncoded = { mapping_source: "unmapped", unmapped_accepted: false };
  const plain = { id: "e1", source_transaction_id: "s1", excluded_at: null, ...uncoded };
  const withSplit = { id: "e2", source_transaction_id: "s2", excluded_at: null, ...uncoded };
  const excluded = { id: "e3", source_transaction_id: "s3", excluded_at: "2026-07-20T00:00:00Z", ...uncoded };
  const withPayrollMatch = { id: "e4", source_transaction_id: "s4", excluded_at: null, ...uncoded };
  const pinned = { id: "e5", source_transaction_id: "s5", excluded_at: null, mapping_source: "manual", unmapped_accepted: false };

  it("deletes a reclassified row carrying no manual work", () => {
    const r = selectPrunableExpenseIds([plain], new Set());
    expect(r.deletable).toEqual(["e1"]);
    expect(r.skipped).toEqual([]);
  });

  it("keeps a row that has GL splits, so the cascade cannot destroy them", () => {
    const r = selectPrunableExpenseIds([withSplit], new Set(["e2"]));
    expect(r.deletable).toEqual([]);
    expect(r.skipped).toEqual(["s2"]);
  });

  it("keeps a manually excluded row", () => {
    const r = selectPrunableExpenseIds([excluded], new Set());
    expect(r.deletable).toEqual([]);
    expect(r.skipped).toEqual(["s3"]);
  });

  it("keeps a row matched to a payroll period, whose FK is NO ACTION (not cascading) and would otherwise raise on delete", () => {
    const r = selectPrunableExpenseIds([withPayrollMatch], new Set(["e4"]));
    expect(r.deletable).toEqual([]);
    expect(r.skipped).toEqual(["s4"]);
  });

  // Note what a pinned candidate does NOT carry: chart_of_accounts_id. The
  // partition cannot see what the pin points at, so a pin at an account and a
  // pin deliberately at nothing are the same decision and get the same answer.
  it("sets aside a row somebody pinned instead of deleting it", () => {
    const r = selectPrunableExpenseIds([pinned], new Set());
    expect(r.deletable).toEqual([]);
    expect(r.setAside).toEqual([{ id: "e5", source_transaction_id: "s5" }]);
  });

  it("sets aside a row accepted as needing no mapping, for the same reason", () => {
    const r = selectPrunableExpenseIds(
      [{ id: "e6", source_transaction_id: "s6", excluded_at: null, mapping_source: "unmapped", unmapped_accepted: true }],
      new Set(),
    );
    expect(r.deletable).toEqual([]);
    expect(r.setAside).toEqual([{ id: "e6", source_transaction_id: "s6" }]);
  });

  it("leaves a pinned row that also has a split alone entirely, because excluding a split row would strand its lines", () => {
    const r = selectPrunableExpenseIds([pinned], new Set(["e5"]));
    expect(r).toEqual({ deletable: [], skipped: ["s5"], setAside: [] });
  });

  it("partitions a mixed batch", () => {
    const r = selectPrunableExpenseIds([plain, withSplit, excluded, pinned], new Set(["e2"]));
    expect(r.deletable).toEqual(["e1"]);
    expect(r.skipped).toEqual(["s2", "s3"]);
    expect(r.setAside).toEqual([{ id: "e5", source_transaction_id: "s5" }]);
  });

  it("handles an empty batch", () => {
    expect(selectPrunableExpenseIds([], new Set())).toEqual({ deletable: [], skipped: [], setAside: [] });
  });
});

describe("setAsideReason", () => {
  it("names the flow the line was reclassified to, so the exclusion explains itself", () => {
    expect(setAsideReason("bill_settlement")).toContain("a bill settlement");
    expect(setAsideReason("bill_settlement")).toContain("coded by hand");
  });

  it("still reads as a sentence when the flow is unknown", () => {
    expect(setAsideReason(null)).toContain("a bank flow, not an expense");
  });
});
