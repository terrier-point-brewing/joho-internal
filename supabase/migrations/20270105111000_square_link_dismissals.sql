-- "Not a beer link": Square items in a beer category that are deliberately
-- linked to no beer (a flight, a sampler). The link check lists every such item
-- as "worth a look"; a row here says someone looked, so it stops being listed.
--
-- Keyed by the Square item, not a recipe: there is no beer on the other side.
-- Nothing reads this but the link check, so no sale, count or mapping changes.

create table if not exists public.square_link_dismissals (
  square_item_id text primary key,
  dismissed_by   uuid references auth.users(id) on delete set null,
  dismissed_at   timestamptz not null default now()
);

create index if not exists square_link_dismissals_dismissed_by_idx
  on public.square_link_dismissals (dismissed_by);

-- Server-only. The routes check the catalog permission and then use the service
-- client, which bypasses RLS; no policy means no other role can read or write.
alter table public.square_link_dismissals enable row level security;
revoke all on public.square_link_dismissals from anon, authenticated;
