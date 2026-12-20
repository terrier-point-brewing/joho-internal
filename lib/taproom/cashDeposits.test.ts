import { describe, expect, it } from "vitest";
import { cashAttention, matchBankLines, nextWindow, type BankDepositLine, type CashDeposit } from "./cashDeposits";
import { parseCashDepositInput, parseCashDepositPatch } from "./cashDepositInput";

function deposit(over: Partial<CashDeposit>): CashDeposit {
  return {
    id: "d1",
    covers_from: "2026-12-01",
    covers_through: "2026-12-14",
    counted_cents: 41200,
    expected_cents: 43000,
    deposited_on: "2026-12-15",
    notes: null,
    recorded_by: null,
    created_at: "2026-12-15T15:00:00Z",
    ...over,
  };
}

function line(over: Partial<BankDepositLine>): BankDepositLine {
  return { id: "l1", transaction_date: "2026-12-16", amount_cents: 41200, description: "ATM CASH DEPOSIT", ...over };
}

describe("matchBankLines", () => {
  it("ticks a deposit off against a bank line of the same amount within a week", () => {
    const [d] = matchBankLines([deposit({})], [line({})]);
    expect(d.status).toBe("in_bank");
    expect(d.bank).toEqual({ date: "2026-12-16", description: "ATM CASH DEPOSIT" });
  });

  it("never matches a near amount, an earlier line, or one more than a week later", () => {
    const lines = [
      line({ id: "near", amount_cents: 41199 }),
      line({ id: "early", transaction_date: "2026-12-14" }),
      line({ id: "late", transaction_date: "2026-12-23" }),
    ];
    expect(matchBankLines([deposit({})], lines)[0].status).toBe("deposited");
  });

  it("claims a bank line once, oldest deposit first", () => {
    const rows = [
      deposit({ id: "second", deposited_on: "2026-12-16" }),
      deposit({ id: "first", deposited_on: "2026-12-15" }),
    ];
    const out = matchBankLines(rows, [line({})]);
    expect(out.find((d) => d.id === "first")!.status).toBe("in_bank");
    expect(out.find((d) => d.id === "second")!.status).toBe("deposited");
  });

  it("leaves a counted row counted", () => {
    expect(matchBankLines([deposit({ deposited_on: null })], [line({})])[0].status).toBe("counted");
  });
});

describe("nextWindow", () => {
  it("starts the day after the last count and runs through yesterday", () => {
    expect(nextWindow([{ covers_through: "2026-12-06" }, { covers_through: "2026-11-22" }], "2026-12-20"))
      .toEqual({ from: "2026-12-07", through: "2026-12-19" });
  });

  it("covers the last two weeks when nothing has been recorded", () => {
    expect(nextWindow([], "2026-12-20")).toEqual({ from: "2026-12-06", through: "2026-12-19" });
  });

  it("reports nothing to count when the last count already covers yesterday", () => {
    const w = nextWindow([{ covers_through: "2026-12-19" }], "2026-12-20");
    expect(w.from > w.through).toBe(true);
  });
});

describe("cashAttention", () => {
  const inBank = matchBankLines([deposit({})], [line({})]);

  it("is quiet inside the fortnight", () => {
    expect(cashAttention(inBank, "2026-12-28")).toEqual([]);
  });

  it("asks for a count once two weeks have passed, and turns urgent after the grace days", () => {
    expect(cashAttention(inBank, "2026-12-29")).toEqual([
      { kind: "count_due", since: "2026-12-14", dueOn: "2026-12-28", urgent: false },
    ]);
    expect(cashAttention(inBank, "2027-01-01")[0]).toMatchObject({ kind: "count_due", urgent: true });
  });

  it("asks for a first count when nothing is on record, without calling it late", () => {
    expect(cashAttention([], "2026-12-20")).toEqual([{ kind: "count_due", since: null, dueOn: null, urgent: false }]);
  });

  it("flags cash counted and still in the building", () => {
    const counted = matchBankLines([deposit({ deposited_on: null })], []);
    expect(cashAttention(counted, "2026-12-16")[0]).toMatchObject({ kind: "not_deposited", urgent: false });
    expect(cashAttention(counted, "2026-12-18")[0]).toMatchObject({ kind: "not_deposited", urgent: true });
  });

  it("flags a deposit the bank never showed, only once the match window has passed", () => {
    const deposited = matchBankLines([deposit({})], []);
    expect(cashAttention(deposited, "2026-12-22")).toEqual([]);
    expect(cashAttention(deposited, "2026-12-23")[0]).toMatchObject({ kind: "not_in_bank" });
  });
});

describe("cash deposit input", () => {
  const today = "2026-12-20";
  const good = { covers_from: "2026-12-07", covers_through: "2026-12-19", counted_cents: 41200 };

  it("accepts a count with no deposit date", () => {
    expect(parseCashDepositInput(good, today)).toEqual({ ...good, deposited_on: null, notes: null });
  });

  it("refuses a backwards window, a future day, a fractional amount and a future deposit", () => {
    expect(parseCashDepositInput({ ...good, covers_from: "2026-12-20" }, today)).toHaveProperty("error");
    expect(parseCashDepositInput({ ...good, covers_through: "2026-12-21" }, today)).toHaveProperty("error");
    expect(parseCashDepositInput({ ...good, counted_cents: 412.5 }, today)).toHaveProperty("error");
    expect(parseCashDepositInput({ ...good, deposited_on: "2026-12-21" }, today)).toHaveProperty("error");
    expect(parseCashDepositInput({ ...good, deposited_on: "2026-12-01" }, today)).toHaveProperty("error");
  });

  it("patches only what was sent, and can clear the deposit date", () => {
    expect(parseCashDepositPatch({ deposited_on: null }, today)).toEqual({ deposited_on: null });
    expect(parseCashDepositPatch({ notes: "  short $5  " }, today)).toEqual({ notes: "short $5" });
    expect(parseCashDepositPatch({}, today)).toHaveProperty("error");
  });
});
