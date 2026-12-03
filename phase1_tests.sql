-- ============================================================
-- YOG AI - Phase 1 automated database tests (custom_routines)
-- Run in Supabase SQL Editor AFTER phase1_custom_routines.sql.
--
-- Creates two throw-away users (A and B) and checks the 3-routine limit,
-- row-level security, grants and validation. The block ends by raising an error
-- on purpose, which ROLLS BACK everything, so no test data is ever left behind.
--
--   Result "ALL 14 CHECKS PASSED (rolled back)"  -> success
--   Result "FAIL: ..."                          -> that check failed; send me the text
-- (Any other error, e.g. while inserting into auth.users, means the test could
--  not run - it does not mean your policies are wrong. Send me the message.)
-- ============================================================
do $$
declare
  a uuid := gen_random_uuid();
  b uuid := gen_random_uuid();
  ra uuid;      -- one of A's routine ids
  n int;
  failed boolean; c text; m text;
begin
  insert into auth.users (id, aud, role, email) values
    (a, 'authenticated', 'authenticated', 'rt-a-' || a || '@test.invalid'),
    (b, 'authenticated', 'authenticated', 'rt-b-' || b || '@test.invalid');

  ------------------------------------------------------------ as user A
  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
  set local role authenticated;

  insert into public.custom_routines(name, steps) values ('R1', '["Tadasana"]');
  insert into public.custom_routines(name, steps) values ('R2', '["Tadasana"]');
  insert into public.custom_routines(name, steps) values ('R3', '["Tadasana"]');
  select id into ra from public.custom_routines where name = 'R1';
  select count(*) into n from public.custom_routines;
  if n <> 3 then raise exception 'FAIL 1: A should have 3 routines, has %', n; end if;

  begin  -- 2: 4th routine is rejected by the database
    insert into public.custom_routines(name, steps) values ('R4', '["Tadasana"]');
    failed := false;
  exception when others then failed := true; c := sqlstate; m := sqlerrm; end;
  if not failed or m <> 'ROUTINE_LIMIT_REACHED' then raise exception 'FAIL 2: 4th routine was not blocked by the limit (%)', coalesce(m,'no error'); end if;

  delete from public.custom_routines where name = 'R3';                    -- A now has 2
  begin  -- 3: a multi-row insert cannot sneak past the limit either
    insert into public.custom_routines(name, steps) values ('R3', '["Tadasana"]'), ('R4', '["Tadasana"]');
    failed := false;
  exception when others then failed := true; m := sqlerrm; end;
  if not failed then raise exception 'FAIL 3: multi-row insert exceeded the limit'; end if;
  select count(*) into n from public.custom_routines;
  if n <> 2 then raise exception 'FAIL 3b: expected 2 rows after rolled-back multi-row insert, found %', n; end if;
  insert into public.custom_routines(name, steps) values ('R3', '["Tadasana"]');   -- back to 3

  begin  -- 4: duplicate name (case-insensitive) rejected
    update public.custom_routines set name = 'r2' where name = 'R1';
    failed := false;
  exception when others then failed := true; c := sqlstate; end;
  if not failed or c <> '23505' then raise exception 'FAIL 4: duplicate name allowed (state %)', coalesce(c,'none'); end if;

  delete from public.custom_routines where name = 'R3';                    -- A back to 2 (so limit is not what fails below)
  begin  -- 5: validation: empty steps
    insert into public.custom_routines(name, steps) values ('Bad', '[]');
    failed := false;
  exception when others then failed := true; c := sqlstate; end;
  if not failed or c <> '23514' then raise exception 'FAIL 5: empty steps allowed'; end if;

  begin  -- 6: validation: blank name
    insert into public.custom_routines(name, steps) values ('   ', '["Tadasana"]');
    failed := false;
  exception when others then failed := true; c := sqlstate; end;
  if not failed or c <> '23514' then raise exception 'FAIL 6: blank name allowed'; end if;

  begin  -- 7: A cannot hand a routine to another user (column privilege)
    update public.custom_routines set user_id = b where id = ra;
    failed := false;
  exception when others then failed := true; c := sqlstate; end;
  if not failed or c <> '42501' then raise exception 'FAIL 7: user_id was changeable (state %)', coalesce(c,'none'); end if;

  update public.custom_routines set name = 'Renamed' where id = ra;       -- 8: rename works
  get diagnostics n = row_count;
  if n <> 1 then raise exception 'FAIL 8: rename did not update 1 row (%)', n; end if;

  ------------------------------------------------------------ as user B
  reset role;
  perform set_config('request.jwt.claims', json_build_object('sub', b, 'role', 'authenticated')::text, true);
  set local role authenticated;

  select count(*) into n from public.custom_routines;                      -- 9: B sees nothing of A's
  if n <> 0 then raise exception 'FAIL 9: B can see % of A''s routines', n; end if;

  update public.custom_routines set name = 'hacked' where id = ra;         -- 10: B cannot edit A's row
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'FAIL 10: B modified A''s routine'; end if;

  delete from public.custom_routines where id = ra;                        -- 11: B cannot delete A's row
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'FAIL 11: B deleted A''s routine'; end if;

  begin  -- 12: B cannot create a routine owned by A
    insert into public.custom_routines(user_id, name, steps) values (a, 'Fake', '["Tadasana"]');
    failed := false;
  exception when others then failed := true; c := sqlstate; end;
  if not failed or c <> '42501' then raise exception 'FAIL 12: B inserted a row owned by A (state %)', coalesce(c,'none'); end if;

  insert into public.custom_routines(name, steps) values ('B1', '["Tadasana"]');
  insert into public.custom_routines(name, steps) values ('B2', '["Tadasana"]');
  insert into public.custom_routines(name, steps) values ('B3', '["Tadasana"]');   -- 13: B has own separate quota
  begin
    insert into public.custom_routines(name, steps) values ('B4', '["Tadasana"]');
    failed := false;
  exception when others then failed := true; m := sqlerrm; end;
  if not failed or m <> 'ROUTINE_LIMIT_REACHED' then raise exception 'FAIL 13: B''s limit not enforced'; end if;

  ------------------------------------------------------------ as logged-out visitor
  reset role;
  set local role anon;
  begin  -- 14: anon has no access at all
    perform 1 from public.custom_routines;
    failed := false;
  exception when others then failed := true; c := sqlstate; end;
  if not failed or c <> '42501' then raise exception 'FAIL 14: anon can read custom_routines'; end if;

  reset role;
  raise exception 'ALL 14 CHECKS PASSED (rolled back)';
end $$;
