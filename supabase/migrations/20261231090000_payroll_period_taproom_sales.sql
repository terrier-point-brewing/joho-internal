-- Taproom sales per pay period, for Finance → Payroll → Trends (labour as a
-- share of taproom sales).
--
-- Why a function: the periods list is built without touching Square, from what
-- is already in Postgres. Summing ~13k POS line items per page load through the
-- API would be fourteen paged round trips; here it is one.
--
-- What counts as a taproom sale is the same rule Taproom → Achievement uses
-- (lib/taproom/manualSalesEntries.ts → isTaproomSalesAccount): a line coded to
-- 4000, any 41xx account, or 4910. Wholesale and contract brewing arrive on
-- invoices, which are excluded. Keep the two in step.
--
--   pos_net_cents  Σ net_sales_cents (after discounts, before tax and tip) of
--                  those lines on COMPLETED counter orders.
--   refund_cents   Σ COMPLETED counter refunds booked against a revenue
--                  account, by the day the refund was made — the P&L's reading.
--                  A refund of a deposit (2420) was never a sale and is left out.
--
-- A day belongs to a period by its brewery-local date; p_tz is the brewery
-- timezone setting.
create or replace function public.payroll_period_taproom_sales(p_tz text default 'America/New_York')
returns table (pay_period_id uuid, pos_net_cents bigint, refund_cents bigint)
language sql
stable
set search_path to 'public'
as $$
  select
    p.id,
    coalesce((
      select sum(l.net_sales_cents)
      from public.pos_line_items l
      join public.square_orders o on o.id = l.order_id
      join public.chart_of_accounts c on c.id = l.chart_of_accounts_id
      where o.status = 'COMPLETED'
        and o.invoice_id is null
        and (c.account_number = '4000' or c.account_number like '41%' or c.account_number = '4910')
        and (o.transaction_date at time zone p_tz)::date between p.start_date and p.end_date
    ), 0)::bigint,
    coalesce((
      select sum(r.amount_cents)
      from public.square_refunds r
      join public.chart_of_accounts c on c.id = r.chart_of_accounts_id
      where r.status = 'COMPLETED'
        and r.invoice_id is null
        and c.account_number like '4%'
        and (r.refunded_at at time zone p_tz)::date between p.start_date and p.end_date
    ), 0)::bigint
  from public.pay_periods p;
$$;

comment on function public.payroll_period_taproom_sales(text) is
  'Per pay period: net taproom POS sales (lines on 4000 / 41xx / 4910, COMPLETED non-invoice orders) and counter refunds against revenue, bucketed by brewery-local day. Feeds labour-as-%-of-sales on Finance → Payroll → Trends.';

-- The tables underneath are finance-reader-only; the API route gates on the
-- payroll permission and calls this with the service role.
revoke all on function public.payroll_period_taproom_sales(text) from public, anon, authenticated;
grant execute on function public.payroll_period_taproom_sales(text) to service_role;
