-- Keep a change history for the cold room.
--
-- cold_storage_inventory holds only the quantity on hand right now, and it was
-- the one inventory shelf with no audit trail: ingredients, packaging_items and
-- batch_transfers all have one. Rebuilding finished goods for a past month end
-- therefore meant rolling today's shelf back through the movement ledgers, and
-- any hand-made correction (which leaves no ledger row) had to be found by
-- detective work. With every change recorded, a month end whose nightly
-- capture was missed can be reconstructed exactly.

drop trigger if exists audit_cold_storage_inventory on public.cold_storage_inventory;
create trigger audit_cold_storage_inventory
  after insert or update or delete on public.cold_storage_inventory
  for each row execute function public.audit_trigger_fn();
