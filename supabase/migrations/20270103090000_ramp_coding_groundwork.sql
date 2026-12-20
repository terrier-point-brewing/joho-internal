-- ─── Groundwork for coding Ramp spend from this app ──────────────────────────
--
-- Until now the app only READ Ramp: a category picked in Ramp became an account
-- here. The next steps let a category picked HERE be written back to Ramp, and
-- Ramp's write endpoints ask for three ids the sync has always thrown away.
-- This migration gives them somewhere to live. Nothing reads them yet, and
-- nothing about how an expense gets its account changes.
--
-- 1. expenses.ramp_line_item_id — a bill is stored one row per line, keyed
--    `<bill id>:<line index>`. Ramp's bill update replaces every line of the
--    bill and keeps a line's identity only when its own id is sent back, so the
--    index is not enough.
--
-- 2. expenses.ramp_coding_source — who chose the category in Ramp, as Ramp
--    reports it on the selection (`source.type`): MANUAL for a person, WORKFLOW
--    for a rule or the API, and whatever else Ramp adds. Null when the row is
--    uncoded or Ramp does not say (it never says for bill lines). Deliberately
--    not an enumerated CHECK: it is Ramp's vocabulary, passed through.
--
-- 3. ramp_gl_accounts — Ramp's full list of QuickBooks categories, used or not.
--    expense_account_mappings only ever learns a category once spend has been
--    coded to it, so it cannot answer "which Ramp category is account 6210?"
--    for an account nobody has used yet. Ramp's two write endpoints also want
--    two DIFFERENT ids for the same category, and both are kept:
--      ramp_id     — Ramp's own id; what a card transaction is coded with, and
--                    the value already stored in expenses.external_account_id.
--      external_id — QuickBooks' id; what a bill line is coded with.
--    `code` is the account number, which is what ties a row to
--    chart_of_accounts.account_number.

alter table public.expenses
  add column if not exists ramp_line_item_id  text,
  add column if not exists ramp_coding_source text;

comment on column public.expenses.ramp_line_item_id is
  'Bill rows only: Ramp''s id for this line item. Sent back on a bill update so the line keeps its identity. Null for a bill with no line items and for every other kind of row.';
comment on column public.expenses.ramp_coding_source is
  'Who chose the category in Ramp, as Ramp reports it (MANUAL, WORKFLOW, ...). Null when uncoded or when Ramp does not say, which is always the case for bill lines. Ramp''s vocabulary, passed through.';

create table if not exists public.ramp_gl_accounts (
  ramp_id           text        primary key,
  external_id       text        not null,
  code              text,
  name              text        not null,
  classification    text,
  is_active         boolean     not null default true,
  field_ramp_id     text,
  field_external_id text,
  synced_at         timestamptz not null default now(),
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

comment on table public.ramp_gl_accounts is
  'Ramp''s list of QuickBooks categories (GL accounts), refreshed by the Ramp sync. ramp_id codes a card transaction and equals expenses.external_account_id; external_id codes a bill line; code is the account number, matching chart_of_accounts.account_number. field_ramp_id / field_external_id identify the Category field itself, which Ramp''s write endpoints also require.';

create index if not exists ramp_gl_accounts_code_idx
  on public.ramp_gl_accounts (code);

-- Same posture as the other finance tables: every application read and write
-- goes through the service-role admin client behind requirePermission, and
-- apply_grant_policies opens the custom-role path and nothing else.
alter table public.ramp_gl_accounts enable row level security;

select public.apply_grant_policies('ramp_gl_accounts', 'finance.transactions');

drop trigger if exists ramp_gl_accounts_updated_at on public.ramp_gl_accounts;
create trigger ramp_gl_accounts_updated_at
  before insert or update on public.ramp_gl_accounts
  for each row execute function public.update_updated_at();
