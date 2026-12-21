-- The Square Item Mappings grid suggests a Square item for each unlinked
-- packaging. Its source handed over every mirrored variation, including the 68
-- Square has deleted and the 53 on archived items, so a suggestion could point
-- at an item nobody can sell from -- and one accepted suggestion did (Winter
-- Porter's draft link went to an archived item).
--
-- This adds one field, `is_live`, to each variation the source returns. The app
-- leaves anything not live out of its suggestions. Purely additive: the old
-- code ignores the field, and the new code treats a missing field as live, so
-- the order of deploy and migration does not matter.
--
-- Rewritten in place from the live definition, so it cannot drift from
-- whatever else has changed in the function; it refuses if the fragment it
-- expects is gone.
do $$
declare
  v_def text := pg_get_functiondef('public.square_mapping_grid_source()'::regprocedure);
  v_old text := E'        ''synced_at'', v.synced_at,\n        ''square_catalog_items''';
  v_new text := E'        ''synced_at'', v.synced_at,\n        ''is_live'', (not v.is_deleted and i.id is not null and not i.is_deleted and not i.is_archived),\n        ''square_catalog_items''';
begin
  if position('''is_live''' in v_def) > 0 then
    return; -- already applied
  end if;
  if position(v_old in v_def) = 0 then
    raise exception 'square_mapping_grid_source no longer contains the sq_vars fragment this migration extends; re-read it before changing it';
  end if;
  execute replace(v_def, v_old, v_new);
end $$;
