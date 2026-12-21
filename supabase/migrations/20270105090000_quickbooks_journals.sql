-- ─── quickbooks_journals: what has been sent to QuickBooks, line by line ─────
--
-- A month goes to QuickBooks as one journal entry prepared here and imported
-- by hand (lib/finance/quickbooksClose.ts). The entry is a CATCH-UP: for every
-- account, where the app stands through the month minus everything already
-- recorded for it. That subtraction needs a durable record of what was
-- recorded, which is these two tables.
--
--   kind = 'baseline'  where every account stood when uploading began. Never
--                      uploaded; it stands for what QuickBooks already held.
--   kind = 'month'     one month's entry.
--
--   status = 'prepared'  built and downloadable, not yet imported. Replaced by
--                        the next prepare. Does not count as recorded.
--            'uploaded'  a person says it is in QuickBooks. Counts as recorded.
--            'voided'    was uploaded, then withdrawn. Kept for the history;
--                        does not count as recorded.
--
-- Lines are stored, not recomputed, because the P&L under a closed month keeps
-- moving and the file imported on Tuesday must be the one measured against on
-- the first of next month.

create table if not exists public.quickbooks_journals (
  id          uuid        primary key default gen_random_uuid(),
  period_end  date        not null,
  kind        text        not null check (kind in ('baseline', 'month')),
  status      text        not null check (status in ('prepared', 'uploaded', 'voided')),
  journal_no  text        not null,
  -- P&L money with no account that appeared since the previous recorded entry.
  -- It has no line, so it sits inside this entry's balancing figure; kept here
  -- so the next entry can tell new unplaced money from old.
  unmapped_cents bigint   not null default 0,
  prepared_by uuid        references auth.users(id) on delete set null,
  prepared_at timestamptz not null default now(),
  uploaded_by uuid        references auth.users(id) on delete set null,
  uploaded_at timestamptz,
  voided_by   uuid        references auth.users(id) on delete set null,
  voided_at   timestamptz,
  created_at  timestamptz not null default now()
);

comment on table public.quickbooks_journals is
  'Journal entries prepared for QuickBooks. An uploaded entry is a person''s statement that it was imported: asserted, not verified, since the app has no QuickBooks feed.';

-- One live entry per month and kind: a month cannot be recorded twice, which
-- would have the next catch-up subtract it twice.
create unique index if not exists quickbooks_journals_one_uploaded
  on public.quickbooks_journals (period_end, kind) where status = 'uploaded';
create unique index if not exists quickbooks_journals_one_prepared
  on public.quickbooks_journals (period_end, kind) where status = 'prepared';

create table if not exists public.quickbooks_journal_lines (
  id                   uuid   primary key default gen_random_uuid(),
  journal_id           uuid   not null references public.quickbooks_journals(id) on delete cascade,
  -- Null only on the balancing line, which belongs to no account in the chart.
  chart_of_accounts_id uuid   references public.chart_of_accounts(id) on delete restrict,
  account_name         text   not null,
  account_number       text,
  kind                 text   not null check (kind in ('pl', 'balance_sheet', 'balancing')),
  -- The app's own convention (income and assets positive, costs and
  -- liabilities negative). This is what the next catch-up subtracts.
  signed_cents         bigint not null,
  debit_cents          bigint not null check (debit_cents >= 0),
  credit_cents         bigint not null check (credit_cents >= 0),
  constraint quickbooks_journal_lines_one_side check (debit_cents = 0 or credit_cents = 0),
  constraint quickbooks_journal_lines_account_or_balancing check ((chart_of_accounts_id is null) = (kind = 'balancing'))
);

create index if not exists quickbooks_journal_lines_journal_idx on public.quickbooks_journal_lines (journal_id);

alter table public.quickbooks_journals enable row level security;
alter table public.quickbooks_journal_lines enable row level security;
select public.apply_grant_policies('quickbooks_journals', 'finance.statements');
select public.apply_grant_policies('quickbooks_journal_lines', 'finance.statements');
select public.apply_partner_deny('public.quickbooks_journals');
select public.apply_partner_deny('public.quickbooks_journal_lines');
