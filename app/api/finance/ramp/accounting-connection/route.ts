/**
 * GET    /api/finance/ramp/accounting-connection  Who Ramp is connected to, and what the bank feed returns.
 * POST   same path                                Connect this app as Ramp's accounting system and send it
 *                                                 the category list. Repeating it only sends the list again.
 * DELETE same path                                Disconnect it.
 *
 * All three answer with the resulting state. Reading the feed here imports
 * nothing; it reports how many lines are already stored, new, or held back.
 * See lib/finance/rampBankFeed.ts for why the connection exists.
 */
import { NextResponse } from "next/server";
import { requirePermission, CAP } from "@/lib/auth";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { getRampTransfers } from "@/lib/ramp";
import {
  connectRampBankFeed, disconnectRampBankFeed, getRampConnectionStatus, readRampBankFeed, RampConnectionConflict,
} from "@/lib/finance/rampBankFeed";
import { sendAccountsToRamp } from "@/lib/finance/rampAccounts";
import { apiError } from "@/lib/utils/api";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** The nightly import's own window, so this describes what it would do. */
const LOOKBACK_DAYS = 45;

async function currentState() {
  const status = await getRampConnectionStatus();
  if (status.connection === "none") return { ...status, feed: null };
  const to = new Date();
  const from = new Date(to);
  from.setUTCDate(from.getUTCDate() - LOOKBACK_DAYS);
  const window = [from.toISOString().slice(0, 10), to.toISOString().slice(0, 10)] as const;
  const transfers = await getRampTransfers(...window);
  const feed = await readRampBankFeed(createSupabaseAdminClient(), transfers.map((t) => t.id), ...window);
  return {
    ...status,
    feed: feed.ok
      ? { ok: true, known: feed.known, fresh: feed.lines.length - feed.known, held: feed.held.length }
      : { ok: false, error: feed.error },
  };
}

async function connectAndSendAccounts() {
  await connectRampBankFeed();
  return { accountsSent: await sendAccountsToRamp(createSupabaseAdminClient()) };
}

async function respond(change?: () => Promise<{ accountsSent: number } | void>): Promise<Response> {
  try { await requirePermission(CAP.financeTransactionsManage); } catch (res) { return res as Response; }
  try {
    const done = await change?.();
    return NextResponse.json({ ...await currentState(), ...done });
  } catch (err) {
    return apiError(err, err instanceof RampConnectionConflict ? 409 : 500);
  }
}

export async function GET()    { return respond(); }
export async function POST()   { return respond(connectAndSendAccounts); }
export async function DELETE() { return respond(disconnectRampBankFeed); }
