import { beforeEach, describe, expect, it, vi } from "vitest";

const ramp = vi.hoisted(() => ({
  getRampBankAccounts: vi.fn(), getRampBankTransactions: vi.fn(), getRampAccountingConnections: vi.fn(),
  createRampAccountingConnection: vi.fn(), reactivateRampAccountingConnection: vi.fn(), disconnectRampAccountingConnection: vi.fn(),
}));
vi.mock("@/lib/ramp", async (orig) => ({ ...(await orig<object>()), ...ramp }));

import {
  connectRampBankFeed, disconnectRampBankFeed, holdReissuedLines, readRampBankFeed, RampConnectionConflict, RAMP_CONNECTION_NAME,
} from "./rampBankFeed";
import type { RampBankLine } from "@/lib/ramp";
import type { createSupabaseAdminClient } from "@/lib/supabase/admin";

const line = (id: string, amount = 100, date = "2026-12-20T00:00:00Z"): RampBankLine => ({
  id, amount, date, currency_code: "USD", description: "Withdrawal",
  source_account_name: "Operating", destination_account_name: "DUKEENERGY", sync_status: null,
});
const stored = (id: string, cents = -10000, date = "2026-12-20") => ({ id, date, amount_cents: cents });
const ids = (ls: RampBankLine[]) => ls.map((l) => l.id);

beforeEach(() => vi.resetAllMocks());

describe("holdReissuedLines", () => {
  it("imports known and new lines when ids are stable", () => {
    const r = holdReissuedLines([line("a"), line("b")], [stored("a")]);
    expect(ids(r.lines)).toEqual(["a", "b"]);
    expect(r).toMatchObject({ held: [], known: 1 });
  });

  it("holds a stored line that came back under a new id, and still imports new ones", () => {
    const r = holdReissuedLines([line("a2"), line("c", 55)], [stored("a")]);
    expect(ids(r.held)).toEqual(["a2"]);
    expect(ids(r.lines)).toEqual(["c"]);
  });

  it("lets one stored line hold back only one feed line", () => {
    const r = holdReissuedLines([line("x"), line("y")], [stored("a")]);
    expect(r.held).toHaveLength(1);
    expect(r.lines).toHaveLength(1);
  });
});

describe("readRampBankFeed", () => {
  function db(rows: Record<string, unknown[]>) {
    return { from: (table: string) => {
      const q: Record<string, unknown> = {};
      for (const m of ["select", "eq", "gte", "lte", "order"]) q[m] = () => q;
      q.range = async (a: number, b: number) => ({ data: (rows[table] ?? []).slice(a, b + 1), error: null });
      return q;
    } } as unknown as ReturnType<typeof createSupabaseAdminClient>;
  }

  it("reports Ramp's refusal instead of throwing", async () => {
    ramp.getRampBankAccounts.mockResolvedValue([]);
    ramp.getRampBankTransactions.mockRejectedValue(new Error("AccountingProviderAccess does not exist"));
    expect(await readRampBankFeed(db({}), [])).toEqual({ ok: false, error: "AccountingProviderAccess does not exist" });
  });

  it("does not mistake a card-statement transfer for a vanished bank line", async () => {
    ramp.getRampBankAccounts.mockResolvedValue([]);
    ramp.getRampBankTransactions.mockResolvedValue([line("new")]);
    const rows = { bank_ledger: [{ source_transaction_id: "t1", transaction_date: "2026-12-20", amount_cents: -10000 }] };
    expect(await readRampBankFeed(db(rows), ["t1"])).toMatchObject({ ok: true, held: [] });
    expect(await readRampBankFeed(db(rows), [])).toMatchObject({ ok: true, held: [{ id: "new" }] });
  });
});

describe("connecting", () => {
  const conn = (provider: string, is_active: boolean, type = "API") => ({ id: `${provider}-id`, provider, is_active, type });

  it("creates a connection when none is active", async () => {
    ramp.getRampAccountingConnections.mockResolvedValue([conn("QuickBooks", false, "DIRECT")]);
    await connectRampBankFeed();
    expect(ramp.createRampAccountingConnection).toHaveBeenCalledWith(RAMP_CONNECTION_NAME);
  });

  it("relinks its own earlier connection rather than making a second", async () => {
    ramp.getRampAccountingConnections.mockResolvedValue([conn(RAMP_CONNECTION_NAME, false)]);
    await connectRampBankFeed();
    expect(ramp.reactivateRampAccountingConnection).toHaveBeenCalledWith(`${RAMP_CONNECTION_NAME}-id`);
    expect(ramp.createRampAccountingConnection).not.toHaveBeenCalled();
  });

  it("never replaces or drops another system's connection", async () => {
    ramp.getRampAccountingConnections.mockResolvedValue([conn("QuickBooks", true, "DIRECT")]);
    await expect(connectRampBankFeed()).rejects.toThrow(RampConnectionConflict);
    await expect(disconnectRampBankFeed()).rejects.toThrow(RampConnectionConflict);
    expect(ramp.createRampAccountingConnection).not.toHaveBeenCalled();
    expect(ramp.disconnectRampAccountingConnection).not.toHaveBeenCalled();
  });
});
