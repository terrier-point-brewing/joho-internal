-- Square orders whose money and postings disagree, for the balancing
-- difference breakdown on the period-close page.
--
-- For every completed, non-invoice order up to p_end, compares what the order
-- collected (its tenders) with what the books post from it (line sales, sales
-- tax, tips, gift card loads) and names the three known reasons they differ:
--
--   duplicated  the same Square line stored twice, so it is posted twice
--   gift_comp   a gift card given away at a 100% discount: the full value is
--               owed to the holder but nothing was collected or expensed
--   unmapped    a line with no account, so the sale never reaches the P&L
--
-- One row per order per cause. `other` is whatever of an order's gap those
-- three do not cover; it is returned, not hidden, so a new kind of mismatch
-- shows up rather than vanishing. Read-only.
create or replace function public.balancing_causes_square_orders(p_end timestamptz)
returns jsonb
language sql
stable
set search_path = public
as $$
  with o as (
    select o.id, o.transaction_date, coalesce(o.tip_cents, 0) as tip_cents,
      (select coalesce(sum((t->'amount_money'->>'amount')::bigint), 0)
         from jsonb_array_elements(
           case when jsonb_typeof(o.raw_data->'tenders') = 'array' then o.raw_data->'tenders' else '[]'::jsonb end) t
      ) as collected
    from square_orders o
    where o.status = 'COMPLETED' and o.invoice_id is null and o.transaction_date < p_end
  ),
  l as (
    select l.order_id, l.name, l.net_sales_cents as net, l.gross_sales_cents as gross,
      coalesce(l.raw_data->>'item_type', '') = 'GIFT_CARD' as gc,
      coalesce(l.chart_of_accounts_id, v.chart_of_accounts_id) is null as unmapped,
      coalesce((select sum(x.amount_cents)
                  from pos_line_item_taxes x
                  join square_tax_accounts a on a.square_tax_id = x.square_tax_id and a.chart_of_accounts_id is not null
                 where x.line_item_id = l.id), 0) as tax,
      l.square_line_item_uid is not null
        and row_number() over (partition by l.order_id, l.square_line_item_uid order by l.created_at, l.id) > 1 as dup
    from pos_line_items l
    join o on o.id = l.order_id
    left join square_catalog_variations v on v.square_variation_id = l.square_variation_id
  ),
  s as (
    select order_id,
      sum(case when gc then gross when unmapped then 0 else net end + tax) as posted,
      -coalesce(sum(case when gc then gross when unmapped then 0 else net end + tax) filter (where dup), 0) as d_dup,
      -coalesce(sum(gross - net) filter (where gc and not dup), 0) as d_gift,
      coalesce(sum(net) filter (where unmapped and not gc and not dup), 0) as d_unmapped,
      string_agg(distinct name, ', ') filter (where dup) as n_dup,
      string_agg(distinct name, ', ') filter (where gc and not dup) as n_gift,
      string_agg(distinct name, ', ') filter (where unmapped and not gc and not dup) as n_unmapped
    from l group by 1
  ),
  g as (
    select o.id, o.transaction_date,
      o.collected - coalesce(s.posted, 0) - o.tip_cents as gap,
      coalesce(s.d_dup, 0) as d_dup, coalesce(s.d_gift, 0) as d_gift, coalesce(s.d_unmapped, 0) as d_unmapped,
      s.n_dup, s.n_gift, s.n_unmapped
    from o left join s on s.order_id = o.id
    where o.collected <> coalesce(s.posted, 0) + o.tip_cents
  ),
  r as (
    select id, transaction_date, 'duplicated' as cause, d_dup as cents, n_dup as items from g where d_dup <> 0
    union all select id, transaction_date, 'gift_comp', d_gift, n_gift from g where d_gift <> 0
    union all select id, transaction_date, 'unmapped', d_unmapped, n_unmapped from g where d_unmapped <> 0
    union all select id, transaction_date, 'other', gap - d_dup - d_gift - d_unmapped, null
                from g where gap - d_dup - d_gift - d_unmapped <> 0
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'order_id', id, 'transaction_date', transaction_date, 'cause', cause, 'cents', cents, 'items', items
  ) order by transaction_date), '[]'::jsonb)
  from r;
$$;

revoke execute on function public.balancing_causes_square_orders(timestamptz) from public, anon, authenticated;
grant execute on function public.balancing_causes_square_orders(timestamptz) to service_role;
