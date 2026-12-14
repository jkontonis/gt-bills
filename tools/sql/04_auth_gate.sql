-- The sign-in allow-list. Supabase creates a row in auth.users the first time someone signs in; the triggers refuse
-- anyone who is not on the staff list and link the rest to their staff record. The inserts are made as
-- supabase_auth_admin, the role Supabase's sign-in service uses, which cannot see the public schema at all.
begin;

insert into public.staff (email, full_name, role) values
  ('Owner@GT.test ', 'Olive Owner', 'admin'),
  ('packer@gt.test', 'Pat Packer', 'user'),
  ('left@gt.test', 'Lee Left', 'user');
update public.staff set active = false where email = 'left@gt.test';

do $$
declare
  v_user uuid;
begin
  perform gt_test.same((select email from public.staff where full_name = 'Olive Owner'), 'owner@gt.test', 'a staff email is stored trimmed and in lower case');

  set local role supabase_auth_admin;
  perform gt_test.same(gt_test.state_of('select 1 from public.staff'), '42501', 'the sign-in service itself cannot read the staff list');

  -- not on the list
  perform gt_test.same(gt_test.state_of($q$insert into auth.users (email) values ('stranger@example.com')$q$), 'P0001', 'sign-up is refused for an email that is not on the staff list');
  perform gt_test.same(gt_test.message_of($q$insert into auth.users (email) values ('stranger@example.com')$q$),
                       'This email address is not on the G&T staff list.', 'the refusal says why in plain words');
  perform gt_test.same(gt_test.state_of($q$insert into auth.users (email) values (null)$q$), 'P0001', 'sign-up with no email is refused');
  -- on the list but inactive
  perform gt_test.same(gt_test.state_of($q$insert into auth.users (email) values ('left@gt.test')$q$), 'P0001', 'sign-up is refused for an inactive staff member');

  -- on the list: let in and linked, however the email is capitalised
  perform gt_test.same(gt_test.state_of($q$insert into auth.users (email) values ('Packer@GT.test')$q$), '00000', 'sign-up works for an email on the staff list');
  reset role;

  select id into v_user from auth.users where email = 'Packer@GT.test';
  perform gt_test.same((select user_id from public.staff where email = 'packer@gt.test'), v_user, 'the new sign-in is linked to the staff record');
  perform gt_test.same((select count(*) from auth.users), 1::bigint, 'none of the refused sign-ups left a user behind');

  -- signed in as that person: they are staff, and see their own record
  perform gt_test.act_as('authenticated', v_user);
  perform gt_test.ok(public.is_staff() and not public.is_admin(), 'the linked user is staff');
  perform gt_test.same(gt_test.rows($q$select 1 from public.staff where user_id = auth.uid()$q$), 1::bigint, 'the linked user can read their own staff record');
  perform gt_test.act_as_owner();

  -- made inactive later: straight away they are not staff any more
  update public.staff set active = false where email = 'packer@gt.test';
  perform gt_test.act_as('authenticated', v_user);
  perform gt_test.ok(not public.is_staff(), 'a staff member made inactive stops being staff at once');
  perform gt_test.same(gt_test.rows('select 1 from public.staff'), 0::bigint, 'and can no longer read the staff list');
  perform gt_test.act_as_owner();
end $$;

-- A staff row added for someone who already has a sign-in (the owner, set up before the staff list) is linked on insert.
do $$
declare
  v_user uuid := gen_random_uuid();
begin
  -- the owner signed in while on the list, was removed, and is added back
  set local role supabase_auth_admin;
  insert into auth.users (id, email) values (v_user, 'owner@gt.test');
  reset role;
  perform gt_test.same((select user_id from public.staff where email = 'owner@gt.test'), v_user, 'the owner''s sign-in is linked');
  delete from public.staff where email = 'owner@gt.test';
  insert into public.staff (email, full_name, role) values ('OWNER@gt.test', 'Olive Owner', 'admin');
  perform gt_test.same((select user_id from public.staff where email = 'owner@gt.test'), v_user, 'a staff row added for an existing sign-in is linked to it');

  -- two staff rows can never share one sign-in or one email
  perform gt_test.same(gt_test.state_of($q$insert into public.staff (email, full_name) values ('owner@gt.test', 'Another Owner')$q$), '23505', 'the same email cannot be on the staff list twice');

  -- deleting the sign-in does not delete the staff record
  delete from auth.users where id = v_user;
  perform gt_test.ok((select user_id is null from public.staff where email = 'owner@gt.test'), 'deleting a sign-in unlinks the staff record and keeps it');
end $$;

rollback;
