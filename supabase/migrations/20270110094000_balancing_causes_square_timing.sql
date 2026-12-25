-- Square timing and till causes for the balancing difference breakdown on the
-- period-close page. Read-only.
--
--   late_card_sale      a card sale taken after 8pm Eastern on the last day of
--                       the month: Square's balance counts it that day, the
--                       sales side cuts the month at midnight UTC and counts
--                       it the next. Clears the following month.
--   refund_dated_late   a card refund the sales side dates by when Square
--                       finished it, while the money left Square's balance the
--                       day it was started, in the month before.
--   cash_refund         a refund handed back in cash: sales are reduced, the
--                       till count is not.
--   gift_card_load_fee  Square keeps 2.5% of each gift card load. Its balance
--                       is net of the fee; no expense is booked for it.
create or replace function public.balancing_causes_square_timing(p_end date)
returns jsonb
language sql
stable
set search_path = public
as $$
  with k as (select p_end as pe, (p_end + 1)::timestamp at time zone 'UTC' as cut),
  late_sales as (
    select o.id::text as id, (o.transaction_date at time zone 'America/New_York')::date as d, 'late_card_sale' as cause,
           'Card sale' as description,
           sum(case when o.transaction_date >= k.cut then 1 else -1 end * (t->'amount_money'->>'amount')::bigint) as cents
    from k, square_orders o
    cross join lateral jsonb_array_elements(
      case when jsonb_typeof(o.raw_data->'tenders') = 'array' then o.raw_data->'tenders' else '[]'::jsonb end) t
    where o.status = 'COMPLETED' and o.invoice_id is null and t->>'type' = 'CARD'
      and o.transaction_date between k.cut - interval '3 days' and k.cut + interval '3 days'
      and (o.transaction_date < k.cut)
          <> (((t->>'created_at')::timestamptz at time zone 'America/New_York')::date <= k.pe)
    group by 1, 2
  ),
  refund_dates as (
    select r.id::text as id, ((r.raw_data->>'created_at')::timestamptz at time zone 'America/New_York')::date as d,
           'refund_dated_late' as cause, 'Refund' as description,
           case when r.refunded_at >= k.cut then -r.amount_cents else r.amount_cents end as cents
    from k, square_refunds r
    where r.status = 'COMPLETED' and coalesce(r.raw_data->>'destination_type', '') <> 'CASH'
      and r.raw_data->>'created_at' is not null
      and (r.refunded_at < k.cut)
          <> (((r.raw_data->>'created_at')::timestamptz at time zone 'America/New_York')::date <= k.pe)
  ),
  cash_refunds as (
    select r.id::text as id, (r.refunded_at at time zone 'America/New_York')::date as d,
           'cash_refund' as cause, 'Cash refund' as description, r.amount_cents as cents
    from k, square_refunds r
    where r.status = 'COMPLETED' and r.raw_data->>'destination_type' = 'CASH' and r.refunded_at < k.cut
  ),
  load_fees as (
    select p.id::text as id, (o.transaction_date at time zone 'America/New_York')::date as d,
           'gift_card_load_fee' as cause, 'Gift card load' as description,
           -round(p.gross_sales_cents * 0.025)::bigint as cents
    from k, pos_line_items p join square_orders o on o.id = p.order_id
    where p.raw_data->>'item_type' = 'GIFT_CARD' and o.status = 'COMPLETED' and o.transaction_date < k.cut
  ),
  r as (
    select * from late_sales where cents <> 0
    union all select * from refund_dates where cents <> 0
    union all select * from cash_refunds where cents <> 0
    union all select * from load_fees where cents <> 0
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', id, 'date', d, 'cause', cause, 'description', description, 'cents', cents
  ) order by d), '[]'::jsonb)
  from r;
$$;

revoke execute on function public.balancing_causes_square_timing(date) from public, anon, authenticated;
grant execute on function public.balancing_causes_square_timing(date) to service_role;
