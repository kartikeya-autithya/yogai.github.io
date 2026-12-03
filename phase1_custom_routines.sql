-- ============================================================
-- YOG AI - Phase 1: custom_routines
-- Run once in Supabase Dashboard > SQL Editor (project xgwmqzpozhstdciuzzoi).
-- Safe to re-run: uses IF NOT EXISTS / CREATE OR REPLACE / DROP POLICY IF EXISTS.
-- ============================================================

create table if not exists public.custom_routines (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name       text not null,
  steps      jsonb not null,           -- ordered array of pose/exercise names
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint custom_routines_name_len  check (char_length(btrim(name)) between 1 and 60),
  constraint custom_routines_steps_arr check (jsonb_typeof(steps) = 'array'
                                              and jsonb_array_length(steps) between 1 and 40)
);

-- One name per user (case-insensitive).
create unique index if not exists custom_routines_user_name_uniq
  on public.custom_routines (user_id, lower(btrim(name)));
create index if not exists custom_routines_user_idx
  on public.custom_routines (user_id, created_at);

-- ---------- 3-routine limit, enforced in the database ----------
-- A per-user transaction-level advisory lock serialises concurrent inserts for the
-- same user, so two simultaneous requests cannot both see "2 rows" and both insert.
create or replace function public.enforce_custom_routine_limit()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('custom_routines:' || new.user_id::text, 0));
  if (select count(*) from public.custom_routines where user_id = new.user_id) >= 3 then
    raise exception 'ROUTINE_LIMIT_REACHED' using errcode = 'check_violation',
      hint = 'A maximum of 3 saved routines per user is allowed.';
  end if;
  return new;
end;
$$;

drop trigger if exists custom_routines_limit on public.custom_routines;
create trigger custom_routines_limit
  before insert on public.custom_routines
  for each row execute function public.enforce_custom_routine_limit();

-- ---------- updated_at maintenance + immutable ownership ----------
create or replace function public.custom_routines_before_update()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.user_id    := old.user_id;      -- ownership can never change
  new.created_at := old.created_at;
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists custom_routines_touch on public.custom_routines;
create trigger custom_routines_touch
  before update on public.custom_routines
  for each row execute function public.custom_routines_before_update();

-- ---------- Row Level Security ----------
alter table public.custom_routines enable row level security;

drop policy if exists custom_routines_select on public.custom_routines;
drop policy if exists custom_routines_insert on public.custom_routines;
drop policy if exists custom_routines_update on public.custom_routines;
drop policy if exists custom_routines_delete on public.custom_routines;

create policy custom_routines_select on public.custom_routines
  for select to authenticated using ((select auth.uid()) = user_id);
create policy custom_routines_insert on public.custom_routines
  for insert to authenticated with check ((select auth.uid()) = user_id);
create policy custom_routines_update on public.custom_routines
  for update to authenticated using ((select auth.uid()) = user_id)
                              with check ((select auth.uid()) = user_id);
create policy custom_routines_delete on public.custom_routines
  for delete to authenticated using ((select auth.uid()) = user_id);

-- ---------- Grants: least privilege ----------
revoke all on public.custom_routines from anon, authenticated;
grant select, insert, delete on public.custom_routines to authenticated;
grant update (name, steps)   on public.custom_routines to authenticated;

-- ---------- Verify ----------
-- select policyname, cmd from pg_policies where tablename = 'custom_routines' order by cmd;
-- select grantee, privilege_type from information_schema.role_table_grants
--   where table_name = 'custom_routines';
