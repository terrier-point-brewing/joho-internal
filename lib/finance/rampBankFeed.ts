/**
 * Ramp's bank lines, and the accounting connection Ramp requires to serve them.
 *
 * Ramp hands out bank transactions only as "transactions to sync to your
 * accounting system", so the endpoint refuses everyone unless one is connected.
 * QuickBooks was that connection until 2026-12-23. This app can be it instead:
 * Ramp accepts any API client as an accounting provider. Nothing is pushed
 * anywhere by it; it exists so the feed can be read.
 *
 * ── Lines Ramp hands back under a new id ─────────────────────────────────────
 * Rows are keyed on Ramp's id, and nothing in Ramp's documentation promises
 * that the ids survive a change of connection. If they do not, every line
 * already stored would import a second time and count twice. So a line with an
 * unknown id is held back when a stored Ramp bank line of the same day and
 * amount has itself vanished from the feed. One stored line excuses one feed
 * line, so two genuine payments of the same amount both get in.
 */
import {
  getRampBankAccounts, getRampBankTransactions,
  getRampAccountingConnections, createRampAccountingConnection,
  reactivateRampAccountingConnection, disconnectRampAccountingConnection,
  type RampBankAccount, type RampBankLine,
} from "@/lib/ramp";
import { fetchAllRows } from "@/lib/supabase/paginate";
import type { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { dollarsToCents } from "./expenses";

type AdminClient = ReturnType<typeof createSupabaseAdminClient>;

/** What Ramp's own screens call this app. Also how the app recognises its own connection. */
export const RAMP_CONNECTION_NAME = "TPB Internal";

export interface StoredBankLine { id: string; date: string | null; amount_cents: number }

/** Pure. Splits the feed into lines to import and lines that are stored ones under a new id. */
export function holdReissuedLines(
  lines: RampBankLine[],
  stored: StoredBankLine[],
): { lines: RampBankLine[]; held: RampBankLine[]; known: number } {
  const key = (date: string | null, cents: number) => `${(date ?? "").slice(0, 10)}|${Math.abs(cents)}`;
  const feedIds = new Set(lines.map((l) => l.id));
  const storedIds = new Set(stored.map((s) => s.id));

  const vanished = new Map<string, number>();
  for (const s of stored) {
    if (!feedIds.has(s.id)) vanished.set(key(s.date, s.amount_cents), (vanished.get(key(s.date, s.amount_cents)) ?? 0) + 1);
  }

  const out = { lines: [] as RampBankLine[], held: [] as RampBankLine[], known: 0 };
  for (const line of lines) {
    if (storedIds.has(line.id)) { out.known++; out.lines.push(line); continue; }
    const k = key(line.date, dollarsToCents(line.amount));
    const left = vanished.get(k) ?? 0;
    if (left > 0) { vanished.set(k, left - 1); out.held.push(line); }
    else out.lines.push(line);
  }
  return out;
}

/** Bank lines already stored for the window, from both tables they can land in. */
async function loadStoredLines(supabase: AdminClient, transferIds: string[], from?: string, to?: string): Promise<StoredBankLine[]> {
  const [expenses, ledger] = await Promise.all([
    fetchAllRows<{ source_transaction_id: string; accounting_date: string | null; amount_cents: number }>(() => {
      let q = supabase.from("expenses").select("source_transaction_id, accounting_date, amount_cents")
        .eq("source", "ramp").eq("ramp_object", "bank");
      if (from) q = q.gte("accounting_date", from);
      if (to)   q = q.lte("accounting_date", to);
      return q.order("id", { ascending: true });
    }),
    fetchAllRows<{ source_transaction_id: string; transaction_date: string | null; amount_cents: number }>(() => {
      let q = supabase.from("bank_ledger").select("source_transaction_id, transaction_date, amount_cents")
        .eq("source", "ramp");
      if (from) q = q.gte("transaction_date", from);
      if (to)   q = q.lte("transaction_date", to);
      return q.order("id", { ascending: true });
    }),
  ]);
  // Card-statement transfers share the ledger but come from another endpoint,
  // so they are never in this feed and their absence means nothing.
  const transfers = new Set(transferIds);
  return [
    ...expenses.map((r) => ({ id: r.source_transaction_id, date: r.accounting_date, amount_cents: r.amount_cents })),
    ...ledger.filter((r) => !transfers.has(r.source_transaction_id))
      .map((r) => ({ id: r.source_transaction_id, date: r.transaction_date, amount_cents: r.amount_cents })),
  ];
}

export type RampBankFeed =
  | { ok: true; accounts: RampBankAccount[]; lines: RampBankLine[]; held: RampBankLine[]; known: number }
  | { ok: false; error: string };

/**
 * Never throws. Accounts and lines succeed or fail together: without the list
 * of our own accounts a transfer between them would classify as an expense.
 */
export async function readRampBankFeed(supabase: AdminClient, transferIds: string[], from?: string, to?: string): Promise<RampBankFeed> {
  try {
    const [accounts, lines, stored] = await Promise.all([
      getRampBankAccounts(), getRampBankTransactions(from, to), loadStoredLines(supabase, transferIds, from, to),
    ]);
    return { ok: true, accounts, ...holdReissuedLines(lines, stored) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export interface RampConnectionStatus {
  /** `app`: this app. `other`: something else is, by name in `provider`. */
  connection: "app" | "other" | "none";
  provider:   string | null;
}

export async function getRampConnectionStatus(): Promise<RampConnectionStatus> {
  const active = (await getRampAccountingConnections()).find((c) => c.is_active);
  if (!active) return { connection: "none", provider: null };
  const mine = active.type === "API" && active.provider === RAMP_CONNECTION_NAME;
  return { connection: mine ? "app" : "other", provider: active.provider ?? active.type };
}

/** Raised when the connection in place is not one this app may replace or remove. */
export class RampConnectionConflict extends Error {}

/** Connect this app. Never replaces another system's connection. */
export async function connectRampBankFeed(): Promise<void> {
  const all = await getRampAccountingConnections();
  const mine = (c: { type: string; provider: string | null }) => c.type === "API" && c.provider === RAMP_CONNECTION_NAME;
  const active = all.find((c) => c.is_active);
  if (active && mine(active)) return;
  if (active) {
    throw new RampConnectionConflict(`Ramp is connected to ${active.provider ?? active.type}. Disconnect it in Ramp first; only one can be connected.`);
  }
  const previous = all.find(mine);
  if (previous) await reactivateRampAccountingConnection(previous.id);
  else await createRampAccountingConnection(RAMP_CONNECTION_NAME);
}

/** Disconnect this app, and only this app: Ramp's endpoint would drop whichever connection is active. */
export async function disconnectRampBankFeed(): Promise<void> {
  const status = await getRampConnectionStatus();
  if (status.connection === "none") return;
  if (status.connection === "other") throw new RampConnectionConflict(`Ramp is connected to ${status.provider}, not to this app.`);
  await disconnectRampAccountingConnection();
}
