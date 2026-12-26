import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ upload: vi.fn(), status: vi.fn() }));
vi.mock("@/lib/ramp", async (orig) => ({ ...(await orig<object>()), uploadRampGlAccounts: m.upload }));
vi.mock("./rampBankFeed", () => ({ getRampConnectionStatus: m.status }));

import { accountsForRamp, sendAccountsToRamp, type ChartAccount } from "./rampAccounts";

const account = (id: string, account_type: string, over: Partial<ChartAccount> = {}): ChartAccount => ({
  id, account_type, account_name: `Name ${id}`, account_number: id, parent_id: null, is_active: true, excluded: false, ...over,
});
const db = (rows: ChartAccount[]) => ({
  from: () => ({ select: () => ({ order: async () => ({ data: rows, error: null }) }) }),
}) as unknown as Parameters<typeof sendAccountsToRamp>[0];

beforeEach(() => vi.resetAllMocks());

describe("accountsForRamp", () => {
  it("offers accounts money is spent on, with their number as the code", () => {
    expect(accountsForRamp([account("6210", "Expenses"), account("1520", "Fixed Assets"), account("2250", "Other Current Liabilities")])).toEqual([
      { id: "6210", name: "Name 6210", classification: "EXPENSE", code: "6210" },
      { id: "1520", name: "Name 1520", classification: "ASSET", code: "1520" },
      { id: "2250", name: "Name 2250", classification: "LIABILITY", code: "2250" },
    ]);
  });

  it("leaves out bank, card, payable and income accounts, headings, and accounts switched off", () => {
    const chart = [
      account("1030", "Bank"), account("2110", "Credit Card"), account("2000", "Accounts payable (A/P)"), account("4100", "Income"),
      account("6200", "Expenses"), account("6210", "Expenses", { parent_id: "6200" }),
      account("6997", "Expenses", { is_active: false }), account("2900", "Other Current Liabilities", { excluded: true }),
    ];
    expect(accountsForRamp(chart).map((a) => a.id)).toEqual(["6210"]);
  });
});

describe("sendAccountsToRamp", () => {
  it("sends the list while Ramp is connected to this app", async () => {
    m.status.mockResolvedValue({ connection: "app", provider: "TPB Internal" });
    expect(await sendAccountsToRamp(db([account("6210", "Expenses")]))).toBe(1);
    expect(m.upload).toHaveBeenCalledTimes(1);
  });

  it.each(["other", "none"])("sends nothing when the connection is %s", async (connection) => {
    m.status.mockResolvedValue({ connection, provider: null });
    expect(await sendAccountsToRamp(db([account("6210", "Expenses")]))).toBe(0);
    expect(m.upload).not.toHaveBeenCalled();
  });
});
