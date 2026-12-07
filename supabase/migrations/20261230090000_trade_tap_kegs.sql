-- Trade taps: two kegs already pouring change places (or one moves to an empty tap).
--
-- Neither existing path can express this. A queued swap waits for a Draft Restock
-- ring and then books a fresh keg out of cold storage and writes the outgoing
-- remainder off as loss — two phantom kegs and two false losses for a keg that
-- only moved down the bar. Editing tap setup moves the beer but leaves
-- `last_restock_at` behind, and that timestamp is the anchor every pour since
-- "this keg went on" is measured from: a keg measured from the OTHER keg's ring
-- reads as over-poured, and the next ring books a "missed restock" nobody tapped.
--
-- So what describes the KEG moves together — beer, keg size, the ring that booked
-- it, and its label — and what describes the TAP stays: the tap number and its
-- Square Draft Restock line. Nothing is booked, because nothing left cold storage.
--
-- One statement swaps both rows, so no reader ever sees a beer on two taps or on
-- none. Refused while either tap has a queued swap: that note froze the tap's
-- outgoing side when it was queued, and trading underneath it would have the ring
-- write off a keg that is no longer there.
create or replace function public.trade_tap_kegs(p_tap_a int, p_tap_b int)
returns void
language plpgsql
set search_path to 'public'
as $$
declare
  v_found  int;
  v_beers  int;
  v_queued int;
begin
  if p_tap_a is null or p_tap_b is null or p_tap_a = p_tap_b then
    raise exception 'Pick two different taps to trade.' using errcode = 'P0001';
  end if;

  -- Lock both rows, lowest tap first, so two trades can never deadlock.
  select count(*), count(recipe_id) into v_found, v_beers
  from (
    select recipe_id from public.tap_assignments
    where tap_number in (p_tap_a, p_tap_b)
    order by tap_number
    for update
  ) locked;

  if v_found <> 2 then
    raise exception 'Both taps have to be set up before they can trade.' using errcode = 'P0001';
  end if;
  if v_beers = 0 then
    raise exception 'Both taps are empty — there is no keg to move.' using errcode = 'P0001';
  end if;

  select min(tap_number) into v_queued
  from public.tap_swap_transitions
  where tap_number in (p_tap_a, p_tap_b) and consumed_source_ref is null;
  if v_queued is not null then
    raise exception 'Tap % has a queued change. Cancel it or ring it in first.', v_queued
      using errcode = 'P0001';
  end if;

  update public.tap_assignments t
  set recipe_id         = o.recipe_id,
      swap_variation_id = o.swap_variation_id,
      last_restock_at   = o.last_restock_at,
      label             = o.label
  from public.tap_assignments o
  where t.tap_number in (p_tap_a, p_tap_b)
    and o.tap_number in (p_tap_a, p_tap_b)
    and o.tap_number <> t.tap_number;
end;
$$;

comment on function public.trade_tap_kegs(int, int) is
  'Two pouring kegs change taps (or one moves to an empty tap). Swaps recipe_id, swap_variation_id, last_restock_at and label between the two tap_assignments rows in one statement; restock_variation_id stays with the tap. Books nothing. Refused while either tap has a pending tap_swap_transitions row.';
