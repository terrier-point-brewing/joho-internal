-- Four month-end reads summed by the database instead of paged by the app.
--
-- Each of these was a paged select ordered by id. On pos_line_items that order
-- walks the primary-key index across the whole table (about 3 seconds when the
-- database is idle), and the per-account one ran once for every account on
-- "transaction postings" -- about thirty times in a single recalculation, four
-- at once. That is what made a close slow and what pushed unrelated reads past
-- the 8-second statement limit. The two tender reads also shipped every
-- matching order's full Square payload to the app to add up one number.
--
-- Read-only and additive. The app falls back to the paged reads while these
-- are missing, so the order of deploy and migration does not matter.

-- pos_line_items carries each line's full Square payload, so its 14k rows take
-- 31 MB and reading them off disk has been measured at anything from 0.1 to
-- 3.7 seconds on this instance. These let the month-end reads answer from a
-- small index instead of the table.
create index if not exists pos_line_items_statement_cover
  on public.pos_line_items (order_id)
  include (id, chart_of_accounts_id, net_sales_cents, quantity, gl_manually_set, square_variation_id, variation_name);

create index if not exists pos_line_items_gift_card_loads
  on public.pos_line_items (order_id)
  include (gross_sales_cents)
  where raw_data->>'item_type' = 'GIFT_CARD';

-- Sales lines coded straight to an account, before p_end. abs_cents because
-- the app signs each line by magnitude (normalizeSignedCents, source "pos").
create or replace function public.pos_net_sales_by_account(p_end timestamptz)
returns jsonb
language sql
stable
set search_path to 'public'
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'chart_of_accounts_id', t.coa, 'abs_cents', t.abs_cents, 'lines', t.n)), '[]'::jsonb)
  from (
    select p.chart_of_accounts_id as coa,
           sum(abs(coalesce(p.net_sales_cents, 0)))::bigint as abs_cents,
           count(*)::int as n
    from pos_line_items p
    join square_orders o on o.id = p.order_id
    where p.chart_of_accounts_id is not null and o.transaction_date < p_end
    group by p.chart_of_accounts_id
  ) t;
$$;

-- Face value loaded onto gift cards before p_end (giftCards.ts).
create or replace function public.gift_cards_issued_cents(p_end timestamptz)
returns bigint
language sql
stable
set search_path to 'public'
as $$
  select coalesce(sum(p.gross_sales_cents), 0)::bigint
  from pos_line_items p
  join square_orders o on o.id = p.order_id
  where p.raw_data->>'item_type' = 'GIFT_CARD'
    and o.status = 'COMPLETED' and o.transaction_date < p_end;
$$;

-- Money taken through one Square tender type before p_end: 'CASH' for the
-- till (cashOnHand.ts), 'SQUARE_GIFT_CARD' for gift cards spent (giftCards.ts).
-- Sums the tender, not the order, so a split ticket counts only its part.
create or replace function public.square_tender_cents(p_end timestamptz, p_type text)
returns bigint
language sql
stable
set search_path to 'public'
as $$
  select coalesce(sum((t.tender->'amount_money'->>'amount')::numeric), 0)::bigint
  from square_orders o
  cross join lateral jsonb_array_elements(
    case when jsonb_typeof(o.raw_data->'tenders') = 'array' then o.raw_data->'tenders' else '[]'::jsonb end
  ) as t(tender)
  where o.status = 'COMPLETED' and o.transaction_date < p_end
    and o.raw_data @> jsonb_build_object('tenders', jsonb_build_array(jsonb_build_object('type', p_type)))
    and t.tender->>'type' = p_type;
$$;

revoke all on function public.pos_net_sales_by_account(timestamptz) from public, anon, authenticated;
revoke all on function public.gift_cards_issued_cents(timestamptz) from public, anon, authenticated;
revoke all on function public.square_tender_cents(timestamptz, text) from public, anon, authenticated;
grant execute on function public.pos_net_sales_by_account(timestamptz) to service_role;
grant execute on function public.gift_cards_issued_cents(timestamptz) to service_role;
grant execute on function public.square_tender_cents(timestamptz, text) to service_role;
