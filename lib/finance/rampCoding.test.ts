import { describe, it, expect } from "vitest";
import { rampCodingBlocker, pickRampAccount, parseBillLineKey, withLineRecoded, type RampGlAccountRow } from "./rampCoding";
import type { RampBillLineInput } from "@/lib/ramp";

const card = (over: Record<string, unknown> = {}) =>
  ({ source: "ramp", ramp_object: "card", state: "CLEARED", qb_sync_status: "NOT_SYNC_READY", ...over });

describe("rampCodingBlocker", () => {
  it("lets a cleared, unsynced card transaction and a paid, unsynced bill through", () => {
    expect(rampCodingBlocker(card())).toBeNull();
    expect(rampCodingBlocker(card({ qb_sync_status: "SYNC_READY" }))).toBeNull();
    expect(rampCodingBlocker(card({ ramp_object: null }))).toBeNull();
    expect(rampCodingBlocker(card({ ramp_object: "bill", state: "PAID", qb_sync_status: "NOT_SYNCED" }))).toBeNull();
  });

  it("refuses what Ramp has no endpoint for, and says where to do it", () => {
    expect(rampCodingBlocker(card({ ramp_object: "reimbursement" }))).toMatch(/reimbursement.*Code it in Ramp/);
    expect(rampCodingBlocker(card({ ramp_object: "bank" }))).toMatch(/bank withdrawal.*Code it in Ramp/);
    expect(rampCodingBlocker(card({ source: "plaid" }))).toMatch(/Only Ramp spend/);
  });

  // Changing Ramp after the push would leave Ramp and the books disagreeing.
  it("refuses anything already in QuickBooks", () => {
    for (const status of ["SYNCED", "BILL_SYNCED", "BILL_AND_PAYMENT_SYNCED"]) {
      expect(rampCodingBlocker(card({ ramp_object: "bill", state: "PAID", qb_sync_status: status }))).toMatch(/already in QuickBooks/);
    }
  });

  it("refuses a card charge that has not cleared", () => {
    expect(rampCodingBlocker(card({ state: "PENDING" }))).toMatch(/not cleared/);
  });

  // Untried against Ramp: an edited open bill may go back through approval.
  it("refuses a bill that is still open", () => {
    expect(rampCodingBlocker(card({ ramp_object: "bill", state: "OPEN", qb_sync_status: "NOT_SYNCED" }))).toMatch(/still open/);
    expect(rampCodingBlocker(card({ ramp_object: "bill", state: null, qb_sync_status: "NOT_SYNCED" }))).toMatch(/still open/);
  });
});

const gl = (over: Partial<RampGlAccountRow> = {}): RampGlAccountRow => ({
  ramp_id: "r-1", external_id: "1150040043", code: "6210", name: "Rent", is_active: true,
  field_ramp_id: "f-1", field_external_id: "QuickbooksCategory", ...over,
});

describe("pickRampAccount", () => {
  it("matches the one active category with the account's number", () => {
    expect(pickRampAccount("6210", [gl(), gl({ ramp_id: "r-2", code: "6220" })])).toEqual({ account: gl() });
    expect(pickRampAccount(" 6210 ", [gl()])).toEqual({ account: gl() });
  });

  it("ignores a retired category", () => {
    expect(pickRampAccount("6210", [gl({ is_active: false })])).toEqual({ problem: expect.stringMatching(/no active category numbered 6210/) });
  });

  it("refuses to choose between two active categories with the same number", () => {
    expect(pickRampAccount("6210", [gl(), gl({ ramp_id: "r-2" })])).toEqual({ problem: expect.stringMatching(/2 active categories/) });
  });

  it("says so when the category list has never been synced, rather than blaming the account", () => {
    expect(pickRampAccount("6210", [])).toEqual({ problem: expect.stringMatching(/not been loaded yet/) });
  });

  it("cannot match an account that has no number", () => {
    expect(pickRampAccount(null, [gl()])).toEqual({ problem: expect.stringMatching(/no account number/) });
    expect(pickRampAccount("  ", [gl()])).toEqual({ problem: expect.stringMatching(/no account number/) });
  });
});

describe("parseBillLineKey", () => {
  it("splits the bill id from the line index", () => {
    expect(parseBillLineKey("81aef662-10f2:3")).toEqual({ billId: "81aef662-10f2", index: 3 });
  });
  it("rejects a key that is not a bill line", () => {
    expect(parseBillLineKey("f24f2155-b1f3")).toBeNull();
    expect(parseBillLineKey("abc:x")).toBeNull();
    expect(parseBillLineKey(":1")).toBeNull();
  });
});

describe("withLineRecoded", () => {
  const line = (id: string, option: string | null): RampBillLineInput => ({
    id, amount: "10.00", memo: id,
    accounting_field_selections: [
      ...(option ? [{ field_external_id: "QuickbooksCategory", field_option_external_id: option }] : []),
      { field_external_id: "QuickbooksBillable", field_option_external_id: "true" },
    ],
  });
  const category = { fieldExternalId: "QuickbooksCategory", optionExternalId: "NEW" };

  // The update replaces every line, so the untouched ones must come back identical.
  it("changes one line's category and returns every other line exactly as it was", () => {
    const lines = [line("a", "OLD"), line("b", "OLD"), line("c", null)];
    const out = withLineRecoded(lines, { lineItemId: "b", index: 0 }, category);
    if (!("lines" in out)) throw new Error("expected lines");
    expect(out.lines).toHaveLength(3);
    expect(out.lines[0]).toEqual(lines[0]);
    expect(out.lines[2]).toEqual(lines[2]);
    expect(out.lines[1].accounting_field_selections).toEqual([
      { field_external_id: "QuickbooksBillable", field_option_external_id: "true" },
      { field_external_id: "QuickbooksCategory", field_option_external_id: "NEW" },
    ]);
    expect(out.lines[1]).toMatchObject({ id: "b", amount: "10.00", memo: "b" });
  });

  it("adds a category to a line that had none, keeping its other fields", () => {
    const out = withLineRecoded([line("c", null)], { lineItemId: "c", index: 0 }, category);
    if (!("lines" in out)) throw new Error("expected lines");
    expect(out.lines[0].accounting_field_selections).toHaveLength(2);
  });

  it("finds the line by its Ramp id, not its position, when lines have moved", () => {
    const out = withLineRecoded([line("b", "OLD"), line("a", "OLD")], { lineItemId: "a", index: 0 }, category);
    if (!("lines" in out)) throw new Error("expected lines");
    expect(out.lines[0]).toEqual(line("b", "OLD"));
    expect(out.lines[1].accounting_field_selections).toContainEqual({ field_external_id: "QuickbooksCategory", field_option_external_id: "NEW" });
  });

  it("falls back to position for a row stored before the line id was kept", () => {
    const out = withLineRecoded([line("a", "OLD"), line("b", "OLD")], { lineItemId: null, index: 1 }, category);
    if (!("lines" in out)) throw new Error("expected lines");
    expect(out.lines[0]).toEqual(line("a", "OLD"));
    expect(out.lines[1].accounting_field_selections).toContainEqual({ field_external_id: "QuickbooksCategory", field_option_external_id: "NEW" });
  });

  it("reports a line that is no longer on the bill rather than touching another", () => {
    expect(withLineRecoded([line("a", "OLD")], { lineItemId: "gone", index: 0 }, category)).toEqual({ problem: expect.stringMatching(/no longer on the bill/) });
    expect(withLineRecoded([line("a", "OLD")], { lineItemId: null, index: 4 }, category)).toEqual({ problem: expect.stringMatching(/no longer on the bill/) });
  });
});
