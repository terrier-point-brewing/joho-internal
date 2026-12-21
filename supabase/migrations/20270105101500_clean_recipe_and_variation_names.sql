-- New beer -> Square, step 2 (part 1 of 2): clean the names that were typed.
--
-- Safe to apply before the code deploys: it only tidies existing rows and makes
-- one function sturdier. The constraints that keep the names clean are in
-- 20270105101600, which goes on AFTER the deploy, because the routes that
-- normalise a name on the way in must be live before the database starts
-- refusing an untidy one.
--
-- 1. reverse_shipment found the packaging variation to restock by matching the
--    shipment's name SNAPSHOT (export_transactions.variant_label) against the
--    variation's CURRENT name. Renaming a variation — which the edit form has
--    always allowed — therefore left any not-yet-invoiced shipment of it
--    un-reversible: the units came back with a "restock by hand" warning. Every
--    export_transactions row carries variation_id (0 of 1,413 null on
--    2026-12-21), so use it, and keep the name match only as the fallback for a
--    row that has none. This is what makes the renames below safe; none of the
--    six variations had an open shipment on that date either way.
do $$
declare
  v_def text := pg_get_functiondef('public.reverse_shipment(uuid, text, text)'::regprocedure);
  v_old text := E'    v_variation_id := null;\n    if v_tx.recipe_id is not null and v_tx.variant_label is not null then';
  v_new text := E'    v_variation_id := v_tx.variation_id;\n    if v_variation_id is null and v_tx.recipe_id is not null and v_tx.variant_label is not null then';
begin
  if position(v_new in v_def) > 0 then
    return; -- already applied
  end if;
  if position(v_old in v_def) = 0 then
    raise exception 'reverse_shipment no longer contains the variation lookup this migration rewrites; re-read it before changing it';
  end if;
  execute replace(v_def, v_old, v_new);
end $$;

-- 2. Recipe names and styles: trim, and collapse runs of whitespace.
--    "Oktoberfest " -> "Oktoberfest". The recipes_rename_mirrors_to_batches
--    trigger carries the new name onto its batches.
update public.recipes
set beer_name = btrim(regexp_replace(beer_name, '\s+', ' ', 'g'))
where beer_name <> btrim(regexp_replace(beer_name, '\s+', ' ', 'g'));

update public.recipes
set style = nullif(btrim(regexp_replace(style, '\s+', ' ', 'g')), '')
where style is not null
  and style <> btrim(regexp_replace(style, '\s+', ' ', 'g'));

-- 3. The six hand-edited variation names, set to what the derived name is for
--    the same container, label and format. Display text only: shipments, cold
--    storage, Square links and excise all key on the variation's id. Each
--    update names the old value, so a row someone has since renamed is skipped.
update public.packaging_variations set name = 'CBC Carolina Pale Ale - 16oz Labeled Can'
where id = '1e3db6e0-f4a0-41d7-b814-abe771324dd6' and name = 'CBC Carolina Pale Ale  - 16oz Labeled Can';

update public.packaging_variations set name = 'CBC Shadow Forge - 16oz Labeled Can 4-Pack'
where id = 'c92ecdfb-0615-4eb2-a8ae-b3d622bb6f7e' and name = 'CBC Shadow Forge - 16 oz Labeled Can 4-Pack';

update public.packaging_variations set name = 'CBC Shadow Forge - 16oz Labeled Can Case'
where id = '6b1304e1-8f64-48eb-ac54-a9e47f4787f4' and name = 'CBC Shadow Forge - 16 oz Labeled Can Case';

update public.packaging_variations set name = 'Fortnight Porter - 16oz Labeled Can'
where id = '47f82aba-a6cc-46fa-a38e-0225659fd1a6' and name = 'Fortnight Porter Can - 16oz Labeled Can';

update public.packaging_variations set name = 'Fortnight Porter - 16oz Labeled Can 4-Pack'
where id = 'a9e040f7-85ab-426c-be6d-5ea72866731c' and name = 'Fortnight Porter - 16 oz Labeled Can - 16oz Labeled Can 4-Pack';

update public.packaging_variations set name = 'Fortnight Porter - 16oz Labeled Can Case'
where id = 'dac74bcc-cdb7-433f-b9b3-de7db8dae534' and name = 'Fortnight Porter - 16 oz Labeled Can - 16oz Labeled Can Case';

-- Anything else carrying stray whitespace (none on 2026-12-21).
update public.packaging_variations
set name = btrim(regexp_replace(name, '\s+', ' ', 'g'))
where name <> btrim(regexp_replace(name, '\s+', ' ', 'g'));
