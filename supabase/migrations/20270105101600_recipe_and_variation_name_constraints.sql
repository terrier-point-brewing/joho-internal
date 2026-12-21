-- New beer -> Square, step 2 (part 2 of 2): keep the names clean.
--
-- APPLY AFTER THE DEPLOY of the routes that normalise names on the way in
-- (lib/production/recipeNaming.ts, lib/production/variationNaming.ts). Before
-- that, the old recipe form would turn a trailing space into a raw constraint
-- error instead of a saved recipe.
--
-- The app already cleans and de-duplicates; these are the backstop for any
-- writer that does not go through it.

alter table public.recipes
  add constraint recipes_beer_name_clean
  check (beer_name <> '' and beer_name = btrim(regexp_replace(beer_name, '\s+', ' ', 'g')));

alter table public.recipes
  add constraint recipes_style_clean
  check (style is null or (style <> '' and style = btrim(regexp_replace(style, '\s+', ' ', 'g'))));

-- One recipe per beer name, ignoring case. Every downstream name — batches,
-- Square items, invoice lines — is built from it.
create unique index recipes_beer_name_unique on public.recipes (lower(beer_name));

alter table public.packaging_variations
  add constraint packaging_variations_name_clean
  check (name <> '' and name = btrim(regexp_replace(name, '\s+', ' ', 'g')));
