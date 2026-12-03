-- Purchased beer: received in bond, or bought tax-paid.
--
-- 20261214090000 treated every purchased (guest) batch as tax-paid by the
-- brewery that made it, so nothing drawn from one carried excise or reached a
-- return. That is only true of beer bought tax-paid. Beer transferred to us IN
-- BOND arrives with the tax unpaid: the liability moves to us, and it falls due
-- when the beer leaves our premises — exactly like beer we brewed.
--
-- In bond is how this brewery actually receives beer, so it is the default.
--
--   * brew_batches.purchase_tax_status says which a purchased placeholder is.
--     A recipe can hold one placeholder of each kind.
--   * export_transactions.is_tax_paid_purchase is now stamped only for a
--     TAX-PAID placeholder. A row drawn from an in-bond one is an ordinary
--     taxable removal: the writer computes its excise and both returns read it.
--   * Every purchased batch that already exists becomes in bond, and every
--     shipment already drawn from one is given the excise it should have had —
--     except a shipment on an invoice that has already been SENT, or one
--     inside an excise period that has already been FILED. What a customer
--     was sent and what a return reported both stand: those rows keep their
--     stamp and their $0 excise.

-- ── 1. brew_batches.purchase_tax_status ────────────────────────────────────
alter table public.brew_batches
  add column if not exists purchase_tax_status text;

update public.brew_batches
   set purchase_tax_status = 'in_bond'
 where source = 'purchased' and purchase_tax_status is null;

alter table public.brew_batches
  drop constraint if exists brew_batches_purchase_tax_status_check;
alter table public.brew_batches
  add constraint brew_batches_purchase_tax_status_check check (
    (source = 'purchased' and purchase_tax_status in ('in_bond', 'tax_paid'))
    or (source <> 'purchased' and purchase_tax_status is null)
  );

comment on column public.brew_batches.purchase_tax_status is
  'Purchased batches only (null on a brewed batch). in_bond = received from another brewery with the excise unpaid; we owe it when the beer leaves, so its shipments are taxable removals like house beer. tax_paid = the producer already paid; its shipments carry no excise and stay off the returns. Defaults to in_bond.';

comment on column public.brew_batches.source is
  'brewed = made here (volume derived from turns). purchased = beer bought from another brewery: a placeholder that only exists so cold_storage_inventory has a batch to hang the lot on. volume_bbl 0, turns 0. Whether its shipments carry excise is purchase_tax_status.';

-- One placeholder per recipe per tax status.
create unique index if not exists brew_batches_purchased_recipe_tax_status_key
  on public.brew_batches(recipe_id, purchase_tax_status) where source = 'purchased';

-- The derive trigger already owns a purchased batch's volume; it owns the
-- default too, so an insert that says nothing lands in bond.
create or replace function public.brew_batches_derive_volume()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.source = 'purchased' then
    new.volume_bbl := 0;
    new.turns := 0;
    new.turns_completed := 0;
    new.purchase_tax_status := coalesce(new.purchase_tax_status, 'in_bond');
  else
    new.purchase_tax_status := null;
    if new.converted_from_batch_id is null then
      new.volume_bbl := 20 * greatest(coalesce(new.turns, 1), 1);
    end if;
  end if;
  return new;
end;
$$;

-- ── 2. The stamp follows the tax status, not the source ────────────────────
create or replace function public.export_transactions_stamp_tax_paid_purchase()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.batch_id is null then
    new.is_tax_paid_purchase := false;
  else
    select (b.source = 'purchased' and b.purchase_tax_status = 'tax_paid')
      into new.is_tax_paid_purchase
      from public.brew_batches b where b.id = new.batch_id;
    new.is_tax_paid_purchase := coalesce(new.is_tax_paid_purchase, false);
  end if;
  return new;
end;
$$;

comment on column public.export_transactions.is_tax_paid_purchase is
  'The batch this row drew from is a purchased placeholder bought TAX-PAID (brew_batches.purchase_tax_status = tax_paid). The producer paid the excise, so this row is NOT a removal on the TTB or NC DOR return and carries no excise. A row drawn from an in-bond purchased batch is false: it is taxable. Set by trigger. The one exception is history: rows already on a sent invoice, or inside an already-filed excise period, when in-bond was introduced (20261229090000) keep true.';

-- ── 3. Revise the shipments already drawn from purchased batches ───────────
-- Same arithmetic as computeExciseTaxBreakdown: every active excise rate, the
-- per-gallon one over 31 gal/bbl, each line snapped to whole cents. The lines
-- go in first, while the rows are still stamped, so the stamp is what selects
-- them; then one update clears it and writes the total.
--
-- A row on a SENT invoice is left exactly as it is. "Sent" is any invoice past
-- draft (open / partial / paid / voided): a draft has been issued but nobody
-- outside has seen it, so its rows are revised like an uninvoiced one. A row
-- left alone keeps is_tax_paid_purchase = true even though its batch is now in
-- bond — that is the record that it was sold, and invoiced, with no excise.
--
-- A row inside a period whose excise return is already FILED is left alone
-- too, for the same reason: a filed return must keep tying to its rows. The
-- window is the one both returns read — [period_start 00:00Z, day after
-- period_end 00:00Z) on created_at. One stamp serves both returns, so a row a
-- filed NC month covers also stays off the still-open TTB quarter.
insert into public.export_transaction_taxes
  (export_transaction_id, excise_tax_rate_id, tax_name, unit, rate_usd, amount_usd)
select e.id,
       t.id,
       t.name,
       case t.basis when 'per_bbl' then 'bbl' else 'gallon' end,
       t.rate,
       round((t.rate * case t.basis when 'per_bbl' then e.volume_bbl else e.volume_bbl * 31 end)::numeric, 2)
  from public.export_transactions e
  join public.brew_batches b on b.id = e.batch_id
 cross join public.tax_rates t
 where e.is_tax_paid_purchase
   and b.source = 'purchased'
   and b.purchase_tax_status = 'in_bond'
   and t.category = 'excise'
   and t.is_active
   and not exists (
     select 1 from public.invoices i where i.id = e.invoice_id and i.status <> 'draft'
   )
   and not exists (
     select 1 from public.tax_tasks k
      where k.filing_key in ('nc_dor_beer_excise', 'ttb_beer_excise')
        and k.status = 'completed'
        and e.created_at >= (k.period_start::timestamp at time zone 'UTC')
        and e.created_at <  ((k.period_end + 1)::timestamp at time zone 'UTC')
   )
   and not exists (
     select 1 from public.export_transaction_taxes x where x.export_transaction_id = e.id
   );

update public.export_transactions e
   set is_tax_paid_purchase = false,
       total_excise_tax_usd = coalesce(
         (select sum(x.amount_usd) from public.export_transaction_taxes x where x.export_transaction_id = e.id), 0)
  from public.brew_batches b
 where b.id = e.batch_id
   and e.is_tax_paid_purchase
   and b.source = 'purchased'
   and b.purchase_tax_status = 'in_bond'
   and not exists (
     select 1 from public.invoices i where i.id = e.invoice_id and i.status <> 'draft'
   )
   and not exists (
     select 1 from public.tax_tasks k
      where k.filing_key in ('nc_dor_beer_excise', 'ttb_beer_excise')
        and k.status = 'completed'
        and e.created_at >= (k.period_start::timestamp at time zone 'UTC')
        and e.created_at <  ((k.period_end + 1)::timestamp at time zone 'UTC')
   );
