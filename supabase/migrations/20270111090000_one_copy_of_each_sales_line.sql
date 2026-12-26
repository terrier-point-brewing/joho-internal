-- One copy of each Square sales line, and refunds dated by when they started.
--
-- 1. Duplicate lines. Two overlapping syncs of one order could each delete its
--    lines and each insert them, leaving every line twice. Removes the later
--    copy of any line stored twice (its tax rows go with it, by cascade), then
--    makes a second copy impossible. The sync now upserts on these keys.
delete from pos_line_items l
using (
  select id, row_number() over (partition by order_id, square_line_item_uid order by created_at, id) as rn
  from pos_line_items
  where square_line_item_uid is not null
) d
where d.id = l.id and d.rn > 1;

create unique index if not exists pos_line_items_order_line_uid_key
  on pos_line_items (order_id, square_line_item_uid);

create unique index if not exists pos_line_item_taxes_line_tax_key
  on pos_line_item_taxes (line_item_id, square_tax_id);

-- 2. Refund dates. `refunded_at` held the time Square finished the refund; the
--    money left Square's balance when it was started, sometimes a month
--    earlier. Restated from Square's own record of when each began.
update square_refunds
   set refunded_at = (raw_data->>'created_at')::timestamptz
 where raw_data->>'created_at' is not null
   and refunded_at is distinct from (raw_data->>'created_at')::timestamptz;

-- 3. The breakdown's Square timing causes, brought into line with the above.
--    Sales are now cut at the brewery's midnight, so the function compares
--    against that cut rather than UTC's, and cash refunds are no longer a
--    cause: Cash on Hand takes them out itself.
create or replace function public.balancing_causes_square_timing(p_end date)
returns jsonb
language sql
stable
set search_path = public
as $$
  with k as (select p_end as pe, (p_end + 1)::timestamp at time zone 'America/New_York' as cut),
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
    union all select * from load_fees where cents <> 0
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', id, 'date', d, 'cause', cause, 'description', description, 'cents', cents
  ) order by d), '[]'::jsonb)
  from r;
$$;

revoke execute on function public.balancing_causes_square_timing(date) from public, anon, authenticated;
grant execute on function public.balancing_causes_square_timing(date) to service_role;
