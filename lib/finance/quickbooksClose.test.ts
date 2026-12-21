import { describe, expect, it } from "vitest";
import type { ExpenseRecord } from "@/lib/finance/financials/aggregateRows";
import {
  openingInventoryCents,
  payrollEarnedBy,
  slicesTotal,
  BALANCING_ACCOUNT_NAME,
  buildCatchUpJournal,
  closedPeriods,
  closesByUpload,
  earlierMonthOwed,
  journalCsv,
  previousPeriodEnd,
  quickbooksCloseDue,
  sumRecorded,
  type AccountRef,
  type Journal,
  type Standing,
} from "./quickbooksClose";

const ACCOUNTS: AccountRef[] = [
  { id: "sales", accountName: "REVENUE:Taproom Sales", accountNumber: "4110", statementSection: "revenue" },
  { id: "wages", accountName: "OPERATING EXPENSES:Wages", accountNumber: "6110", statementSection: "expenses" },
  { id: "rent", accountName: "OPERATING EXPENSES:Rent", accountNumber: "6210", statementSection: "expenses" },
  { id: "cash", accountName: "Chase Checking", accountNumber: "1010", statementSection: "bank" },
  { id: "ap", accountName: "Accounts Payable", accountNumber: "2010", statementSection: "ap" },
];

/** Where the books stand: P&L accounts as running totals, balance-sheet accounts as balances. */
function standing(values: Record<string, number>, unmappedCents = 0): Standing {
  return { byAccount: new Map(Object.entries(values)), unmappedCents };
}

function build(periodEnd: string, s: Standing, recorded: Journal[], kind: "baseline" | "month" = "month") {
  return buildCatchUpJournal({ periodEnd, kind, standing: s, recorded: sumRecorded(recorded.flatMap((j) => j.lines)), accounts: ACCOUNTS });
}

function balanced(j: Journal): boolean {
  return j.lines.reduce((s, l) => s + l.debitCents, 0) === j.lines.reduce((s, l) => s + l.creditCents, 0);
}

// December: sold 1,000 to date, paid 600 wages to date, 500 in the bank, 100 owed. Ties (500 = 100 + 400).
const DEC = standing({ sales: 100000, wages: -60000, cash: 50000, ap: -10000 });

describe("buildCatchUpJournal", () => {
  it("with nothing recorded, is the whole position: the baseline", () => {
    const base = build("2026-12-31", DEC, [], "baseline");
    expect(base.lines.map((l) => [l.accountNumber, l.debitCents, l.creditCents])).toEqual([
      ["1010", 50000, 0],
      ["2010", 0, 10000],
      ["4110", 0, 100000],
      ["6110", 60000, 0],
    ]);
    expect(base.balancingCents).toBe(0);
    expect(base.journalNo).toBe("TPB-2026-12-BASE");
  });

  it("is only what changed since the last recorded entry", () => {
    const base = build("2026-12-31", DEC, [], "baseline");
    // January: 300 more sales, 200 more wages, cash up 100.
    const jan = build("2027-01-31", standing({ sales: 130000, wages: -80000, cash: 60000, ap: -10000 }), [base]);
    expect(jan.lines.map((l) => [l.accountNumber, l.debitCents, l.creditCents])).toEqual([
      ["1010", 10000, 0],
      ["4110", 0, 30000],
      ["6110", 20000, 0],
    ]);
    expect(jan.balancingCents).toBe(0);
    expect(jan.journalNo).toBe("TPB-2027-01");
  });

  it("carries a late correction to an old month on its real account, in the next entry", () => {
    const base = build("2026-12-31", DEC, [], "baseline");
    const jan = build("2027-01-31", standing({ sales: 130000, wages: -80000, cash: 60000, ap: -10000 }), [base]);
    // In February someone recodes 50 of last year's wages to rent, and nothing else happens.
    const feb = build("2027-02-28", standing({ sales: 130000, wages: -75000, rent: -5000, cash: 60000, ap: -10000 }), [base, jan]);
    expect(feb.lines.map((l) => [l.accountNumber, l.debitCents, l.creditCents])).toEqual([
      ["6110", 0, 5000],
      ["6210", 5000, 0],
    ]);
    expect(feb.balancingCents).toBe(0);
  });

  it("reverses an account that was recorded and has since emptied", () => {
    const base = build("2026-12-31", DEC, [], "baseline");
    // The payable is gone from the books entirely, so no standing mentions it any more.
    const jan = build("2027-01-31", standing({ sales: 100000, wages: -60000, cash: 40000 }), [base]);
    expect(jan.balancingCents).toBe(0);
    expect(jan.lines.find((l) => l.accountNumber === "2010")).toMatchObject({ debitCents: 10000, creditCents: 0 });
  });

  it("puts only the change in what does not tie on the balancing line, and the entry still balances", () => {
    // The books open 30 out: cash is 470, not 500.
    const base = build("2026-12-31", standing({ sales: 100000, wages: -60000, cash: 47000, ap: -10000 }), [], "baseline");
    expect(base.lines[base.lines.length - 1]).toMatchObject({ account: BALANCING_ACCOUNT_NAME, kind: "balancing", coaId: null, debitCents: 3000 });
    expect(balanced(base)).toBe(true);

    // January is clean, so the standing 30 is not charged again.
    const jan = build("2027-01-31", standing({ sales: 130000, wages: -80000, cash: 57000, ap: -10000 }), [base]);
    expect(jan.balancingCents).toBe(0);
    expect(jan.lines.some((l) => l.kind === "balancing")).toBe(false);

    // February goes a further 12 out.
    const feb = build("2027-02-28", standing({ sales: 130000, wages: -80000, cash: 55800, ap: -10000 }), [base, jan]);
    expect(feb.lines[feb.lines.length - 1]).toMatchObject({ kind: "balancing", debitCents: 1200, creditCents: 0 });
    expect(balanced(feb)).toBe(true);
  });

  it("after every entry, what is recorded equals where the books stand", () => {
    const base = build("2026-12-31", DEC, [], "baseline");
    const janStanding = standing({ sales: 130000, wages: -75000, rent: -5000, cash: 58800, ap: -12000 });
    const jan = build("2027-01-31", janStanding, [base]);
    const recorded = sumRecorded([...base.lines, ...jan.lines]);
    for (const [id, cents] of janStanding.byAccount) expect(recorded.get(id)).toBe(cents);
  });

  it("reports new money with no account instead of inventing a line for it, and not money already known about", () => {
    const j = build("2027-01-31", standing({}, -2500), []);
    expect(j.unmappedCents).toBe(-2500);
    expect(j.lines).toEqual([]);

    const known = buildCatchUpJournal({ periodEnd: "2027-01-31", kind: "month", standing: standing({}, -2500), recorded: new Map(), recordedUnmappedCents: -2500, accounts: ACCOUNTS });
    expect(known.unmappedCents).toBe(0);
  });
});

describe("journalCsv", () => {
  it("writes QuickBooks' journal import layout, one journal number throughout", () => {
    const rows = journalCsv(build("2026-12-31", DEC, [], "baseline")).trimEnd().split("\n");
    expect(rows[0]).toBe("Journal No,Journal Date,Account Name,Debits,Credits,Description");
    expect(rows[1]).toBe("TPB-2026-12-BASE,12/31/2026,Chase Checking,500.00,,Month-end close 2026-12 from TPB Internal");
    expect(rows[3]).toBe("TPB-2026-12-BASE,12/31/2026,REVENUE:Taproom Sales,,1000.00,Month-end close 2026-12 from TPB Internal");
    expect(rows).toHaveLength(5);
  });
});

describe("which months are owed", () => {
  const closed = (period_end: string, created_at = "2027-03-05T00:00:00Z") => ({ period_end, action: "closed" as const, created_at });

  it("is the recent months closed here and not yet uploaded", () => {
    expect(quickbooksCloseDue([closed("2027-01-31"), closed("2027-02-28")], new Set(["2027-01-31"]), "2027-03-21")).toEqual(["2027-02-28"]);
  });

  it("never asks for a month Ramp's sync already carried, which a journal would double count", () => {
    expect(closesByUpload("2026-12-31")).toBe(false);
    expect(closesByUpload("2027-01-31")).toBe(true);
    expect(quickbooksCloseDue([closed("2026-11-30"), closed("2026-12-31")], new Set(), "2027-01-10")).toEqual([]);
  });

  it("drops a month reopened here", () => {
    const reopened = { period_end: "2027-02-28", action: "reopened" as const, created_at: "2027-03-10T00:00:00Z" };
    expect(quickbooksCloseDue([closed("2027-02-28"), reopened], new Set(), "2027-03-21")).toEqual([]);
    expect(closedPeriods([closed("2027-02-28"), reopened]).size).toBe(0);
  });

  it("makes entries go in order", () => {
    const here = new Set(["2026-12-31", "2027-01-31", "2027-02-28", "2027-03-31"]);
    expect(earlierMonthOwed("2027-03-31", here, new Set(["2027-01-31"]))).toBe("2027-02-28");
    expect(earlierMonthOwed("2027-03-31", here, new Set(["2027-01-31", "2027-02-28"]))).toBeNull();
    expect(earlierMonthOwed("2027-01-31", here, new Set())).toBeNull();
    expect(previousPeriodEnd("2027-03-31")).toBe("2027-02-28");
    expect(previousPeriodEnd("2027-01-31")).toBe("2026-12-31");
  });

  describe("wages earned and not yet paid", () => {
    const coa = [
      { id: "wages", parentId: null, accountName: "Wages", accountNumber: "6110", accountType: "Expenses", statementSection: null },
      { id: "tips", parentId: null, accountName: "Undistributed Tips", accountNumber: "2310", accountType: "Other Current Liabilities", statementSection: null },
    ];
    const run = (over: Partial<ExpenseRecord>): ExpenseRecord => ({
      id: "run",
      chartOfAccountsId: "wages",
      amountCents: -140000,
      accountingDate: "2026-11-06",
      mappingSource: "rule",
      payrollPeriod: { start: "2026-10-25", end: "2026-11-07" }, // 7 days October, 7 November
      ...over,
    });

    it("counts the share of a later-dated pay run that falls by month end", () => {
      const slices = payrollEarnedBy([run({})], coa, "2026-10-31");
      expect(slices.byAccount.get("wages")).toBe(-70000);
      expect(slicesTotal(slices)).toBe(-70000);
    });

    it("ignores a run already dated by month end, one that began after it, and spending that is not payroll", () => {
      const slices = payrollEarnedBy(
        [
          run({ id: "paid", accountingDate: "2026-10-30", payrollPeriod: { start: "2026-10-11", end: "2026-10-24" } }),
          run({ id: "next", accountingDate: "2026-11-20", payrollPeriod: { start: "2026-11-08", end: "2026-11-21" } }),
          run({ id: "bill", payrollPeriod: null }),
        ],
        coa,
        "2026-10-31",
      );
      expect(slicesTotal(slices)).toBe(0);
    });

    it("leaves out a split line that is not a cost, and keeps one with no account", () => {
      const slices = payrollEarnedBy(
        [
          run({
            chartOfAccountsId: null,
            mappingSource: "unmapped",
            splitLines: [
              { chartOfAccountsId: "wages", amountCents: -100000, splitSource: "payroll_auto" },
              { chartOfAccountsId: "tips", amountCents: -40000, splitSource: "payroll_auto" },
            ],
          }),
          run({ id: "loose", chartOfAccountsId: null, mappingSource: "unmapped", amountCents: -2000 }),
        ],
        coa,
        "2026-10-31",
      );
      expect(slices.byAccount.get("wages")).toBe(-50000);
      expect(slices.byAccount.has("tips")).toBe(false);
      expect(slices.unmappedCents).toBe(-1000);
      expect(slicesTotal(slices)).toBe(-51000);
    });

    it("books the liability against the cost so the entry ties with no leftover line", () => {
      const journal = buildCatchUpJournal({
        periodEnd: "2027-01-31",
        kind: "month",
        standing: { byAccount: new Map([["wages", -70000], ["accrued", -70000]]), unmappedCents: 0 },
        recorded: new Map(),
        accounts: [
          { id: "wages", accountName: "Wages", accountNumber: "6110", statementSection: "expenses" },
          { id: "accrued", accountName: "Payroll Liabilities:Accrued Wages", accountNumber: "2330", statementSection: "liabilities" },
        ],
      });
      expect(journal.balancingCents).toBe(0);
      expect(journal.lines.find((l) => l.coaId === "accrued")).toMatchObject({ debitCents: 0, creditCents: 70000 });
      expect(journal.lines.find((l) => l.coaId === "wages")).toMatchObject({ debitCents: 70000, creditCents: 0 });
    });
  });

  it("names the leftover line from the chart's suspense account and never gives that account a line of its own", () => {
    const journal = buildCatchUpJournal({
      periodEnd: "2027-01-31",
      kind: "month",
      standing: { byAccount: new Map([["wages", -5000], ["suspense", 999]]), unmappedCents: 0 },
      recorded: new Map(),
      accounts: [
        { id: "wages", accountName: "Wages", accountNumber: "6110", statementSection: "expenses" },
        { id: "suspense", accountName: "Suspense", accountNumber: "2900", statementSection: "liabilities" },
      ],
    });
    expect(journal.lines).toHaveLength(2);
    expect(journal.lines[1]).toMatchObject({ account: "Suspense", accountNumber: "2900", kind: "balancing", coaId: null, creditCents: 5000 });
  });

  it("counts each shelf's first-ever value as opening stock, once it has been valued", () => {
    const series: { valueByMonth: Record<string, number> }[] = [
      { valueByMonth: { "2026-07": 3000000, "2026-08": 3100000 } },
      { valueByMonth: { "2026-09": 500000 } },
      { valueByMonth: {} },
    ];
    expect(openingInventoryCents(series, "2026-08")).toBe(3000000);
    expect(openingInventoryCents(series, "2026-11")).toBe(3500000);
    expect(openingInventoryCents(series, "2026-06")).toBe(0);
  });
});
