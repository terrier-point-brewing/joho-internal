-- The starting entry: bringing QuickBooks level with the app, once.
--
-- From January 2027 QuickBooks gets each month as one uploaded journal that
-- moves every account from what QuickBooks holds to where the app stands
-- (20270105090000_quickbooks_journals.sql). That needs a true starting point,
-- and the app has no feed from QuickBooks to read one from.
--
-- The first design took the app's own December position as the starting point
-- and assumed QuickBooks already matched it. It does not: through 2026
-- QuickBooks received only what Ramp's sync sent (card charges and bills), and
-- never taproom sales, payroll, depreciation, inventory or excise.
--
-- So the starting point is what QuickBooks really holds: its trial balance at
-- 31 December 2026, exported by a person and uploaded here. The starting entry
-- is the app's position minus that, account by account, and is imported like
-- any month's. After it QuickBooks equals the app, whatever Ramp did or did not
-- send, and whenever Ramp's connection is switched off.

create table if not exists public.quickbooks_trial_balances (
  id          uuid        primary key default gen_random_uuid(),
  -- The date the trial balance is as of. One per date; a new upload replaces it.
  period_end  date        not null unique,
  file_name   text,
  -- One element per account QuickBooks reported, already matched to the chart
  -- at upload time: { name, accountNumber, debitCents, creditCents, coaId,
  -- signedCents, ignored }. Matched once and stored, so renaming an account
  -- later cannot move the starting point every later month is measured from.
  lines       jsonb       not null,
  uploaded_by uuid        references auth.users(id) on delete set null,
  uploaded_at timestamptz not null default now()
);

comment on table public.quickbooks_trial_balances is
  'QuickBooks'' own trial balance at the cutover, uploaded by a person. What QuickBooks held before the first uploaded journal.';

alter table public.quickbooks_trial_balances enable row level security;
select public.apply_grant_policies('quickbooks_trial_balances', 'finance.statements');
select public.apply_partner_deny('public.quickbooks_trial_balances');

-- A third kind of journal line: an account QuickBooks has and the app's chart
-- does not. The starting entry empties it, by QuickBooks' own name for it.
alter table public.quickbooks_journal_lines drop constraint if exists quickbooks_journal_lines_kind_check;
alter table public.quickbooks_journal_lines
  add constraint quickbooks_journal_lines_kind_check check (kind in ('pl', 'balance_sheet', 'balancing', 'quickbooks_only'));

alter table public.quickbooks_journal_lines drop constraint if exists quickbooks_journal_lines_account_or_balancing;
alter table public.quickbooks_journal_lines
  add constraint quickbooks_journal_lines_account_or_balancing
  check ((chart_of_accounts_id is null) = (kind in ('balancing', 'quickbooks_only')));
