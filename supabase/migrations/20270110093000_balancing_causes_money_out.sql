-- Bills and bank lines whose two sides disagree at a month end, for the
-- balancing difference breakdown on the period-close page. Read-only.
--
--   bill_timing  a bill whose payable is released on one side of the month end
--                while its cash leaves on the other (or its cash leaves before
--                the bill is dated). Clears once the later side catches up.
--   unbooked     money that moved through a bank or card balance with nothing
--                booked against it: a bank line given a P&L account but a flow
--                type the P&L ignores, or a line with no account at all.
--
-- `needs_match` marks a manually paid bill for which no bank debit of the same
-- amount was found near its paid date. Its figure is a presumption, not a
-- finding, and the page says so.
create or replace function public.balancing_causes_money_out(p_end date)
returns jsonb
language sql
stable
set search_path = public
as $$
  with bill as (
    select split_part(source_transaction_id, ':', 1) as bill_id, max(merchant_name) as vendor,
           ramp_payment_method as method, ramp_payment_transaction_ids as charge_ids,
           min(accounting_date) as billed_on, sum(amount_cents) as amt,
           max(coalesce(payment_sent_on, (settled_at at time zone 'UTC')::date)) as ap_relief_on
    from expenses
    where ramp_object = 'bill' and excluded_at is null and coalesce(state, '') <> 'DECLINED'
    group by 1, 3, 4
  ),
  debit as (
    select amount_cents, accounting_date as d from expenses where ramp_object = 'bank' and excluded_at is not null
    union all
    select amount_cents, transaction_date from bank_ledger where flow_type = 'bill_settlement'
  ),
  j as (
    select b.*, case b.method
      when 'CARD' then (select max(c.accounting_date) from expenses c
                         where c.ramp_object = 'card' and c.source_transaction_id = any(b.charge_ids))
      when 'PAID_MANUALLY' then (select x.d from debit x
                                  where x.amount_cents = b.amt and abs(x.d - b.ap_relief_on) <= 15
                                  order by abs(x.d - b.ap_relief_on) limit 1)
      else b.ap_relief_on end as cash_on
    from bill b
  ),
  bills as (
    select bill_id as id, coalesce(cash_on, ap_relief_on, billed_on) as d,
           'bill_timing' as cause,
           coalesce(vendor, 'Bill') as description,
           (case when cash_on <= p_end then amt else 0 end)
             - (case when billed_on <= p_end then amt else 0 end)
             + (case when billed_on <= p_end and (ap_relief_on is null or ap_relief_on > p_end) then amt else 0 end) as cents,
           (cash_on is null and ap_relief_on is not null) as needs_match
    from j
  ),
  bank as (
    select b.id::text as id, b.transaction_date as d, 'unbooked' as cause,
           coalesce(nullif(b.description, ''), 'Bank line') as description,
           b.amount_cents as cents, false as needs_match
    from bank_ledger b
    left join chart_of_accounts c on c.id = b.chart_of_accounts_id
    where b.transaction_date <= p_end
      and b.flow_type not in ('internal_transfer', 'bill_settlement', 'card_settlement', 'deposit')
      and not (b.source = 'ramp' and b.flow_type = 'unclassified'
               and b.source_account_name in ('Operating Account', 'Investment Account')
               and b.destination_account_name in ('Operating Account', 'Investment Account'))
      and not exists (select 1 from bank_ledger_gl_splits s where s.bank_ledger_id = b.id)
      and (c.id is null
           or (c.account_type in ('Income', 'Cost of Goods Sold', 'Expenses', 'Other Income', 'Other Expense')
               and not b.affects_pl))
  ),
  uncoded as (
    select e.id::text as id, e.accounting_date as d, 'unbooked' as cause,
           coalesce(e.merchant_name, 'Expense') || ' (no account)' as description,
           e.amount_cents as cents, false as needs_match
    from expenses e
    where e.accounting_date <= p_end and e.excluded_at is null and coalesce(e.state, '') <> 'DECLINED'
      and e.chart_of_accounts_id is null
      and not exists (select 1 from expense_gl_splits s where s.expense_id = e.id)
  ),
  r as (
    select * from bills where cents <> 0
    union all select * from bank where cents <> 0
    union all select * from uncoded where cents <> 0
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', id, 'date', d, 'cause', cause, 'description', description, 'cents', cents, 'needs_match', needs_match
  ) order by d), '[]'::jsonb)
  from r;
$$;

revoke execute on function public.balancing_causes_money_out(date) from public, anon, authenticated;
grant execute on function public.balancing_causes_money_out(date) to service_role;
