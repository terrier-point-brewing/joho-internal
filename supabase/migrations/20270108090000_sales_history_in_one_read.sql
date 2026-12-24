-- Two reads that go back to the first sale, each in one query.
--
-- PostgREST returns at most 1000 rows, so the app fetched these in pages. Every
-- page joins and discards all the rows before it, so ~14k sales lines cost ~14
-- scans of the table, up to eight at once, and ~25k tax lines cost ~25. On an
-- instance this size that starved everything else: a one-row lookup made
-- during a balance-sheet calculation was seen to wait 22 seconds.
--
-- Read-only and additive. The app falls back to paging while these are
-- missing, so the order of deploy and migration does not matter.

-- Same rows, columns and order as fetchPos's paged select (fetchSources.ts).
create or replace function public.pos_lines_for_statement(p_end timestamptz, p_start timestamptz default null)
returns jsonb
language sql
stable
set search_path to 'public'
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', p.id,
    'net_sales_cents', p.net_sales_cents,
    'quantity', p.quantity,
    'variation_name', p.variation_name,
    'chart_of_accounts_id', p.chart_of_accounts_id,
    'gl_manually_set', p.gl_manually_set,
    'square_variation_id', p.square_variation_id,
    'square_orders', jsonb_build_object('transaction_date', o.transaction_date, 'invoice_id', o.invoice_id)
  ) order by p.id), '[]'::jsonb)
  from pos_line_items p
  join square_orders o on o.id = p.order_id
  where o.transaction_date < p_end
    and (p_start is null or o.transaction_date >= p_start);
$$;

-- Sales tax collected at the till before p_end, one row per Square tax.
create or replace function public.pos_tax_collected_cents(p_end timestamptz)
returns jsonb
language sql
stable
set search_path to 'public'
as $$
  select coalesce(jsonb_agg(jsonb_build_object('square_tax_id', t.square_tax_id, 'amount_cents', t.cents)), '[]'::jsonb)
  from (
    select x.square_tax_id, sum(x.amount_cents) as cents
    from pos_line_item_taxes x
    join pos_line_items p on p.id = x.line_item_id
    join square_orders o on o.id = p.order_id
    where o.status = 'COMPLETED' and o.transaction_date < p_end
    group by x.square_tax_id
  ) t;
$$;

revoke all on function public.pos_lines_for_statement(timestamptz, timestamptz) from public, anon, authenticated;
revoke all on function public.pos_tax_collected_cents(timestamptz) from public, anon, authenticated;
grant execute on function public.pos_lines_for_statement(timestamptz, timestamptz) to service_role;
grant execute on function public.pos_tax_collected_cents(timestamptz) to service_role;
