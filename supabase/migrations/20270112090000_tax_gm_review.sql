-- The general manager's approval and final review of a tax return.
--
-- The finance controller works out, files and pays every return on the general
-- manager's behalf. Two moments are the general manager's:
--
--   1. Before anything is submitted they approve it, which is their digital
--      signature. Asking for approval locks the figures and forms, so what was
--      approved is what gets filed; taking it back clears all four columns.
--   2. Once it is submitted they read the final report, post anything that has
--      to go by mail, and sign it off.
--
-- `status` keeps its meaning: `completed` is the finance controller's part
-- done, which is what other screens read as "this period is filed".
--
-- gm_handed_off_at is null on every return completed before this existed. That
-- is deliberate: those were never sent for review, so none of them should
-- appear as waiting for one.
alter table public.tax_tasks
  add column if not exists gm_approval_requested_at timestamptz,
  add column if not exists gm_approval_requested_by uuid references auth.users(id) on delete set null,
  add column if not exists gm_approved_at           timestamptz,
  add column if not exists gm_approved_by           uuid references auth.users(id) on delete set null,
  add column if not exists gm_handed_off_at timestamptz,
  add column if not exists gm_reviewed_at   timestamptz,
  add column if not exists gm_reviewed_by   uuid references auth.users(id) on delete set null,
  add column if not exists mailed_on        date;

alter table public.tax_tasks drop constraint if exists tax_tasks_reviewed_after_handoff;
alter table public.tax_tasks add constraint tax_tasks_reviewed_after_handoff
  check (gm_reviewed_at is null or gm_handed_off_at is not null);

alter table public.tax_tasks drop constraint if exists tax_tasks_approved_after_request;
alter table public.tax_tasks add constraint tax_tasks_approved_after_request
  check (gm_approved_at is null or gm_approval_requested_at is not null);

comment on column public.tax_tasks.gm_approval_requested_at is
  'When the finance controller sent this return for approval. Its figures and forms are locked from then on; taking it back sets this and the approval to null.';
comment on column public.tax_tasks.gm_approved_at is
  'When the general manager approved this return for submission: their digital signature. gm_approved_by is who.';
comment on column public.tax_tasks.gm_handed_off_at is
  'When the finance controller finished this return and sent it to the general manager. Moves forward when the record is corrected, which also clears the review. Null = completed before reviews existed.';
comment on column public.tax_tasks.gm_reviewed_at is
  'When the general manager signed off the report for this return.';
comment on column public.tax_tasks.mailed_on is
  'The day the general manager posted the paper return. Null for returns filed online.';

-- The general manager holds the brewer preset. org.tax_signoff opens the
-- reports and the sign-off, and nothing else in finance. Mirrors
-- ROLE_BUNDLES.brewer (roleBundleSeedParity.test.ts holds the two together).
insert into role_permission_grants (role, scope, level) values
  ('brewer', 'org.tax_signoff', 'operate')
on conflict (role, scope) do nothing;
