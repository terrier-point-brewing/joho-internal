-- An account the import picked by itself, marked so a person can look it over.
--
-- Ramp's connection to QuickBooks was switched off on 2026-12-23 (QuickBooks
-- now gets each month as one uploaded journal). With it Ramp stopped reporting
-- a category on card charges and reimbursements, so the account is chosen in
-- this app. Where a card charge's vendor has only ever gone to one account, the
-- import gives it that account; replayed over May to December 2026 that guess
-- was right 68 times out of 68.
--
-- The pick is an ordinary pin (mapping_source = 'manual', which no import
-- overwrites). These two columns say it was the import's and why, and are
-- cleared the moment a person chooses or confirms the account.

alter table public.expenses
  add column if not exists auto_coded_at     timestamptz,
  add column if not exists auto_coded_reason text;

comment on column public.expenses.auto_coded_at is
  'When the import picked this row''s account from the vendor''s history. Null once a person has chosen or confirmed it.';
comment on column public.expenses.auto_coded_reason is
  'What the automatic pick rested on, in a sentence for the reviewer.';

-- The Review queue lists recent automatic picks.
create index if not exists expenses_auto_coded_at_idx on public.expenses (auto_coded_at) where auto_coded_at is not null;
