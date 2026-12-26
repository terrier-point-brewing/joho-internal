import { env } from "./env";

const RAMP_TOKEN_URL = "https://api.ramp.com/developer/v1/token";
const RAMP_BASE      = "https://api.ramp.com/developer/v1";
const RAMP_SCOPES    =
  "transactions:read statements:read cards:read users:read business:read reimbursements:read bills:read banking:read transfers:read accounting:read treasury:read";

/**
 * The scopes that let this app CHANGE things in Ramp: set a category, edit a
 * bill, mark something ready for QuickBooks. Requested on their own token, by
 * the handful of functions that write, so that every read in this file keeps
 * running on a token that cannot change anything.
 *
 * Nothing here moves money or changes who can spend: payments, cards, funds,
 * limits and users are not granted to this app in Ramp at all, and must not be
 * added here.
 */
export const RAMP_WRITE_SCOPES = "accounting:write transactions:write bills:write reimbursements:write";

/** One cached token per scope set, so a write token is never handed to a read. */
const _tokenCache = new Map<string, { token: string; expiresAt: number }>();

export async function getRampToken(scopes: string = RAMP_SCOPES): Promise<string> {
  const now = Date.now();
  const cached = _tokenCache.get(scopes);
  if (cached && cached.expiresAt > now + 60_000) return cached.token;

  const clientId     = env.rampClientId();
  const clientSecret = env.rampClientSecret();
  const credentials  = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");

  const res  = await fetch(RAMP_TOKEN_URL, {
    method:  "POST",
    headers: { Authorization: `Basic ${credentials}`, "Content-Type": "application/x-www-form-urlencoded" },
    body:    new URLSearchParams({ grant_type: "client_credentials", scope: scopes }),
    cache:   "no-store",
  });
  const data = await res.json();
  if (!data.access_token) throw new Error(`Ramp auth failed: ${data.error_v2?.message ?? "unknown"}`);

  // Ramp does not refuse a scope the app has not been granted: it issues a
  // token without it, and the failure only shows up later as a 403 on whatever
  // was attempted. Checked here for anything beyond the default read set, so a
  // write fails saying which permission is missing rather than "forbidden".
  if (scopes !== RAMP_SCOPES) {
    const granted = new Set(String(data.scope ?? "").split(/\s+/).filter(Boolean));
    const missing = scopes.split(/\s+/).filter((s) => s && !granted.has(s));
    if (missing.length > 0) throw new Error(`Ramp auth failed: this app has not been granted ${missing.join(", ")}`);
  }

  _tokenCache.set(scopes, { token: data.access_token, expiresAt: now + data.expires_in * 1000 });
  return data.access_token;
}

/**
 * The GL account a transaction is coded against in Ramp. Ramp mirrors the same
 * chart of accounts as QuickBooks, so this is what lets an imported expense
 * resolve directly to a `chart_of_accounts` row without manual mapping.
 *
 * Sourced from the selected value of the transaction's (or a line item's)
 * `accounting_field_selections` entry whose dimension `type === "GL_ACCOUNT"`.
 */
export interface RampGlAccount {
  id:          string;         // Ramp's stable option id for the GL account
  external_id: string | null;  // ERP/QuickBooks account id or number, when present
  name:        string;         // account name as it appears in Ramp
}

export interface RampTransaction {
  id:                               string;
  amount:                           number;   // USD dollars (positive = spend, negative = refund/credit)
  currency_code:                    string;
  memo:                             string;
  merchant_name:                    string;
  merchant_category_code_description: string;
  sk_category_name:                 string | null;
  state:                            string;
  user_transaction_time:            string;   // ISO
  accounting_date:                  string;   // ISO
  sync_status:                      string | null;  // raw Ramp QB sync_status: NOT_SYNC_READY | SYNC_READY | SYNCED
  qb_synced_at:                     string | null;  // ISO; when Ramp pushed it to QuickBooks (from the API's synced_at)
  gl_account:                       RampGlAccount | null;
  /** Who chose that account in Ramp (MANUAL, WORKFLOW, …); null when uncoded. See extractGlCodingSource. */
  gl_coding_source:                 string | null;
  /**
   * On a refund, the id of the card transaction it reverses; null on an
   * ordinary charge. Ramp's own statement of "this credit undoes that charge",
   * which the duplicate matcher prefers to guessing from merchant and amount.
   */
  original_transaction_id:          string | null;
  card_holder: {
    first_name:      string;
    last_name:       string;
    department_name: string;
    user_id:         string;
  };
}

export interface RampStatement {
  id:              string;
  end_date:        string;
  charges:         number;
  credits:         number;
  payments:        number;
  ending_balance:  number;
  statement_url:   string | null;
}

export interface RampBillLineItem {
  /**
   * Ramp's id for the line. A bill update replaces every line and only keeps a
   * line's identity when this is sent back, so it has to be remembered.
   */
  id:                          string | null;
  amount:                      number;        // USD dollars for this line
  memo:                        string | null;
  accounting_field_selections: unknown[];     // GL coding lives here (per line)
}

/**
 * An out-of-pocket claim: an employee spent their own money and Ramp paid them
 * back.
 *
 * Ramp has always exposed these -- the OAuth scope at the top of this file has
 * requested `reimbursements:read` since the integration was written -- but
 * nothing read them until the Chase feed made their absence visible. Without the
 * claim, the payout debit is the only trace of the spend anywhere in the books,
 * so it has to be coded as the expense itself rather than as the settlement it
 * actually is.
 */
export interface RampReimbursement {
  id:              string;
  /** USD dollars, positive. The adapter negates it — money leaving is an outflow. */
  amount:          number;
  currency_code:   string;
  /** What the employee bought from ("Wake ABC"), not the employee. */
  merchant:        string | null;
  user_full_name:  string | null;
  memo:            string | null;
  /** AWAITING_PAYMENT | REIMBURSED | … */
  state:           string;
  /** BUSINESS_TO_USER for an ordinary claim; USER_TO_BUSINESS is a repayment. */
  direction:       string;
  transaction_date: string | null;
  accounting_date:  string | null;
  /**
   * When Ramp actually paid it, or null while the claim is still owed — the same
   * open/settled distinction a bill carries, and read the same way.
   */
  payment_processed_at: string | null;
  /**
   * Ramp's id for the PAYOUT, not for the claim, and the link to the bank: Chase
   * prints it verbatim in the ACH descriptor's `CO ENTRY DESCR` field. Several
   * claims share one payment_id when Ramp batches them into a single transfer —
   * the $704.85 Chase debit of 2026-06-23 settles a $540 claim and a $164.85 one.
   */
  payment_id:      string | null;
  sync_status:     string | null;
  /** GL coding, at the claim level and per line. Read by extractGlAccount. */
  accounting_field_selections: unknown[];
  line_items:      { accounting_field_selections: unknown[] }[];
}

export interface RampBill {
  id:              string;
  amount:          number;   // USD dollars, bill total
  currency_code:   string;
  vendor_name:     string;
  status:          string;   // OPEN | PAID
  issued_at:       string;   // ISO
  accounting_date: string;   // ISO
  due_at:          string | null;
  /**
   * When Ramp settled this bill, or null while it is still owed.
   *
   * The one field on this object that is HISTORY rather than current state, and
   * the reason accounts payable is computable at all. `status` alone answers
   * "is this owed today"; paired with `issued_at`, `paid_at` answers "was this
   * owed on the 30th of June" -- see providers/openBillAp.ts.
   */
  paid_at:         string | null;
  memo:            string | null;
  invoice_number:  string | null;
  sync_status:     string | null;  // raw Ramp QB sync_status: NOT_SYNCED | BILL_SYNCED | BILL_AND_PAYMENT_SYNCED
  /**
   * Where the bill stands in Ramp's approval chain, passed through as sent:
   * PENDING and APPROVED have been seen. Separate from `status`, which only
   * says paid or not — an OPEN bill is either waiting on an approver or
   * approved and waiting on its payment date, and those need different people.
   */
  approval_status: string | null;
  remote_id:       string | null;  // the QuickBooks object id Ramp created for this bill
  line_items:      RampBillLineItem[];
  /**
   * How Ramp paid the bill, passed through as sent: CARD, RTP, CHECK, ACH and
   * PAID_MANUALLY have been seen. Null while the bill is unpaid. Not an enum on
   * purpose -- it is Ramp's vocabulary and Ramp may add to it.
   */
  payment_method:  string | null;
  /**
   * For a bill paid by CARD, the Ramp card transaction ids that paid it
   * (`payment.details.transaction_ids`). Each is the `id` of a card
   * transaction, so it equals `expenses.source_transaction_id` on the card row.
   * Empty for every other payment method: a bank-paid bill carries no id that
   * ties it to a bank line.
   */
  payment_transaction_ids: string[];
  /**
   * The calendar day Ramp released the payment and took the money out of the
   * wallet (`payment.effective_date`), or null when it has not gone yet.
   *
   * NOT `paid_at`, and for a mailed check the two are weeks apart: Ramp debits
   * the wallet the day it sends the check and only marks the bill PAID the day
   * the vendor cashes it (CDP rent: sent 18 September, cashed 6 October). Ramp
   * leaves it null for a payment that is merely scheduled, and for card and
   * manually-recorded payments, which have no transfer to release -- those are
   * dated from `paid_at` as before.
   *
   * `payment.payment_date` is deliberately not used: it is the SCHEDULED day,
   * and is filled in for a payment that is still weeks in the future.
   */
  payment_sent_on: string | null;
}

function parseAmount(raw: unknown): number {
  if (!raw || typeof raw !== "object") return 0;
  const r = raw as Record<string, number>;
  return (r.amount ?? 0) / (r.minor_unit_conversion_rate ?? 100);
}

/**
 * Pull the GL account a transaction is coded against out of Ramp's
 * `accounting_field_selections`. The field lives at the transaction level and,
 * on split transactions, on each line item — we check both and take the first
 * GL_ACCOUNT selection found. Returns null when the transaction is uncoded.
 *
 * Shape note: each selection has two parts. `category_info` describes the
 * accounting FIELD/dimension itself (e.g. the "Category" GL dimension, with a
 * stable field id and `type: "GL_ACCOUNT"`) — it is NOT the chosen account. The
 * SELECTED account lives on the selection element's own top-level fields:
 * `name` (account name), `external_id` (its ERP/QuickBooks account number) and
 * `id` (Ramp's option id). Reading the account out of `category_info` is what
 * previously collapsed every expense into a single "Category" group.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function extractGlAccount(txn: any): RampGlAccount | null {
  const pools: unknown[] = [];
  if (Array.isArray(txn?.accounting_field_selections)) pools.push(...txn.accounting_field_selections);
  for (const li of txn?.line_items ?? []) {
    if (Array.isArray(li?.accounting_field_selections)) pools.push(...li.accounting_field_selections);
  }

  for (const raw of pools) {
    const sel  = raw as Record<string, unknown>;
    const info = (sel.category_info ?? null) as Record<string, unknown> | null;
    // The dimension's type gates whether this selection maps to the chart of
    // accounts. It lives on `category_info` (nested shape) or on the selection
    // itself (flat/legacy shape).
    const type = (info?.type ?? sel.type) as string | undefined;
    if (type !== "GL_ACCOUNT") continue;

    // Always read the selected account from the selection element itself — never
    // from `category_info`, which only ever holds the dimension label. The
    // QuickBooks account NUMBER lives in `external_code`; `external_id` is a Ramp
    // internal id, so prefer `external_code` for the code we match on.
    const id   = sel.id as string | undefined;
    const name = sel.name as string | undefined;
    const code = (sel.external_code as string | undefined) ?? (sel.external_id as string | undefined);
    if (!id && !name && !code) continue;

    return {
      id:          id ?? (code ?? name)!,
      external_id: code ?? null,
      name:        name ?? "",
    };
  }
  return null;
}

/**
 * Who chose the GL account extractGlAccount returns, as Ramp reports it on the
 * same selection: `source.type` is MANUAL when a person picked it and WORKFLOW
 * when a rule or the API did. Upper-cased and otherwise passed through, since it
 * is Ramp's vocabulary and Ramp may add to it.
 *
 * Null when the object is uncoded and when Ramp gives no source — which is
 * every bill line and most reimbursements, so null means "Ramp did not say",
 * never "nobody coded it".
 *
 * Walks the selections in the same order as extractGlAccount so the two always
 * describe the same selection. Kept separate rather than added to RampGlAccount
 * because that describes the ACCOUNT, and this describes one act of coding.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function extractGlCodingSource(txn: any): string | null {
  const pools: unknown[] = [];
  if (Array.isArray(txn?.accounting_field_selections)) pools.push(...txn.accounting_field_selections);
  for (const li of txn?.line_items ?? []) {
    if (Array.isArray(li?.accounting_field_selections)) pools.push(...li.accounting_field_selections);
  }

  for (const raw of pools) {
    const sel  = raw as Record<string, unknown>;
    const info = (sel.category_info ?? null) as Record<string, unknown> | null;
    if (((info?.type ?? sel.type) as string | undefined) !== "GL_ACCOUNT") continue;
    if (!sel.id && !sel.name && !sel.external_code && !sel.external_id) continue;

    const type = (sel.source as Record<string, unknown> | null | undefined)?.type;
    return typeof type === "string" && type !== "" ? type.toUpperCase() : null;
  }
  return null;
}

/**
 * Ramp's from_date/to_date want an RFC 3339 datetime, not a bare date — a plain
 * "2026-01-01" is rejected with "Not a valid datetime". Coerce date-only inputs
 * (start → midnight, end → end-of-day) and pass through anything already timed.
 */
export function toRampDatetime(value: string, endOfDay = false): string {
  if (value.includes("T")) return value;
  return `${value}T${endOfDay ? "23:59:59" : "00:00:00"}Z`;
}

export async function getRampTransactions(from?: string, to?: string): Promise<RampTransaction[]> {
  const token   = await getRampToken();
  const results: RampTransaction[] = [];

  const params = new URLSearchParams({ page_size: "100" });
  if (from) params.set("from_date", toRampDatetime(from));
  if (to)   params.set("to_date",   toRampDatetime(to, true));

  let url: string | null = `${RAMP_BASE}/transactions?${params}`;

  while (url) {
    const fetchRes = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const data: any = await fetchRes.json();
    if (data.error_v2) throw new Error(`Ramp transactions: ${data.error_v2.message}`);

    for (const t of data.data ?? []) {
      results.push({
        id:                               t.id,
        amount:                           parseAmount(t.original_transaction_amount),
        currency_code:                    t.currency_code ?? "USD",
        memo:                             t.memo ?? "",
        merchant_name:                    t.merchant_name ?? "",
        merchant_category_code_description: t.merchant_category_code_description ?? "Other",
        sk_category_name:                 t.sk_category_name ?? null,
        state:                            t.state ?? "",
        user_transaction_time:            t.user_transaction_time ?? "",
        accounting_date:                  t.accounting_date ?? "",
        sync_status:                      t.sync_status ?? null,
        qb_synced_at:                     t.synced_at ?? null,
        gl_account:                       extractGlAccount(t),
        gl_coding_source:                 extractGlCodingSource(t),
        original_transaction_id:         t.original_transaction_id ?? null,
        card_holder: {
          first_name:      t.card_holder?.first_name      ?? "",
          last_name:       t.card_holder?.last_name       ?? "",
          department_name: t.card_holder?.department_name ?? "",
          user_id:         t.card_holder?.user_id         ?? "",
        },
      });
    }

    url = data.page?.next ?? null;
  }

  return results;
}

/**
 * Whether a bill falls inside a from/to window, by its accounting date.
 *
 * Exported because the window is applied in two places now. getRampBills pages
 * every bill regardless (the list endpoint doesn't reliably honor a date filter)
 * and filters here; rampSync.ts asks for the UNFILTERED list so it can refresh
 * every bill's settlement state, and then applies this same predicate to decide
 * which bills are in scope for the caller's window. One copy of the rule, so the
 * two cannot come to different views of what "in this window" means.
 *
 * A bill with no accounting date passes: it is a real bill and dropping it
 * silently would lose a payable outright.
 */
export function billInWindow(bill: RampBill, from?: string, to?: string): boolean {
  const day = bill.accounting_date.slice(0, 10);
  if (!day) return true;
  if (from && day < from) return false;
  if (to && day > to) return false;
  return true;
}

/**
 * Pull Ramp bill-pay records. The list endpoint doesn't reliably honor a date
 * filter, so we page through all and filter client-side by accounting_date when
 * a window is given (bill volume is low — monthly, not per-swipe). Line-item
 * amounts are pre-divided to dollars; `accounting_field_selections` are passed
 * through raw so `extractGlAccount` can read each line's GL account.
 */
export async function getRampBills(from?: string, to?: string): Promise<RampBill[]> {
  const token = await getRampToken();
  const results: RampBill[] = [];

  let url: string | null = `${RAMP_BASE}/bills?page_size=100`;
  while (url) {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const data: any = await res.json();
    if (data.error_v2) throw new Error(`Ramp bills: ${data.error_v2.message}`);

    for (const b of data.data ?? []) {
      const bill: RampBill = {
        id:              b.id,
        amount:          parseAmount(b.amount),
        currency_code:   b.amount?.currency_code ?? "USD",
        vendor_name:     b.vendor?.name ?? "",
        status:          b.status ?? "",
        issued_at:       b.issued_at ?? "",
        accounting_date: b.accounting_date ?? b.issued_at ?? "",
        due_at:          b.due_at ?? null,
        paid_at:         b.paid_at ?? null,
        memo:            b.memo ?? b.vendor_memo ?? null,
        invoice_number:  b.invoice_number ?? null,
        sync_status:     b.sync_status ?? null,
        approval_status: typeof b.approval_status === "string" && b.approval_status ? b.approval_status : null,
        remote_id:       b.remote_id ?? null,
        line_items: (b.line_items ?? []).map((li: Record<string, unknown>) => ({
          id:                          typeof li.id === "string" && li.id !== "" ? li.id : null,
          amount:                   parseAmount(li.amount),
          memo:                        (li.memo as string | null) ?? null,
          accounting_field_selections: (li.accounting_field_selections as unknown[]) ?? [],
        })),
        payment_method:          b.payment?.payment_method ?? null,
        payment_transaction_ids: Array.isArray(b.payment?.details?.transaction_ids)
          ? b.payment.details.transaction_ids.filter((id: unknown): id is string => typeof id === "string" && id !== "")
          : [],
        payment_sent_on: typeof b.payment?.effective_date === "string" && b.payment.effective_date.length >= 10
          ? b.payment.effective_date.slice(0, 10)
          : null,
      };
      if (billInWindow(bill, from, to)) results.push(bill);
    }
    url = data.page?.next ?? null;
  }
  return results;
}

/**
 * Pull out-of-pocket reimbursement claims.
 *
 * Windowed client-side on `accounting_date` for the same reason getRampBills is:
 * the volume is a handful of records, and the list endpoint's own date filtering
 * is not worth trusting for something this small.
 *
 * USER_TO_BUSINESS records are dropped. Those are an employee paying the
 * business back — a refund of a claim rather than a claim — and booking one as
 * an expense would post a negative spend against whatever the original was coded
 * to. Rare enough, and different enough, to be its own feature rather than a
 * sign flip smuggled in here.
 */
export async function getRampReimbursements(from?: string, to?: string): Promise<RampReimbursement[]> {
  const token = await getRampToken();
  const results: RampReimbursement[] = [];

  let url: string | null = `${RAMP_BASE}/reimbursements?page_size=100`;
  while (url) {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const data: any = await res.json();
    if (data.error_v2) throw new Error(`Ramp reimbursements: ${data.error_v2.message}`);

    for (const r of data.data ?? []) {
      if (r.direction && r.direction !== "BUSINESS_TO_USER") continue;
      const day = typeof r.accounting_date === "string" ? r.accounting_date.slice(0, 10)
                : typeof r.transaction_date === "string" ? r.transaction_date.slice(0, 10)
                : null;
      if (from && day && day < from) continue;
      if (to   && day && day > to)   continue;
      results.push({
        id:                   r.id,
        // `amount` is already dollars on this endpoint, unlike the minor-unit
        // objects elsewhere in this file. payee_amount carries the familiar
        // minor-unit shape and is the fallback, so a missing `amount` cannot
        // quietly become a zero-dollar expense.
        amount:               typeof r.amount === "number" ? r.amount : parseAmount(r.payee_amount),
        currency_code:        r.currency ?? r.payee_amount?.currency_code ?? "USD",
        merchant:             r.merchant ?? null,
        user_full_name:       r.user_full_name ?? null,
        memo:                 r.memo ?? null,
        state:                r.state ?? "",
        direction:            r.direction ?? "BUSINESS_TO_USER",
        transaction_date:     r.transaction_date ?? null,
        accounting_date:      day,
        payment_processed_at: r.payment_processed_at ?? null,
        payment_id:           r.payment_id ?? null,
        sync_status:          r.sync_status ?? null,
        accounting_field_selections: r.accounting_field_selections ?? [],
        line_items: (r.line_items ?? []).map((li: Record<string, unknown>) => ({
          accounting_field_selections: (li.accounting_field_selections as unknown[]) ?? [],
        })),
      });
    }
    url = data.page?.next ?? null;
  }
  return results;
}

/**
 * One of the QuickBooks categories Ramp offers when coding spend.
 *
 * The same category has TWO ids and Ramp's write endpoints disagree about which
 * one they want, so both are carried:
 *   ramp_id     — Ramp's own id. What a card transaction is coded with, and the
 *                 `id` extractGlAccount reads off a coded transaction.
 *   external_id — QuickBooks' id. What a bill line is coded with.
 * `code` is the account number a person recognises (and what matches
 * chart_of_accounts.account_number). The `field_*` pair identifies the Category
 * FIELD the account is an option of, which the same endpoints also require.
 */
export interface RampGlAccountOption {
  ramp_id:           string;
  external_id:       string;
  code:              string | null;
  name:              string;
  classification:    string | null;
  is_active:         boolean;
  field_ramp_id:     string | null;
  field_external_id: string | null;
}

/** Every GL account Ramp knows from QuickBooks, active or not. Needs `accounting:read`. */
export async function getRampGlAccounts(): Promise<RampGlAccountOption[]> {
  const token = await getRampToken();
  const results: RampGlAccountOption[] = [];

  let url: string | null = `${RAMP_BASE}/accounting/accounts?page_size=100`;
  while (url) {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const data: any = await res.json();
    if (data?.error_v2) throw new Error(`Ramp GL accounts: ${data.error_v2.message}`);
    if (!res.ok) throw new Error(`Ramp GL accounts: HTTP ${res.status}`);

    for (const a of data.data ?? []) {
      // An account with neither id cannot be coded to by any endpoint.
      if (typeof a.ramp_id !== "string" || !a.ramp_id || typeof a.id !== "string" || !a.id) continue;
      results.push({
        ramp_id:           a.ramp_id,
        external_id:       a.id,
        code:              typeof a.code === "string" && a.code !== "" ? a.code : null,
        name:              a.name ?? "",
        classification:    a.classification ?? null,
        // Absent is not inactive: only an explicit false retires an account.
        is_active:         a.is_active !== false,
        field_ramp_id:     a.gl_account_category_info?.ramp_id ?? null,
        field_external_id: a.gl_account_category_info?.id ?? null,
      });
    }
    url = data.page?.next ?? null;
  }
  return results;
}

export async function getRampStatements(): Promise<RampStatement[]> {
  const token = await getRampToken();
  const res   = await fetch(`${RAMP_BASE}/statements?page_size=24`, {
    headers: { Authorization: `Bearer ${token}` },
    cache:   "no-store",
  });
  const data  = await res.json();
  if (data.error_v2) throw new Error(`Ramp statements: ${data.error_v2.message}`);

  return (data.data ?? []).map((s: Record<string, unknown>) => {
    const sec = ((s.balance_sections as Record<string, unknown>[])?.[0] ?? {}) as Record<string, unknown>;
    return {
      id:             s.id as string,
      end_date:       s.end_date as string,
      charges:        parseAmount(sec.charges),
      credits:        parseAmount(sec.credits),
      payments:       parseAmount(sec.payments),
      ending_balance: parseAmount(sec.ending_balance),
      statement_url:  (s.statement_url as string | null) ?? null,
    };
  });
}

/**
 * A transfer out of the Ramp Business Account. In practice these are the ACH
 * pulls that settle the monthly card statement — the endpoint is sparse (no
 * description/counterparty/type), so the card-statement link is recovered by
 * reconciling the amount against statement charges (see classifyTransfers).
 */
export interface RampTransfer {
  id:         string;
  amount:     number;   // USD dollars
  status:     string;
  created_at: string;   // ISO
}

/** Pull Ramp Business Account transfers, bounded client-side to the window (created_at). */
export async function getRampTransfers(from?: string, to?: string): Promise<RampTransfer[]> {
  const token = await getRampToken();
  const results: RampTransfer[] = [];

  let url: string | null = `${RAMP_BASE}/transfers?page_size=100`;
  while (url) {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const data: any = await res.json();
    if (data.error_v2) throw new Error(`Ramp transfers: ${data.error_v2.message}`);

    for (const t of data.data ?? []) {
      const day = (t.created_at ?? "").slice(0, 10);
      if (from && day && day < from) continue;
      if (to && day && day > to) continue;
      results.push({
        id:         t.id,
        amount:     parseAmount(t.amount),
        status:     t.status ?? "",
        created_at: t.created_at ?? "",
      });
    }
    url = data.page?.next ?? null;
  }
  return results;
}

export interface RampBankAccount {
  id:           string;
  name:         string;
  account_type: string;
}

export interface RampBankLine {
  id:                       string;
  amount:                   number;  // USD dollars, unsigned magnitude
  currency_code:            string;
  date:                     string;  // ISO
  description:              string;  // Withdrawal | Deposit | Interest | Vendor Payment | …
  source_account_name:      string | null;
  destination_account_name: string | null;
  sync_status:              string | null;  // raw Ramp QB sync_status for the bank line
}

/** Normalize a counterparty/account name into a stable key (lowercase, single-spaced). */
export function normalizeCounterparty(name: string | null | undefined): string {
  return (name ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

/** One day's closing balance on a Ramp treasury (banking) account. */
export interface RampDailyBalance {
  date:          string;  // "YYYY-MM-DD", the day the balance is for
  balance_cents: number;  // signed minor units, normalized to hundredths
  currency_code: string;
}

/**
 * One of Ramp's money objects, in cents.
 *
 * Ramp reports money as an integer in minor units plus the rate that converts
 * it to major units, so for USD `amount` already IS cents. It is still divided
 * through `minor_unit_conversion_rate` and re-scaled rather than passed
 * straight through, so a currency with different precision could not silently
 * arrive off by a factor of ten. `parseAmount` above is not reused because it
 * returns dollars and balances are stored in cents.
 */
function amountToCents(raw: unknown): { cents: number; currency_code: string } {
  const amount = (raw ?? {}) as Record<string, unknown>;
  const rate   = (amount.minor_unit_conversion_rate as number | undefined) ?? 100;
  const minor  = (amount.amount as number | undefined) ?? 0;
  return {
    cents:         Math.round((minor / rate) * 100),
    currency_code: (amount.currency_code as string | undefined) ?? "USD",
  };
}

/**
 * Daily balance history for a Ramp treasury account, used by the GL 1030
 * balance method. Needs `treasury:read`, already in RAMP_SCOPES above.
 *
 * Unlike Plaid's balance endpoint, this answers about the PAST, which is why
 * the Ramp balance method needs no daily capture cron -- a month end can always
 * be re-asked for. The CARD balance below is the opposite case, and the two are
 * worth reading together.
 *
 * This is the AVAILABLE balance. It can differ from a posted statement balance
 * when something is still pending on the last day of the month -- the balance
 * method's explainer copy says so to the operator.
 */
export async function getRampAccountBalanceHistory(
  accountId: string,
  startDate: string,  // "YYYY-MM-DD", inclusive
  endDate:   string,  // "YYYY-MM-DD", inclusive
): Promise<RampDailyBalance[]> {
  const token  = await getRampToken();
  const params = new URLSearchParams({ start_date: startDate, end_date: endDate });
  const res    = await fetch(
    `${RAMP_BASE}/banking/accounts/${encodeURIComponent(accountId)}/balance-history?${params}`,
    { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" },
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data: any = await res.json();
  if (data?.error_v2) throw new Error(`Ramp balance history: ${data.error_v2.message}`);
  if (!res.ok) throw new Error(`Ramp balance history: HTTP ${res.status}`);

  const rows: Record<string, unknown>[] = Array.isArray(data) ? data : (data?.data ?? []);
  return rows.map((r) => {
    const { cents, currency_code } = amountToCents(r.amount);
    return { date: String(r.date ?? "").slice(0, 10), balance_cents: cents, currency_code };
  });
}

/**
 * What is currently owed on the Ramp CARD program — the credit-card liability
 * behind GL 2110, not the treasury cash above.
 *
 * ── Why this endpoint and not the obvious ones ───────────────────────────────
 * Three candidates were checked against the live account before settling here.
 * `/limits` reports per-card spend within the current interval, which resets
 * monthly and is a budget rather than a debt (it also needs a scope this app is
 * not granted). `/statements` reports a real ending balance, but on Ramp's
 * BILLING cycle -- this business closes on the 26th -- so its figures answer
 * about a period no balance sheet ever asks for. Only this endpoint reports the
 * outstanding card balance itself.
 *
 * ── It answers only about NOW ────────────────────────────────────────────────
 * There is no as-of date and no history, which puts this on the Plaid side of
 * the line rather than the treasury side: a month-end card balance exists only
 * if something wrote it down that day. That is why this feeds the daily capture
 * -- see lib/finance/balances/rampCardCapture.ts.
 *
 * ── Settled vs pending ───────────────────────────────────────────────────────
 * Both are returned because they are genuinely different facts and the caller,
 * not this function, should decide which one its books mean. The balance method
 * uses the SETTLED figure; see the provider for why.
 */
export interface RampCardBalance {
  /** Charges that have actually posted, in cents. Positive means money owed. */
  settled_cents:           number;
  /** The same, plus card authorizations that have not settled yet. */
  including_pending_cents: number;
  currency_code:           string;
}

export async function getRampCardBalance(): Promise<RampCardBalance> {
  const token = await getRampToken();
  const res   = await fetch(`${RAMP_BASE}/business/balance`, {
    headers: { Authorization: `Bearer ${token}` }, cache: "no-store",
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data: any = await res.json();
  if (data?.error_v2) throw new Error(`Ramp card balance: ${data.error_v2.message}`);
  if (!res.ok) throw new Error(`Ramp card balance: HTTP ${res.status}`);

  // Absent rather than zero. amountToCents would read a missing field as $0
  // owed, which is a plausible balance and an undetectable lie; a liability
  // that quietly reads as settled is exactly the failure worth refusing.
  const settled = data.card_balance_excluding_pending_amount;
  if (!settled || typeof settled !== "object") {
    throw new Error("Ramp card balance: the response carried no card balance");
  }

  const cleared = amountToCents(settled);
  return {
    settled_cents:           cleared.cents,
    including_pending_cents: amountToCents(data.card_balance_including_pending_amount).cents,
    currency_code:           cleared.currency_code,
  };
}

/** The Ramp business these credentials belong to. */
export interface RampBusiness {
  id:          string;
  legal_name:  string;
  /** The name printed on the cards, which is what an operator recognises. */
  card_name:   string;
}

export async function getRampBusiness(): Promise<RampBusiness> {
  const token = await getRampToken();
  const res   = await fetch(`${RAMP_BASE}/business`, {
    headers: { Authorization: `Bearer ${token}` }, cache: "no-store",
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data: any = await res.json();
  if (data?.error_v2) throw new Error(`Ramp business: ${data.error_v2.message}`);
  if (!res.ok) throw new Error(`Ramp business: HTTP ${res.status}`);

  return {
    id:         data.id as string,
    legal_name: (data.business_name_legal as string | undefined) ?? "",
    card_name:  (data.business_name_on_card as string | undefined) ?? (data.business_name_legal as string | undefined) ?? "",
  };
}

export async function getRampBankAccounts(): Promise<RampBankAccount[]> {
  const token = await getRampToken();
  const res   = await fetch(`${RAMP_BASE}/banking/accounts`, {
    headers: { Authorization: `Bearer ${token}` }, cache: "no-store",
  });
  const data  = await res.json();
  if (data.error_v2) throw new Error(`Ramp banking accounts: ${data.error_v2.message}`);
  return (data.data ?? []).map((a: Record<string, unknown>) => ({
    id: a.id as string, name: (a.name as string) ?? "", account_type: (a.account_type as string) ?? "",
  }));
}

/**
 * Pull bank-account (Ramp Business Account) money movement. The
 * syncable-transactions endpoint has no reliable server-side date filter, so we
 * bound the result client-side by each line's `date` when a window is given —
 * mirroring getRampBills — so callers only process (classify + upsert) the
 * window they asked for instead of the whole history on every sync.
 */
export async function getRampBankTransactions(from?: string, to?: string): Promise<RampBankLine[]> {
  const token = await getRampToken();
  const results: RampBankLine[] = [];

  let url: string | null = `${RAMP_BASE}/banking/syncable-transactions?page_size=100`;
  while (url) {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const data: any = await res.json();
    if (data.error_v2) throw new Error(`Ramp banking transactions: ${data.error_v2.message}`);

    for (const t of data.data ?? []) {
      const day = (t.date ?? "").slice(0, 10);
      if (from && day && day < from) continue;
      if (to && day && day > to) continue;
      results.push({
        id:                       t.id,
        amount:                   parseAmount(t.amount),
        currency_code:            t.amount?.currency_code ?? "USD",
        date:                     t.date ?? "",
        description:              t.description ?? "",
        source_account_name:      t.source_account_name ?? null,
        destination_account_name: t.destination_account_name ?? null,
        sync_status:              t.sync_status ?? null,
      });
    }
    url = data.page?.next ?? null;
  }
  return results;
}

// ── Writes ───────────────────────────────────────────────────────────────────
// Everything above only reads. The functions below change things in Ramp, and
// each was exercised against the live account (direct QuickBooks connection)
// before being relied on. They run on their own token — see RAMP_WRITE_SCOPES.

/** The accounting system Ramp is connected to, or was. Ramp allows one active connection at a time. */
export interface RampAccountingConnection {
  id:        string;
  type:      string;         // API | CSV | DIRECT
  provider:  string | null;  // the name shown in Ramp, e.g. "QuickBooks"
  is_active: boolean;
}

/** Every accounting connection this business has had, active or not. Needs `accounting:read`. */
export async function getRampAccountingConnections(): Promise<RampAccountingConnection[]> {
  const token = await getRampToken();
  const res = await fetch(`${RAMP_BASE}/accounting/all-connections`, {
    headers: { Authorization: `Bearer ${token}` }, cache: "no-store",
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data: any = await res.json();
  if (data?.error_v2) throw new Error(`Ramp accounting connections: ${data.error_v2.message}`);
  if (!res.ok) throw new Error(`Ramp accounting connections: HTTP ${res.status}`);
  return (data?.connections ?? []).map((c: Record<string, unknown>) => ({
    id:        c.id as string,
    type:      (c.connection_type as string | undefined) ?? "",
    provider:  (c.remote_provider_name as string | null | undefined) ?? null,
    is_active: c.is_active === true,
  }));
}

// The three calls below follow Ramp's published reference and, unlike the
// other writes here, have NOT yet been run against the live account.

/** Make this app Ramp's accounting connection. It asks for no sync buttons: nothing is pushed anywhere. */
export async function createRampAccountingConnection(providerName: string): Promise<void> {
  await rampWrite("POST", "/accounting/connection", { remote_provider_name: providerName }, "Ramp accounting connection");
}

/** Relink a connection that was disconnected. Ramp refuses while another one is active. */
export async function reactivateRampAccountingConnection(id: string): Promise<void> {
  await rampWrite("POST", `/accounting/connection/${encodeURIComponent(id)}/reactivate`, undefined, "Ramp accounting connection");
}

/** Unlink the ACTIVE API connection; the endpoint takes no id, so callers check whose it is first. */
export async function disconnectRampAccountingConnection(): Promise<void> {
  await rampWrite("DELETE", "/accounting/connection", undefined, "Ramp accounting disconnect");
}

/** POST/PATCH/DELETE to Ramp on the write token. Resolves to the parsed body, or null when Ramp sends none. */
async function rampWrite(method: "POST" | "PATCH" | "DELETE", path: string, body: unknown, what: string): Promise<unknown> {
  const token = await getRampToken(RAMP_WRITE_SCOPES);
  const res = await fetch(`${RAMP_BASE}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body:    body === undefined ? undefined : JSON.stringify(body),
    cache:   "no-store",
  });
  const text = await res.text();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* a non-JSON error page; the status says enough */ }
  if (data?.error_v2) throw new Error(`${what}: ${data.error_v2.message}`);
  if (!res.ok) throw new Error(`${what}: HTTP ${res.status}`);
  return data;
}

/**
 * Set the QuickBooks category on a card transaction.
 *
 * Takes Ramp's OWN ids for the Category field and the chosen account
 * (`field_ramp_id` / `ramp_id` on RampGlAccountOption), not QuickBooks' — the
 * opposite of a bill line. Card transactions are the only thing this endpoint
 * accepts. A category set this way shows in Ramp as rule-coded (WORKFLOW), not
 * hand-coded, and re-coding a transaction that is already marked ready for
 * QuickBooks leaves it ready.
 */
export async function codeRampTransaction(transactionId: string, fieldRampId: string, optionRampId: string): Promise<void> {
  await rampWrite("POST", "/accounting/codings", {
    object_type: "TRANSACTION",
    object_id:   transactionId,
    accounting_coding_selections: [{ accounting_field_id: fieldRampId, accounting_field_option_id: optionRampId }],
  }, "Ramp coding");
}

/**
 * Flag card transactions or reimbursements as reviewed, so Ramp includes them
 * in its next push to QuickBooks. It does not push by itself: an item marked
 * here was seen to sit at SYNC_READY afterwards. Bills are not accepted.
 *
 * All-or-nothing on Ramp's side: one id it cannot find fails the whole call.
 */
export async function markRampReadyToSync(objectType: "TRANSACTION" | "REIMBURSEMENT", ids: string[]): Promise<void> {
  for (let i = 0; i < ids.length; i += 500) {
    await rampWrite("POST", "/accounting/ready-to-sync", { object_type: objectType, object_ids: ids.slice(i, i + 500) }, "Ramp ready-to-sync");
  }
}

/** One accounting selection in the shape a bill update takes: QuickBooks' ids, not Ramp's. */
export interface RampBillSelectionInput {
  field_external_id:        string;
  field_option_external_id: string;
}

/** A bill line as it has to be sent back. Amount is DOLLARS, as a decimal string. */
export interface RampBillLineInput {
  id:                           string;
  amount:                       string;
  memo:                         string | null;
  purchase_order_line_item_id?: string;
  accounting_field_selections:  RampBillSelectionInput[];
}

/** What is needed to edit a bill's lines safely, read fresh from Ramp. */
export interface RampBillForEdit {
  id:              string;
  status:          string;          // OPEN | PAID
  approval_status: string | null;   // APPROVED | PENDING | …
  sync_status:     string | null;
  /** Null when a line carries something this app cannot send back unchanged. */
  lines:           RampBillLineInput[] | null;
  /** Why `lines` is null, in words an operator can act on. */
  unsendable:      string | null;
}

/**
 * Turn a bill's lines, as Ramp returns them, into the shape its update takes.
 *
 * A bill update REPLACES every line, so anything not sent back is lost. This is
 * therefore strict: a line with no id, or a selection without both of
 * QuickBooks' ids (a free-text field, say), makes the whole bill unsendable
 * rather than being quietly dropped. Exported for tests.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function billLinesForUpdate(rawLines: any[]): { lines: RampBillLineInput[] } | { unsendable: string } {
  const lines: RampBillLineInput[] = [];
  for (const [i, li] of rawLines.entries()) {
    if (typeof li?.id !== "string" || !li.id) return { unsendable: `line ${i + 1} has no id` };
    const minor = li.amount?.amount;
    const rate  = li.amount?.minor_unit_conversion_rate ?? 100;
    if (typeof minor !== "number" || !Number.isFinite(minor) || !rate) return { unsendable: `line ${i + 1} has no amount` };

    const selections: RampBillSelectionInput[] = [];
    for (const sel of li.accounting_field_selections ?? []) {
      const field  = sel?.category_info?.external_id;
      const option = sel?.external_id;
      if (typeof field !== "string" || !field || typeof option !== "string" || !option) {
        return { unsendable: `line ${i + 1} has a "${sel?.category_info?.name ?? "custom"}" field this app cannot send back unchanged` };
      }
      selections.push({ field_external_id: field, field_option_external_id: option });
    }

    lines.push({
      id:     li.id,
      amount: (minor / rate).toFixed(2),
      memo:   typeof li.memo === "string" ? li.memo : null,
      ...(typeof li.purchase_order_line_item_id === "string" && li.purchase_order_line_item_id
        ? { purchase_order_line_item_id: li.purchase_order_line_item_id } : {}),
      accounting_field_selections: selections,
    });
  }
  return { lines };
}

/**
 * Whether a bill missing from the list was archived. "gone" means Ramp said so,
 * by an archive date or by not knowing the id; any other failure throws, so an
 * outage is never read as an answer.
 */
export async function getRampBillStanding(billId: string): Promise<"live" | "gone"> {
  const token = await getRampToken();
  const res = await fetch(`${RAMP_BASE}/bills/${encodeURIComponent(billId)}`, {
    headers: { Authorization: `Bearer ${token}` }, cache: "no-store",
  });
  if (res.status === 404) return "gone";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data: any = await res.json().catch(() => null);
  if (!res.ok || data?.error_v2) throw new Error(`Ramp bill: ${data?.error_v2?.message ?? `HTTP ${res.status}`}`);
  if (data?.id !== billId) throw new Error("Ramp bill: unexpected response");
  return data.archived_at || data.status_summary === "ARCHIVED" ? "gone" : "live";
}

/** Read one bill fresh, in the shape an edit needs. Never from the stored copy: the lines must be current. */
export async function getRampBillForEdit(billId: string): Promise<RampBillForEdit> {
  const token = await getRampToken();
  const res = await fetch(`${RAMP_BASE}/bills/${encodeURIComponent(billId)}`, {
    headers: { Authorization: `Bearer ${token}` }, cache: "no-store",
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data: any = await res.json();
  if (data?.error_v2) throw new Error(`Ramp bill: ${data.error_v2.message}`);
  if (!res.ok) throw new Error(`Ramp bill: HTTP ${res.status}`);

  const built = billLinesForUpdate(Array.isArray(data.line_items) ? data.line_items : []);
  return {
    id:              data.id,
    status:          data.status ?? "",
    approval_status: data.approval_status ?? null,
    sync_status:     data.sync_status ?? null,
    lines:           "lines" in built ? built.lines : null,
    unsendable:      "unsendable" in built ? built.unsendable : null,
  };
}

/**
 * Replace a bill's lines. EVERY line must be sent, each with its own id, or
 * Ramp drops the ones left out — build the list from getRampBillForEdit and
 * change only what is meant to change. Ramp accepts this for approved bills
 * only. Verified on a paid bill; an OPEN bill has not been tried, and editing
 * one may send it back through approval.
 */
export async function updateRampBillLines(billId: string, lines: RampBillLineInput[]): Promise<void> {
  await rampWrite("PATCH", `/bills/${encodeURIComponent(billId)}`, { line_items: lines }, "Ramp bill update");
}
