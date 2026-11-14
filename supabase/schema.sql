-- Baddie Games: room storage. Run once in the Supabase dashboard -> SQL Editor.
--
-- One row per room. `data` holds the whole room (players, game state) as JSON; `version` is bumped on every
-- save and used for compare-and-swap so two simultaneous moves can never overwrite each other.
create table if not exists public.rooms (
  code        text primary key,
  data        jsonb       not null,
  version     integer     not null default 1,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create index if not exists rooms_updated_at_idx on public.rooms (updated_at);

-- Lock the table down. Room data contains every player's hidden cards and secrets, so the browser
-- (anon / authenticated roles) must NEVER be able to read it. With RLS on and no policies, only the
-- server-side service key (used by the Vercel function, which bypasses RLS) can touch it.
alter table public.rooms enable row level security;
revoke all on public.rooms from anon, authenticated;

-- Optional housekeeping: drop rooms nobody has touched for 6 hours.
-- (Enable the pg_cron extension first: Dashboard -> Database -> Extensions -> pg_cron.)
-- select cron.schedule(
--   'baddie-rooms-cleanup', '*/30 * * * *',
--   $$ delete from public.rooms where updated_at < now() - interval '6 hours' $$
-- );
