-- Suspense (GL 2900): where the QuickBooks month-end journal puts what the app
-- could not place.
--
-- QuickBooks accepts a journal only if its debits equal its credits. The app's
-- balances come from separate feeds and do not tie on their own (the Balancing
-- Difference on the balance sheet), so the journal carries that difference on
-- one named line (lib/finance/quickbooksClose.ts). This is that line's account.
--
-- `excluded`: nothing in the app posts to it and it has no balance of its own
-- here, so it is not an account waiting for a source.
--
-- The same account must exist in QuickBooks under the same name.
insert into public.chart_of_accounts (account_name, account_number, account_type, detail_type, description, is_active, parent_id, excluded)
select
  'Suspense',
  '2900',
  'Other Current Liabilities',
  'Other Current Liabilities',
  'Holds what the month-end journal could not place (the app''s Balancing Difference). Should be worked down to zero.',
  true,
  null,
  true
where not exists (select 1 from public.chart_of_accounts where account_number = '2900' or account_name = 'Suspense');
