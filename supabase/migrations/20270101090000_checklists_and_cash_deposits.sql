-- ─── Role checklists, and the taproom cash deposit log ───────────────────────
--
-- Two additions behind the Home page's role checklists (lib/alerts/checklists.ts).
--
-- 1. profiles.checklists — which standing checklists a person owns: Finance
--    Controller, General Manager, Taproom Manager. A DUTY, not a permission: it
--    decides what Home leads with, and confers no access. What a person can open
--    is still their grants, so the two can be changed independently. An array
--    because one person can hold more than one.
--
-- 2. cash_deposits — one row each time the taproom's cash is counted and taken
--    to the bank. Until now nothing recorded that this happened at all. The row
--    is a LOG: nothing is booked from it. The deposit reaches the books the way
--    it always has, as a line on the Chase feed, and the app ticks a row off
--    when a deposit of the same amount shows up there (lib/taproom/cashDeposits.ts)
--    — derived on read, never stored, so it cannot go stale.

alter table public.profiles
  add column if not exists checklists text[] not null default '{}';

alter table public.profiles drop constraint if exists profiles_checklists_known;
alter table public.profiles add constraint profiles_checklists_known
  check (checklists <@ array['finance_controller', 'general_manager', 'taproom_manager']::text[]);

comment on column public.profiles.checklists is
  'Standing checklists this person owns (finance_controller, general_manager, taproom_manager). Decides what the Home page leads with; confers no access.';

create table if not exists public.cash_deposits (
  id             uuid        primary key default gen_random_uuid(),
  -- The days of takings this count covers, inclusive.
  covers_from    date        not null,
  covers_through date        not null,
  -- What was actually in the drawer and went (or will go) to the bank.
  counted_cents  integer     not null check (counted_cents >= 0),
  -- Square's cash sales over the covered days when the count was recorded. A
  -- snapshot, kept so the comparison a person saw is the one on record.
  expected_cents integer,
  -- Null while the cash has been counted and not yet taken to the bank.
  deposited_on   date,
  notes          text,
  recorded_by    uuid        references auth.users(id),
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  constraint cash_deposits_order check (covers_from <= covers_through)
);

comment on table public.cash_deposits is
  'Log of taproom cash counted and deposited. Books nothing: the deposit reaches the ledger through the bank feed, and a row is matched to its bank line on read.';

create index if not exists cash_deposits_covers_through_idx
  on public.cash_deposits (covers_through desc);

-- Every read and write goes through the service-role admin client behind
-- requirePermission; apply_grant_policies opens the custom-role path only.
alter table public.cash_deposits enable row level security;

select public.apply_grant_policies('cash_deposits', 'payroll');
select public.apply_partner_deny('public.cash_deposits');

drop trigger if exists cash_deposits_updated_at on public.cash_deposits;
create trigger cash_deposits_updated_at
  before insert or update on public.cash_deposits
  for each row execute function public.update_updated_at();

-- What Square says was taken in cash between two instants. Summed in the
-- database because the orders in a fortnight outrun PostgREST's 1,000-row page
-- and each carries its whole Square payload. `amount_money` on a cash tender is
-- what the business kept — change handed back is already out of it.
create or replace function public.square_cash_sales_cents(p_from timestamptz, p_to timestamptz)
returns bigint
language sql
stable
set search_path to 'public'
as $$
  select coalesce(sum((t -> 'amount_money' ->> 'amount')::bigint), 0)
  from public.square_orders o,
       jsonb_array_elements(coalesce(o.raw_data -> 'tenders', '[]'::jsonb)) t
  where o.transaction_date >= p_from
    and o.transaction_date <= p_to
    and coalesce(o.status, '') <> 'CANCELED'
    and t ->> 'type' = 'CASH';
$$;

revoke all on function public.square_cash_sales_cents(timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function public.square_cash_sales_cents(timestamptz, timestamptz) to service_role;

comment on function public.square_cash_sales_cents(timestamptz, timestamptz) is
  'Sum of CASH tenders on Square orders between two instants, in cents. Read by the taproom cash deposit log as the figure a drawer count is compared against.';
