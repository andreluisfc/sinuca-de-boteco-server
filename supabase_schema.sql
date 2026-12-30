-- Sinuca de Boteco - Supabase Free (Postgres) Secure Schema
-- Access model:
--   * Godot Web NEVER talks to Supabase and NEVER holds any Supabase key.
--   * Only the Render Node.js server uses SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY.
--   * RLS is ENABLED with ZERO public policies, blocking all anon/authenticated access.

create table if not exists public.profiles (
  id text primary key,
  display_name text not null default 'Jogador',
  tag text not null,
  rev integer not null default 1,
  chips integer not null default 100 check (chips >= 0 and chips <= 999999),
  wins integer not null default 0 check (wins >= 0),
  losses integer not null default 0 check (losses >= 0),
  streak integer not null default 0 check (streak >= 0),
  best_streak integer not null default 0 check (best_streak >= 0),
  unlocked_felts text[] not null default array['verde'],
  unlocked_cues text[] not null default array['classico'],
  unlocked_avatars text[] not null default array['osmar', 'edigar'],
  felt text not null default 'verde',
  cue text not null default 'classico',
  avatar text not null default 'osmar',
  daily_day text not null default '',
  rescue_ts bigint not null default 0,
  tutorial_seen boolean not null default false,
  last_name_change_at timestamptz null,
  updated_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

create table if not exists public.matches (
  id text primary key,
  room_code text not null,
  mode text not null default 'pvp',
  winner_id text references public.profiles(id) on delete set null,
  loser_id text references public.profiles(id) on delete set null,
  bet integer not null default 0,
  shots_count integer not null default 0,
  skills_count integer not null default 0,
  created_at timestamptz not null default now()
);

alter table public.profiles enable row level security;
alter table public.matches enable row level security;

-- Intentionally NO anon/authenticated policies and explicit revokes:
-- Every read/write goes strictly through the Render backend service_role key.
revoke all on table public.profiles from public, anon, authenticated;
revoke all on table public.matches from public, anon, authenticated;
grant select, insert, update, delete on table public.profiles to service_role;
grant select, insert, update, delete on table public.matches to service_role;

create or replace view public.leaderboard_top
with (security_invoker = true) as
select
  id,
  display_name,
  tag,
  avatar,
  wins,
  losses,
  best_streak,
  chips
from public.profiles
where (wins + losses) > 0
order by wins desc, best_streak desc, chips desc
limit 50;

revoke all on table public.leaderboard_top from public, anon, authenticated;
grant select on table public.leaderboard_top to service_role;

create index if not exists idx_profiles_leaderboard
  on public.profiles (wins desc, best_streak desc, chips desc);
