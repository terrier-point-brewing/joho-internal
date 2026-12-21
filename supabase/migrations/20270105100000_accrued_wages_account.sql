-- Accrued Wages (GL 2330), under Payroll Liabilities (2300).
--
-- The P&L counts a pay run across the days worked; the cash leaves on payday.
-- At a month end the wages worked and not yet paid are owed, and the chart had
-- nowhere to say so. The QuickBooks month-end journal
-- (lib/finance/quickbooksClose.ts) books that amount here instead of leaving it
-- on its leftover line.
--
-- The same account must exist in QuickBooks under the same name, or the
-- journal import has nowhere to post the line.
insert into public.chart_of_accounts (account_name, account_number, account_type, detail_type, description, is_active, parent_id, excluded)
select
  parent.account_name || ':Accrued Wages',
  '2330',
  parent.account_type,
  'Other Current Liabilities',
  'Wages and payroll taxes earned by month end and paid after it.',
  true,
  parent.id,
  false
from public.chart_of_accounts parent
where parent.account_number = '2300'
  and not exists (select 1 from public.chart_of_accounts where account_number = '2330');
