-- Pay rates, so the finance controller can check the dollar value of a payroll
-- before submitting it to Gusto (Finance › Payroll › Gusto).
--
-- Deliberately NOT columns on `employees`: that table is readable by every
-- payroll reader (the manager role, via "payroll readers" and the read-level
-- grant policies), and a salary there would be readable by a taproom manager.
-- This table opens only at payroll:manage — the same level that gates
-- Finance › Payroll and Settings › Payroll — and gets none of the read/operate
-- policies the other payroll tables carry.
--
-- Versioned by effective_from: a raise is a new row, so a past period still
-- checks against the rate that applied then. amount_cents is per HOUR for
-- 'hourly' and per YEAR for 'salary'.
create table if not exists public.employee_pay_rates (
  id             uuid primary key default gen_random_uuid(),
  employee_id    uuid not null references public.employees(id) on delete cascade,
  effective_from date not null,
  pay_basis      text not null check (pay_basis in ('hourly', 'salary')),
  amount_cents   integer not null check (amount_cents > 0),
  created_by     uuid,
  created_at     timestamptz not null default now(),
  unique (employee_id, effective_from)
);

comment on table public.employee_pay_rates is
  'Per-employee pay rate, versioned by effective_from. amount_cents is per hour (hourly) or per year (salary). Readable only at payroll:manage — never by payroll read/operate.';

alter table public.employee_pay_rates enable row level security;

drop policy if exists "payroll managers" on public.employee_pay_rates;
create policy "payroll managers" on public.employee_pay_rates
  for all to authenticated
  using ( (select public.has_grant('payroll', 'manage')) )
  with check ( (select public.has_grant('payroll', 'manage')) );

-- A deny that must last is RESTRICTIVE: no later permissive policy can
-- re-open this table to a partner login.
drop policy if exists "partner users denied" on public.employee_pay_rates;
create policy "partner users denied" on public.employee_pay_rates
  as restrictive for all to authenticated
  using ( (select not public.is_partner_user()) )
  with check ( (select not public.is_partner_user()) );
