-- Payroll visibility, in two rules:
--   1. Gusto information is for Finance and Admin only (payroll:manage).
--   2. Everyone else with payroll access sees the payroll of the people who
--      report directly to them, and nothing more.
--
-- ── Reporting lines ─────────────────────────────────────────────────────────
-- Who an employee reports to. The API filters per-person payroll to a
-- caller's direct reports (lib/payroll/visibility.ts); the caller is matched
-- to their own employees row by login email.
alter table public.employees
  add column if not exists manager_id uuid references public.employees(id) on delete set null;
comment on column public.employees.manager_id is
  'The employee this person reports to. A login without payroll:manage sees payroll only for employees whose manager_id is their own employees row.';

-- ── Gusto settings per employee ─────────────────────────────────────────────
-- What the app needs to write Gusto's timesheet file without a template:
-- the worker code Gusto keys each row on, and — for salaried staff — the
-- standing hours Gusto expects. Not columns on `employees`, which payroll
-- readers below manage can read.
create table if not exists public.employee_gusto_settings (
  employee_id           uuid primary key references public.employees(id) on delete cascade,
  worker_code           text check (worker_code is null or length(btrim(worker_code)) > 0),
  standard_weekly_hours numeric(5,2) check (standard_weekly_hours is null or standard_weekly_hours > 0),
  updated_at            timestamptz not null default now()
);
comment on table public.employee_gusto_settings is
  'Per-employee Gusto worker code and standing weekly hours (salaried staff). Readable only at payroll:manage.';

drop trigger if exists employee_gusto_settings_updated_at on public.employee_gusto_settings;
create trigger employee_gusto_settings_updated_at
  before update on public.employee_gusto_settings
  for each row execute function public.update_updated_at();

alter table public.employee_gusto_settings enable row level security;

drop policy if exists "payroll managers" on public.employee_gusto_settings;
create policy "payroll managers" on public.employee_gusto_settings
  for all to authenticated
  using ( (select public.has_grant('payroll', 'manage')) )
  with check ( (select public.has_grant('payroll', 'manage')) );

drop policy if exists "partner users denied" on public.employee_gusto_settings;
create policy "partner users denied" on public.employee_gusto_settings
  as restrictive for all to authenticated
  using ( (select not public.is_partner_user()) )
  with check ( (select not public.is_partner_user()) );

-- ── Gusto report tables: manage only ────────────────────────────────────────
-- These hold what Gusto actually paid each person. They were readable by the
-- manager role ("payroll readers") and at payroll:read ("grant read"). Every
-- app read goes through the service-role client behind a route gate, so the
-- only thing these policies ever opened was a direct query with a manager's
-- own login. Close it. "partner users denied" (restrictive) stays.
do $$
declare t text;
begin
  foreach t in array array[
    'payroll_gl_reports',
    'payroll_gl_report_employees',
    'payroll_gl_report_totals',
    'payroll_gl_settings',
    'payroll_department_gl_mappings'
  ] loop
    execute format('drop policy if exists "payroll readers" on public.%I', t);
    execute format('drop policy if exists "grant read" on public.%I', t);
    execute format('drop policy if exists "grant write" on public.%I', t);
    execute format('drop policy if exists "payroll managers" on public.%I', t);
    execute format(
      'create policy "payroll managers" on public.%I for all to authenticated '
      'using ( (select public.has_grant(''payroll'', ''manage'')) ) '
      'with check ( (select public.has_grant(''payroll'', ''manage'')) )', t);
  end loop;
end $$;
