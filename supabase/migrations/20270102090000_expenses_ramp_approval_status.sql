-- ─── expenses.ramp_approval_status: is an open bill waiting on a person? ─────
--
-- Ramp reports two separate things about a bill: `status` (OPEN | PAID), which
-- `expenses.state` already carries, and `approval_status` (PENDING | APPROVED
-- seen so far), which nothing stored. Without it an open bill reads the same
-- whether an approver is sitting on it or it is approved and simply waiting for
-- its payment date — and only the first is something to chase.
--
-- Stored raw, with no CHECK: it is Ramp's vocabulary and Ramp may add to it.
-- Null on card, reimbursement and bank rows, and on a bill until the first
-- sync after this column exists (refreshBillSettlement writes it for every
-- stored bill, not just new ones).

alter table public.expenses add column if not exists ramp_approval_status text;

comment on column public.expenses.ramp_approval_status is
  'Bill rows only: Ramp''s approval_status passed through as sent (PENDING, APPROVED, ...). Null until the first sync after 2027-01-02, and on non-bill rows.';
