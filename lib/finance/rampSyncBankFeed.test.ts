// The bank feed failing must cost bank lines and nothing else.
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ refresh: vi.fn(), syncExpenses: vi.fn(), syncLedger: vi.fn(), feed: vi.fn(), bills: vi.fn(), none: async () => [] }));

vi.mock("@/lib/ramp", async (orig) => ({
  ...(await orig<object>()),
  getRampTransactions: m.none, getRampTransfers: m.none, getRampStatements: m.none, getRampReimbursements: m.none, getRampBills: m.bills,
}));
vi.mock("./rampBankFeed", () => ({ readRampBankFeed: m.feed }));
vi.mock("./rampExpenses", async (orig) => ({ ...(await orig<object>()), syncExpenseRecords: m.syncExpenses, refreshBillSettlement: m.refresh }));
vi.mock("./bankLedger", async (orig) => ({ ...(await orig<object>()), syncBankLedger: m.syncLedger }));
vi.mock("./rampArchivedBills", () => ({ setAsideArchivedBills: async () => ({ setAside: [], inClosedMonth: [], errors: [] }) }));
vi.mock("./payrollMatching", () => ({ matchAllPendingPeriods: async () => ({ periodsMatched: 0, charges: 0, errors: [] }) }));
vi.mock("./rampGlAccounts", () => ({ syncRampGlAccounts: async () => ({ synced: 0 }) }));
vi.mock("./spendReview", () => ({ codeTrustedSuggestions: async () => ({ coded: 0, failed: [] }) }));

import { syncAllRamp } from "./rampSync";

const chain: Record<string, unknown> = { then: (ok: (v: unknown) => void) => ok({ data: [], error: null }) };
for (const k of ["select", "eq", "gte", "in", "is"]) chain[k] = () => chain;
const db = { from: () => chain } as unknown as Parameters<typeof syncAllRamp>[0];

const bill = {
  id: "b1", vendor_name: "Prairie Malt", amount: 10, currency_code: "USD", status: "OPEN", approval_status: "APPROVED",
  accounting_date: "2026-12-24", line_items: [], payment_transaction_ids: [],
};

beforeEach(() => {
  vi.resetAllMocks();
  m.bills.mockResolvedValue([bill]);
  m.refresh.mockResolvedValue({ refreshed: 1 });
  m.syncExpenses.mockResolvedValue({ imported: 1 });
  m.syncLedger.mockResolvedValue({ imported: 0, by_flow_type: {} });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("syncAllRamp when the bank feed is refused", () => {
  it("still imports bills and refreshes their approval, and reports the gap", async () => {
    m.feed.mockResolvedValue({ ok: false, error: "AccountingProviderAccess does not exist" });
    const result = await syncAllRamp(db, "2026-11-10", "2026-12-25");
    expect(m.syncExpenses.mock.calls[0][1]).toMatchObject([{ ramp_object: "bill", ramp_approval_status: "APPROVED" }]);
    expect(m.refresh).toHaveBeenCalledWith(db, [bill]);
    expect(result.bankFeedError).toBe("AccountingProviderAccess does not exist");
  });

  it("reports no gap when the feed was read", async () => {
    m.feed.mockResolvedValue({ ok: true, accounts: [], lines: [], held: [], known: 0 });
    expect((await syncAllRamp(db)).bankFeedError).toBeNull();
  });
});
