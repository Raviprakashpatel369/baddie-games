-- Baddie Games: isolated room & heartbeat storage + atomic single-round-trip RPCs.
-- Run once in the Supabase dashboard -> SQL Editor (applied via Supabase migrations on linked project).
--
-- Architecture:
--   1. `public.baddie_rooms` stores each active room's authoritative game snapshot (`data` jsonb),
--      structured metadata (`phase`, `game_key`, `host_id`, `player_count`, `next_deadline_ms`),
--      optimistic concurrency counter (`version`), and automatic expiry (`expires_at`).
--   2. `public.baddie_room_heartbeats` decouples 4-5s presence pings from `baddie_rooms.data`
--      and `baddie_rooms.version`, eliminating JSONB write amplification and preventing background
--      sync polls from causing compare-and-swap (CAS) version conflicts with real player moves.
--   3. Atomic RPCs (`baddie_room_create`, `baddie_room_get`, `baddie_room_save`) collapse
--      multi-query round-trips into a single HTTP call while verifying player secrets server-side.

create table if not exists public.baddie_rooms (
  code              text        primary key,
  phase             text        not null default 'lobby',
  game_key          text        not null default 'flip7',
  host_id           text,
  player_count      smallint    not null default 0,
  data              jsonb       not null,
  version           integer     not null default 1,
  next_deadline_ms  bigint,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  expires_at        timestamptz not null default (now() + interval '30 minutes')
);

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'baddie_rooms_code_chk'
      and conrelid = 'public.baddie_rooms'::regclass
  ) then
    alter table public.baddie_rooms
      add constraint baddie_rooms_code_chk check (code ~ '^[A-Z]{4}$');
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'baddie_rooms_phase_chk'
      and conrelid = 'public.baddie_rooms'::regclass
  ) then
    alter table public.baddie_rooms
      add constraint baddie_rooms_phase_chk check (phase in ('lobby', 'playing'));
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'baddie_rooms_player_count_chk'
      and conrelid = 'public.baddie_rooms'::regclass
  ) then
    alter table public.baddie_rooms
      add constraint baddie_rooms_player_count_chk check (player_count between 0 and 12);
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'baddie_rooms_version_chk'
      and conrelid = 'public.baddie_rooms'::regclass
  ) then
    alter table public.baddie_rooms
      add constraint baddie_rooms_version_chk check (version >= 1);
  end if;
end $$;

create index if not exists baddie_rooms_expires_at_idx
  on public.baddie_rooms (expires_at);

create table if not exists public.baddie_room_heartbeats (
  room_code     text        not null references public.baddie_rooms(code) on delete cascade,
  player_id     text        not null,
  last_seen_ms  bigint      not null,
  updated_at    timestamptz not null default now(),
  primary key (room_code, player_id)
);

-- Lock down both tables: room data holds hidden cards, secret characters, and player session secrets.
-- Only the server-side service key (used by Vercel Functions) can touch them.
alter table public.baddie_rooms enable row level security;
alter table public.baddie_room_heartbeats enable row level security;

revoke all on table public.baddie_rooms from public, anon, authenticated;
revoke all on table public.baddie_room_heartbeats from public, anon, authenticated;
grant select, insert, update, delete on table public.baddie_rooms to service_role;
grant select, insert, update, delete on table public.baddie_room_heartbeats to service_role;

create or replace function public.baddie_room_create(
  p_code             text,
  p_data             jsonb,
  p_phase            text default 'lobby',
  p_game_key         text default 'flip7',
  p_host_id          text default null,
  p_player_count     smallint default 1,
  p_next_deadline_ms bigint default null,
  p_ttl_ms           integer default 1800000
)
returns boolean
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_ttl interval := greatest(coalesce(p_ttl_ms, 1800000), 1000) * interval '1 millisecond';
  v_players jsonb := case when jsonb_typeof(p_data->'players') = 'array' then p_data->'players' else '[]'::jsonb end;
begin
  insert into public.baddie_rooms as r (
    code, phase, game_key, host_id, player_count, data, version, next_deadline_ms, created_at, updated_at, expires_at
  )
  values (
    p_code,
    coalesce(p_phase, 'lobby'),
    coalesce(p_game_key, 'flip7'),
    p_host_id,
    coalesce(p_player_count, jsonb_array_length(v_players)::smallint),
    p_data,
    1,
    p_next_deadline_ms,
    now(),
    now(),
    now() + v_ttl
  )
  on conflict (code) do update
     set phase            = excluded.phase,
         game_key         = excluded.game_key,
         host_id          = excluded.host_id,
         player_count     = excluded.player_count,
         data             = excluded.data,
         version          = 1,
         next_deadline_ms = excluded.next_deadline_ms,
         created_at       = now(),
         updated_at       = now(),
         expires_at       = now() + v_ttl
   where r.expires_at <= now();

  if not found then
    return false;
  end if;

  insert into public.baddie_room_heartbeats as h (room_code, player_id, last_seen_ms, updated_at)
  select p_code,
         elem->>'id',
         coalesce((elem->>'lastSeen')::bigint, 0),
         now()
    from jsonb_array_elements(v_players) as elem
   where elem ? 'id'
  on conflict (room_code, player_id) do update
     set last_seen_ms = excluded.last_seen_ms,
         updated_at   = now();

  return true;
end;
$$;

create or replace function public.baddie_room_get(
  p_code   text,
  p_secret text default null,
  p_now_ms bigint default null,
  p_ttl_ms integer default 1800000
)
returns jsonb
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_room public.baddie_rooms%rowtype;
  v_players jsonb;
  v_pid text;
  v_ttl interval := greatest(coalesce(p_ttl_ms, 1800000), 1000) * interval '1 millisecond';
  v_hb jsonb;
begin
  select *
    into v_room
    from public.baddie_rooms
   where code = p_code
     and expires_at > now();

  if not found then
    return null;
  end if;

  v_players := case when jsonb_typeof(v_room.data->'players') = 'array' then v_room.data->'players' else '[]'::jsonb end;

  if p_secret is not null and p_secret <> '' and p_now_ms is not null and p_now_ms > 0 then
    select elem->>'id'
      into v_pid
      from jsonb_array_elements(v_players) as elem
     where elem->>'secret' = p_secret
       and coalesce((elem->>'lastSeen')::bigint, 0) > 0
     limit 1;

    if v_pid is not null then
      insert into public.baddie_room_heartbeats as h (room_code, player_id, last_seen_ms, updated_at)
      values (p_code, v_pid, p_now_ms, now())
      on conflict (room_code, player_id) do update
         set last_seen_ms = greatest(h.last_seen_ms, excluded.last_seen_ms),
             updated_at   = now()
       where excluded.last_seen_ms > h.last_seen_ms;

      if v_room.expires_at < now() + (v_ttl * 0.75) then
        update public.baddie_rooms
           set expires_at = now() + v_ttl
         where code = p_code;
      end if;
    end if;
  end if;

  select coalesce(jsonb_object_agg(h.player_id, h.last_seen_ms), '{}'::jsonb)
    into v_hb
    from public.baddie_room_heartbeats h
   where h.room_code = p_code
     and h.last_seen_ms > 0
     and exists (
       select 1
         from jsonb_array_elements(v_players) as elem
        where elem->>'id' = h.player_id
          and coalesce((elem->>'lastSeen')::bigint, 0) > 0
     );

  return jsonb_build_object(
    'data', v_room.data,
    'version', v_room.version,
    'heartbeats', v_hb
  );
end;
$$;

create or replace function public.baddie_room_save(
  p_code             text,
  p_data             jsonb,
  p_expected_version integer,
  p_phase            text default 'lobby',
  p_game_key         text default 'flip7',
  p_host_id          text default null,
  p_player_count     smallint default 0,
  p_next_deadline_ms bigint default null,
  p_ttl_ms           integer default 1800000
)
returns boolean
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_ttl interval := greatest(coalesce(p_ttl_ms, 1800000), 1000) * interval '1 millisecond';
  v_players jsonb := case when jsonb_typeof(p_data->'players') = 'array' then p_data->'players' else '[]'::jsonb end;
begin
  update public.baddie_rooms
     set data             = p_data,
         phase            = coalesce(p_phase, phase),
         game_key         = coalesce(p_game_key, game_key),
         host_id          = p_host_id,
         player_count     = coalesce(p_player_count, jsonb_array_length(v_players)::smallint),
         next_deadline_ms = p_next_deadline_ms,
         version          = p_expected_version + 1,
         updated_at       = now(),
         expires_at       = now() + v_ttl
   where code = p_code
     and version = p_expected_version;

  if not found then
    return false;
  end if;

  update public.baddie_room_heartbeats h
     set last_seen_ms = 0,
         updated_at   = now()
   where h.room_code = p_code
     and h.last_seen_ms > 0
     and not exists (
       select 1
         from jsonb_array_elements(v_players) as elem
        where elem->>'id' = h.player_id
          and coalesce((elem->>'lastSeen')::bigint, 0) > 0
     );

  insert into public.baddie_room_heartbeats as h (room_code, player_id, last_seen_ms, updated_at)
  select p_code,
         elem->>'id',
         (elem->>'lastSeen')::bigint,
         now()
    from jsonb_array_elements(v_players) as elem
   where elem ? 'id'
     and coalesce((elem->>'lastSeen')::bigint, 0) > 0
  on conflict (room_code, player_id) do update
     set last_seen_ms = greatest(h.last_seen_ms, excluded.last_seen_ms),
         updated_at   = now()
   where excluded.last_seen_ms > h.last_seen_ms;

  return true;
end;
$$;

revoke all on function public.baddie_room_create(text, jsonb, text, text, text, smallint, bigint, integer) from public, anon, authenticated;
revoke all on function public.baddie_room_get(text, text, bigint, integer) from public, anon, authenticated;
revoke all on function public.baddie_room_save(text, jsonb, integer, text, text, text, smallint, bigint, integer) from public, anon, authenticated;

grant execute on function public.baddie_room_create(text, jsonb, text, text, text, smallint, bigint, integer) to service_role;
grant execute on function public.baddie_room_get(text, text, bigint, integer) to service_role;
grant execute on function public.baddie_room_save(text, jsonb, integer, text, text, text, smallint, bigint, integer) to service_role;
