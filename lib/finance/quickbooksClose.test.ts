import { describe, expect, it } from "vitest";
import type { ExpenseRecord } from "@/lib/finance/financials/aggregateRows";
import {
  isStartingPeriod,
  journalKindFor,
  matchTrialBalance,
  parseTrialBalance,
  partyNameFor,
  splitNumberedName,
  CLOSE_CUSTOMER_NAME,
  CLOSE_VENDOR_NAME,
  quickbooksOnlyLines,
  trialBalanceRecorded,
  openingInventoryCents,
  payrollEarnedBy,
  slicesTotal,
  BALANCING_ACCOUNT_NAME,
  buildCatchUpJournal,
  closedPeriods,
  closesByUpload,
  earlierMonthOwed,
  journalCsv,
  quickbooksAccountName,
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
    expect(rows[0]).toBe("Journal No,Journal Date,Account Name,Debits,Credits,Description,Name");
    expect(rows[1]).toBe("TPB-2026-12-BASE,12/31/2026,1010 Chase Checking,500.00,,Month-end close 2026-12 from TPB Internal,");
    expect(rows[3]).toBe("TPB-2026-12-BASE,12/31/2026,4110 REVENUE:Taproom Sales,,1000.00,Month-end close 2026-12 from TPB Internal,");
    expect(rows).toHaveLength(5);
  });

  it("writes each account as its own number then its full path, the one spelling QuickBooks accepted", () => {
    expect(quickbooksAccountName({ account: "Cash & Bank Accounts:Chase Operating Account", accountNumber: "1020" })).toBe("1020 Cash & Bank Accounts:Chase Operating Account");
    expect(quickbooksAccountName({ account: "Prepaid Expenses", accountNumber: "1300" })).toBe("1300 Prepaid Expenses");
    // An account QuickBooks holds with no number goes by its name alone.
    expect(quickbooksAccountName({ account: "Uncategorized Expense", accountNumber: null })).toBe("Uncategorized Expense");
  });

  it("names a stand-in customer or supplier on receivable and payable lines, which QuickBooks refuses without one", () => {
    const accounts: AccountRef[] = [...ACCOUNTS, { id: "ar", accountName: "Accounts receivable", accountNumber: "1100", statementSection: "ar" }];
    const sections = new Map(accounts.map((a) => [a.id, a.statementSection]));
    expect(partyNameFor({ coaId: "ar", account: "Accounts receivable" }, sections)).toBe(CLOSE_CUSTOMER_NAME);
    expect(partyNameFor({ coaId: "ap", account: "Accounts Payable" }, sections)).toBe(CLOSE_VENDOR_NAME);
    expect(partyNameFor({ coaId: "cash", account: "Chase Checking" }, sections)).toBe("");
    // An account only QuickBooks has is judged by its name.
    expect(partyNameFor({ coaId: null, account: "Accounts Payable (A/P)" }, sections)).toBe(CLOSE_VENDOR_NAME);
    expect(partyNameFor({ coaId: null, account: "Uncategorized Expense" }, sections)).toBe("");

    const standing: Standing = { byAccount: new Map([["cash", 50000], ["ap", -50000]]), unmappedCents: 0 };
    const journal = buildCatchUpJournal({ periodEnd: "2026-12-31", kind: "baseline", standing, recorded: new Map(), accounts });
    const rows = journalCsv(journal, accounts).trimEnd().split("\n");
    expect(rows[2]).toBe(`TPB-2026-12-BASE,12/31/2026,2010 Accounts Payable,,500.00,Month-end close 2026-12 from TPB Internal,${CLOSE_VENDOR_NAME}`);
  });
});

describe("which months are owed", () => {
  const closed = (period_end: string, created_at = "2027-03-05T00:00:00Z") => ({ period_end, action: "closed" as const, created_at });

  it("is the recent months closed here and not yet uploaded", () => {
    expect(quickbooksCloseDue([closed("2027-01-31"), closed("2027-02-28")], new Set(["2027-01-31"]), "2027-03-21")).toEqual(["2027-02-28"]);
  });

  it("starts at the starting month: it is owed, and nothing before it ever is", () => {
    expect(closesByUpload("2026-11-30")).toBe(false);
    expect(closesByUpload("2026-12-31")).toBe(true);
    expect(isStartingPeriod("2026-12-31")).toBe(true);
    expect(isStartingPeriod("2027-01-31")).toBe(false);
    expect(journalKindFor("2026-12-31")).toBe("baseline");
    expect(journalKindFor("2027-01-31")).toBe("month");
    expect(quickbooksCloseDue([closed("2026-11-30"), closed("2026-12-31")], new Set(), "2027-01-10")).toEqual(["2026-12-31"]);
  });

  it("drops a month reopened here", () => {
    const reopened = { period_end: "2027-02-28", action: "reopened" as const, created_at: "2027-03-10T00:00:00Z" };
    expect(quickbooksCloseDue([closed("2027-02-28"), reopened], new Set(), "2027-03-21")).toEqual([]);
    expect(closedPeriods([closed("2027-02-28"), reopened]).size).toBe(0);
  });

  it("makes entries go in order", () => {
    const here = new Set(["2026-12-31", "2027-01-31", "2027-02-28", "2027-03-31"]);
    expect(earlierMonthOwed("2027-03-31", here, new Set(["2026-12-31", "2027-01-31"]))).toBe("2027-02-28");
    expect(earlierMonthOwed("2027-03-31", here, new Set(["2026-12-31", "2027-01-31", "2027-02-28"]))).toBeNull();
    // The starting entry comes before the first month.
    expect(earlierMonthOwed("2027-01-31", here, new Set())).toBe("2026-12-31");
    expect(earlierMonthOwed("2026-12-31", here, new Set())).toBeNull();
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

describe("QuickBooks' trial balance as the starting point", () => {
  const accounts = [
    { id: "chase", accountName: "Cash & Bank Accounts:Chase Operating Account", accountNumber: "1020", statementSection: "assets" },
    { id: "sales", accountName: "Revenue:Taproom Sales", accountNumber: "4010", statementSection: "revenue" },
    { id: "wages", accountName: "Payroll:Wages", accountNumber: "6110", statementSection: "expenses" },
    { id: "card", accountName: "Credit Cards:Ramp Card", accountNumber: "2110", statementSection: "liabilities" },
    { id: "retained", accountName: "Retained Earnings", accountNumber: "3300", statementSection: "equity" },
    { id: "suspense", accountName: "Suspense", accountNumber: "2900", statementSection: "liabilities" },
  ];
  const file = [
    "Terrier Point Brewing",
    "Trial Balance",
    '"As of December 31, 2026"',
    "",
    ",Debit,Credit",
    '1020 Cash & Bank Accounts:Chase Operating Account,"$1,500.00",',
    "Ramp Card,,300.00",
    "6110 Payroll:Wages,800.00,",
    "Revenue:Taproom Sales,,1900.00",
    "Uncategorized Expense,100.00,",
    "Retained Earnings,,200.00",
    '"TOTAL","$2,400.00","$2,400.00"',
    "",
    '"Monday, Jan 4, 2027 09:15:02 AM GMT-5 - Accrual Basis"',
  ].join("\r\n");

  it("reads the account rows and nothing else", () => {
    const rows = parseTrialBalance(file);
    expect(rows.map((r) => r.name)).toEqual([
      "Cash & Bank Accounts:Chase Operating Account",
      "Ramp Card",
      "Payroll:Wages",
      "Revenue:Taproom Sales",
      "Uncategorized Expense",
      "Retained Earnings",
    ]);
    expect(rows[0]).toMatchObject({ accountNumber: "1020", debitCents: 150000, creditCents: 0 });
    expect(rows[1]).toMatchObject({ accountNumber: null, debitCents: 0, creditCents: 30000 });
  });

  it("takes the account's own number, wherever QuickBooks prints it", () => {
    expect(splitNumberedName("1020 Cash & Bank Accounts:Chase Operating Account")).toEqual({ name: "Cash & Bank Accounts:Chase Operating Account", accountNumber: "1020" });
    // A number on every part: the last one is the account's, not its parent's.
    expect(splitNumberedName("1000 Cash & Bank Accounts:1020 Chase Operating Account")).toEqual({ name: "Cash & Bank Accounts:Chase Operating Account", accountNumber: "1020" });
    expect(splitNumberedName("Ramp Card")).toEqual({ name: "Ramp Card", accountNumber: null });

    const rows = parseTrialBalance(",Debit,Credit\n1000 Cash & Bank Accounts:1020 Chase Operating Account,100.00,\n6100 Payroll:6110 Wages,,100.00");
    const hit = matchTrialBalance(rows, accounts, new Set());
    expect(hit.map((l) => l.coaId)).toEqual(["chase", "wages"]);
  });

  it("lets the name decide when two chart accounts share a number", () => {
    const twins: AccountRef[] = [
      { id: "refunds", accountName: "Sales Returns & Refunds", accountNumber: "4999", statementSection: "revenue" },
      { id: "unapplied", accountName: "Unapplied Cash Payment Income", accountNumber: "4999", statementSection: "revenue" },
      { id: "cash", accountName: "Chase", accountNumber: "1020", statementSection: "bank" },
    ];
    const rows = parseTrialBalance(",Debit,Credit\n4999 Sales Returns & Refunds,70.00,\n4999 Unapplied Cash Payment Income,,20.00\n1020 Chase,,50.00");
    expect(matchTrialBalance(rows, twins, new Set()).map((l) => l.coaId)).toEqual(["refunds", "unapplied", "cash"]);
  });

  it("refuses a file that is not a trial balance", () => {
    expect(() => parseTrialBalance("Date,Name,Memo\n1/1/2027,Bob,hello")).toThrow(/No accounts were found/);
    expect(() => parseTrialBalance(",Debit,Credit\nCash,100.00,\nSales,,90.00")).toThrow(/not equal/);
  });

  it("turns a negative figure into a balance on the other side", () => {
    const rows = parseTrialBalance(",Debit,Credit\nCash,(50.00),\nSales,,-50.00");
    expect(rows[0]).toMatchObject({ debitCents: 0, creditCents: 5000 });
    expect(rows[1]).toMatchObject({ debitCents: 5000, creditCents: 0 });
  });

  const matched = () => matchTrialBalance(parseTrialBalance(file), accounts, new Set(["retained", "suspense"]));

  it("matches by number, then full name, then a unique last part, in the app's signs", () => {
    const by = new Map(matched().map((l) => [l.name, l]));
    expect(by.get("Cash & Bank Accounts:Chase Operating Account")).toMatchObject({ coaId: "chase", signedCents: 150000 });
    expect(by.get("Ramp Card")).toMatchObject({ coaId: "card", signedCents: -30000 });
    expect(by.get("Payroll:Wages")).toMatchObject({ coaId: "wages", signedCents: -80000 });
    expect(by.get("Revenue:Taproom Sales")).toMatchObject({ coaId: "sales", signedCents: 190000 });
    expect(by.get("Uncategorized Expense")).toMatchObject({ coaId: null, signedCents: 0, ignored: false });
    expect(by.get("Retained Earnings")).toMatchObject({ coaId: "retained", signedCents: 0, ignored: true });
    expect(trialBalanceRecorded(matched()).has("retained")).toBe(false);
  });

  it("builds a starting entry that takes QuickBooks from its own balances to the app's, and empties what the app has no account for", () => {
    const standing = { byAccount: new Map([["chase", 150000], ["card", -50000], ["wages", -120000], ["sales", 220000]]), unmappedCents: 0 };
    const journal = buildCatchUpJournal({
      periodEnd: "2026-12-31",
      kind: "baseline",
      standing,
      recorded: trialBalanceRecorded(matched()),
      accounts,
      quickbooksOnly: quickbooksOnlyLines(matched()),
    });
    const line = (id: string | null, name?: string) => journal.lines.find((l) => (id ? l.coaId === id : l.account === name));
    expect(line("chase")).toBeUndefined(); // already right in QuickBooks
    expect(line("card")).toMatchObject({ creditCents: 20000 });
    expect(line("wages")).toMatchObject({ debitCents: 40000 });
    expect(line("sales")).toMatchObject({ creditCents: 30000 });
    expect(line(null, "Uncategorized Expense")).toMatchObject({ kind: "quickbooks_only", creditCents: 10000, debitCents: 0 });
    // Debits 400.00, credits 600.00: the 200.00 QuickBooks holds in retained earnings, which the entry leaves alone.
    expect(line(null, "Suspense")).toMatchObject({ kind: "balancing", debitCents: 20000 });
    const debits = journal.lines.reduce((s, l) => s + l.debitCents, 0);
    const credits = journal.lines.reduce((s, l) => s + l.creditCents, 0);
    expect(debits).toBe(credits);
  });

  it("measures the next month from the trial balance plus the starting entry", () => {
    const standingDec = { byAccount: new Map([["chase", 150000], ["wages", -120000]]), unmappedCents: 0 };
    const start = buildCatchUpJournal({ periodEnd: "2026-12-31", kind: "baseline", standing: standingDec, recorded: trialBalanceRecorded(matched()), accounts });
    const held = trialBalanceRecorded(matched());
    for (const [id, cents] of sumRecorded(start.lines)) held.set(id, (held.get(id) ?? 0) + cents);
    expect(held.get("chase")).toBe(150000);
    expect(held.get("wages")).toBe(-120000);
    expect(held.get("card") ?? 0).toBe(0);
    expect(held.get("sales") ?? 0).toBe(0);
  });
});
