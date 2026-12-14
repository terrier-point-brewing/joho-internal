import { describe, it, expect } from "vitest";
import { bankLineNeedsAnAccount, totalUnassigned } from "./unassignedLines";

describe("bankLineNeedsAnAccount", () => {
  const bare = { has_account: false, has_splits: false };

  it("counts a line nobody has classified", () => {
    // Chase check #1006, November 2026: no payee in the feed, so no rule fired.
    expect(bankLineNeedsAnAccount({ ...bare, flow_type: "unclassified" })).toBe(true);
    expect(bankLineNeedsAnAccount({ ...bare, flow_type: null })).toBe(true);
  });

  it("counts a line classified as something that takes an account but given none", () => {
    expect(bankLineNeedsAnAccount({ ...bare, flow_type: "operating_expense" })).toBe(true);
    expect(bankLineNeedsAnAccount({ ...bare, flow_type: "other_income" })).toBe(true);
    expect(bankLineNeedsAnAccount({ ...bare, flow_type: "balance_sheet_movement" })).toBe(true);
  });

  it("is satisfied by split lines in place of one account", () => {
    // The acquisition wire: no account on the row, three split lines under it.
    expect(bankLineNeedsAnAccount({ flow_type: "balance_sheet_movement", has_account: false, has_splits: true })).toBe(false);
    expect(bankLineNeedsAnAccount({ flow_type: "operating_expense", has_account: true, has_splits: false })).toBe(false);
  });

  it("leaves alone a line that is recorded elsewhere and takes no account", () => {
    for (const flow_type of ["card_settlement", "bill_settlement", "deposit", "internal_transfer"]) {
      expect(bankLineNeedsAnAccount({ ...bare, flow_type })).toBe(false);
    }
  });
});

describe("totalUnassigned", () => {
  it("adds both feeds, and reads nothing as zero", () => {
    expect(totalUnassigned({ expenses: 2, bankLines: 3 })).toBe(5);
    expect(totalUnassigned(null)).toBe(0);
    expect(totalUnassigned(undefined)).toBe(0);
  });
});
