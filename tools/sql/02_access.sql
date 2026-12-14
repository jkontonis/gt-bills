-- Who gets in, with the schema exactly as it ships. Each block becomes one kind of visitor (the way PostgREST does
-- it: "set local role" plus the token's claims in request.jwt.claims) and tries to read, write and call functions.
begin;
select gt_test.seed();

-- ---------------------------------------------------------------------------
-- Not signed in (anon): sees nothing, changes nothing, calls nothing
-- ---------------------------------------------------------------------------
do $$
declare t text;
begin
  perform gt_test.act_as('anon');
  foreach t in array gt_test.app_tables() loop
    perform gt_test.same(gt_test.state_of(format('select * from public.%I', t)), '42501', format('anon cannot read %s', t));
    perform gt_test.same(gt_test.state_of(gt_test.insert_for(t)), '42501', format('anon cannot add to %s', t));
    perform gt_test.same(gt_test.state_of(gt_test.update_for(t)), '42501', format('anon cannot change %s', t));
    perform gt_test.same(gt_test.state_of(format('delete from public.%I', t)), '42501', format('anon cannot delete from %s', t));
  end loop;
  perform gt_test.same(gt_test.state_of($q$select public.create_bill('{"doc_type":"bill","status":"needs_review","line_mode":"summary","acknowledged_warnings":[]}'::jsonb, '[]'::jsonb)$q$), '42501', 'anon cannot call create_bill');
  perform gt_test.same(gt_test.state_of(format($q$select public.save_bill(%L, 1, '{"memo":"hello"}'::jsonb, null)$q$, gt_test.seed_bill())), '42501', 'anon cannot call save_bill');
  perform gt_test.same(gt_test.state_of(format($q$select public.get_bill(%L)$q$, gt_test.seed_bill())), '42501', 'anon cannot call get_bill');
  perform gt_test.same(gt_test.state_of($q$select public.list_bills()$q$), '42501', 'anon cannot call list_bills');
  perform gt_test.same(gt_test.state_of($q$select * from public.bill_status_counts()$q$), '42501', 'anon cannot call bill_status_counts');
  perform gt_test.same(gt_test.state_of($q$select public.find_bills_by_supplier_ref('S-1', 'INV-1001')$q$), '42501', 'anon cannot call find_bills_by_supplier_ref');
  perform gt_test.same(gt_test.state_of($q$select public.acquire_lock('reckon', 'intruder', 60)$q$), '42501', 'anon cannot call acquire_lock');
  perform gt_test.same(gt_test.state_of($q$select public.release_lock('seed-lock', 'seed-owner')$q$), '42501', 'anon cannot call release_lock');
  perform gt_test.same(gt_test.state_of($q$select public.sync_reckon_list('suppliers', '[]'::jsonb, true)$q$), '42501', 'anon cannot call sync_reckon_list');
  perform gt_test.same(gt_test.state_of($q$select public.ref_data()$q$), '42501', 'anon cannot call ref_data');
  perform gt_test.same(gt_test.state_of($q$select public.upsert_line_rule('S-1', 'x', 'account')$q$), '42501', 'anon cannot call upsert_line_rule');
  perform gt_test.same(gt_test.state_of($q$select public.upsert_alias('x', null, 'S-1')$q$), '42501', 'anon cannot call upsert_alias');
  perform gt_test.same(gt_test.state_of($q$select public.is_staff()$q$), '42501', 'anon cannot call is_staff');
  perform gt_test.same(gt_test.state_of($q$select public.is_admin()$q$), '42501', 'anon cannot call is_admin');
  perform gt_test.same(gt_test.state_of($q$select public.current_staff_id()$q$), '42501', 'anon cannot call current_staff_id');
  perform gt_test.act_as_owner();
end $$;

-- ---------------------------------------------------------------------------
-- Signed in but not staff: someone taken off the list, someone made inactive, and a token for nobody we know
-- ---------------------------------------------------------------------------
do $$
declare
  t text;
  who record;
begin
  for who in
    select * from (values
      ('someone taken off the staff list', gt_test.uid_outsider()),
      ('an inactive staff member',         gt_test.uid_inactive()),
      ('an unknown signed-in user',        '00000000-0000-4000-8000-0000000000ff'::uuid)) v(label, uid)
  loop
    perform gt_test.act_as('authenticated', who.uid);
    perform gt_test.ok(not public.is_staff(), format('%s is not staff', who.label));
    perform gt_test.ok(not public.is_admin(), format('%s is not an admin', who.label));
    perform gt_test.ok(public.current_staff_id() is null, format('%s has no staff id', who.label));
    foreach t in array gt_test.staff_readable() || array['reckon_log'] loop
      perform gt_test.same(gt_test.rows(format('select * from public.%I', t)), 0::bigint, format('%s sees nothing in %s', who.label, t));
    end loop;
    perform gt_test.same(gt_test.state_of('select * from public.reckon_connection'), '42501', format('%s cannot read reckon_connection', who.label));
    perform gt_test.same(gt_test.state_of('select * from public.locks'), '42501', format('%s cannot read locks', who.label));
    foreach t in array gt_test.app_tables() loop
      perform gt_test.same(gt_test.state_of(gt_test.insert_for(t)), '42501', format('%s cannot add to %s', who.label, t));
      if t = 'staff' then
        -- the privilege is there for admins; the rule lets nothing through for anyone else
        perform gt_test.same(gt_test.changed(gt_test.update_for(t)), 0::bigint, format('%s cannot change %s', who.label, t));
        perform gt_test.same(gt_test.changed('delete from public.staff'), 0::bigint, format('%s cannot delete from %s', who.label, t));
      else
        perform gt_test.same(gt_test.state_of(gt_test.update_for(t)), '42501', format('%s cannot change %s', who.label, t));
        perform gt_test.same(gt_test.state_of(format('delete from public.%I', t)), '42501', format('%s cannot delete from %s', who.label, t));
      end if;
    end loop;
    perform gt_test.same(gt_test.state_of($q$select public.create_bill('{"doc_type":"bill","status":"needs_review","line_mode":"summary","acknowledged_warnings":[]}'::jsonb, '[]'::jsonb)$q$), '42501', format('%s cannot call create_bill', who.label));
    perform gt_test.same(gt_test.state_of($q$select public.ref_data()$q$), '42501', format('%s cannot call ref_data', who.label));
    perform gt_test.same(gt_test.state_of($q$select public.acquire_lock('reckon', 'intruder', 60)$q$), '42501', format('%s cannot call acquire_lock', who.label));
  end loop;
  perform gt_test.act_as_owner();
end $$;

-- ---------------------------------------------------------------------------
-- Active staff (not an admin): reads everything except the connection, the raw log and the locks; writes nothing
-- ---------------------------------------------------------------------------
do $$
declare t text;
begin
  perform gt_test.act_as('authenticated', gt_test.uid_user());
  perform gt_test.ok(public.is_staff(), 'the staff member is staff');
  perform gt_test.ok(not public.is_admin(), 'the staff member is not an admin');
  perform gt_test.same(public.current_staff_id(), gt_test.staff_user(), 'current_staff_id is the staff member''s own id');

  foreach t in array gt_test.staff_readable() loop
    perform gt_test.ok(gt_test.rows(format('select * from public.%I', t)) > 0, format('staff can read %s', t));
  end loop;
  perform gt_test.same(gt_test.rows('select * from public.bill_lines'), 2::bigint, 'staff see both lines of the bill');
  perform gt_test.same(gt_test.rows('select * from public.reckon_log'), 0::bigint, 'staff see nothing in the raw Reckon log');
  perform gt_test.same(gt_test.state_of('select * from public.reckon_connection'), '42501', 'staff cannot read reckon_connection');
  perform gt_test.same(gt_test.state_of('select file_password_enc from public.reckon_connection'), '42501', 'staff cannot read the stored company-file password');
  perform gt_test.same(gt_test.state_of('select * from public.locks'), '42501', 'staff cannot read locks');

  foreach t in array gt_test.app_tables() loop
    perform gt_test.same(gt_test.state_of(gt_test.insert_for(t)), '42501', format('staff cannot add to %s', t));
    if t = 'staff' then
      perform gt_test.same(gt_test.changed(gt_test.update_for(t)), 0::bigint, 'staff cannot change the staff list');
      perform gt_test.same(gt_test.changed($q$update public.staff set role = 'admin' where email = 'user@gt.test'$q$), 0::bigint, 'staff cannot make themselves an admin');
      perform gt_test.same(gt_test.changed('delete from public.staff'), 0::bigint, 'staff cannot delete from the staff list');
    else
      perform gt_test.same(gt_test.state_of(gt_test.update_for(t)), '42501', format('staff cannot change %s', t));
      perform gt_test.same(gt_test.state_of(format('delete from public.%I', t)), '42501', format('staff cannot delete from %s', t));
    end if;
  end loop;
  perform gt_test.same(gt_test.state_of($q$update public.bills set status = 'posted', reckon_txn_id = 'FAKE'$q$), '42501', 'staff cannot mark a bill as posted from the browser');
  perform gt_test.same(gt_test.state_of('truncate public.bill_events'), '42501', 'staff cannot empty the audit trail');

  perform gt_test.same(gt_test.state_of($q$select public.create_bill('{"doc_type":"bill","status":"needs_review","line_mode":"summary","acknowledged_warnings":[]}'::jsonb, '[]'::jsonb)$q$), '42501', 'staff cannot call create_bill');
  perform gt_test.same(gt_test.state_of(format($q$select public.save_bill(%L, 1, '{"memo":"hello"}'::jsonb, null)$q$, gt_test.seed_bill())), '42501', 'staff cannot call save_bill');
  perform gt_test.same(gt_test.state_of($q$select public.acquire_lock('reckon', 'intruder', 60)$q$), '42501', 'staff cannot call acquire_lock');
  perform gt_test.same(gt_test.state_of($q$select public.release_lock('seed-lock', 'seed-owner')$q$), '42501', 'staff cannot call release_lock');
  perform gt_test.same(gt_test.state_of($q$select public.sync_reckon_list('suppliers', '[]'::jsonb, true)$q$), '42501', 'staff cannot call sync_reckon_list');
  perform gt_test.same(gt_test.state_of($q$select public.upsert_line_rule('S-1', 'x', 'account')$q$), '42501', 'staff cannot call upsert_line_rule');
  perform gt_test.same(gt_test.state_of($q$select public.upsert_alias('x', null, 'S-1')$q$), '42501', 'staff cannot call upsert_alias');
  perform gt_test.act_as_owner();

  perform gt_test.same((select role from public.staff where email = 'user@gt.test'), 'user', 'the staff member is still an ordinary user');
  perform gt_test.same((select count(*) from public.staff), 3::bigint, 'the staff list is untouched');
end $$;

-- ---------------------------------------------------------------------------
-- Admin: also reads the raw Reckon log and manages the staff list; still writes nothing else
-- ---------------------------------------------------------------------------
do $$
declare t text;
begin
  perform gt_test.act_as('authenticated', gt_test.uid_admin());
  perform gt_test.ok(public.is_staff() and public.is_admin(), 'the admin is staff and an admin');
  perform gt_test.same(gt_test.rows('select * from public.reckon_log'), 1::bigint, 'an admin can read the raw Reckon log');
  perform gt_test.same(gt_test.state_of('select * from public.reckon_connection'), '42501', 'an admin cannot read reckon_connection either');
  perform gt_test.same(gt_test.state_of('select * from public.locks'), '42501', 'an admin cannot read locks either');

  perform gt_test.same(gt_test.state_of($q$insert into public.staff (email, full_name) values ('  New.Starter@GT.test ', 'Nia Newstarter')$q$), '00000', 'an admin can add a staff member');
  perform gt_test.same(gt_test.rows($q$select 1 from public.staff where email = 'new.starter@gt.test'$q$), 1::bigint, 'the new email is stored trimmed and in lower case');
  perform gt_test.same(gt_test.changed($q$update public.staff set role = 'admin' where email = 'new.starter@gt.test'$q$), 1::bigint, 'an admin can change a staff member''s role');
  perform gt_test.same(gt_test.changed($q$update public.staff set active = false where email = 'new.starter@gt.test'$q$), 1::bigint, 'an admin can make a staff member inactive');
  perform gt_test.same(gt_test.changed($q$delete from public.staff where email = 'new.starter@gt.test'$q$), 1::bigint, 'an admin can remove a staff member');
  perform gt_test.same(gt_test.state_of($q$insert into public.staff (email, full_name, role) values ('boss@gt.test', 'Bo Boss', 'owner')$q$), '23514', 'a role other than admin or user is refused');

  foreach t in array gt_test.app_tables() loop
    if t <> 'staff' then
      perform gt_test.same(gt_test.state_of(gt_test.insert_for(t)), '42501', format('an admin cannot add to %s', t));
      perform gt_test.same(gt_test.state_of(gt_test.update_for(t)), '42501', format('an admin cannot change %s', t));
      perform gt_test.same(gt_test.state_of(format('delete from public.%I', t)), '42501', format('an admin cannot delete from %s', t));
    end if;
  end loop;
  perform gt_test.same(gt_test.state_of($q$select public.create_bill('{"doc_type":"bill","status":"needs_review","line_mode":"summary","acknowledged_warnings":[]}'::jsonb, '[]'::jsonb)$q$), '42501', 'an admin cannot call create_bill');
  perform gt_test.same(gt_test.state_of($q$select public.acquire_lock('reckon', 'intruder', 60)$q$), '42501', 'an admin cannot call acquire_lock');
  perform gt_test.act_as_owner();
end $$;

-- ---------------------------------------------------------------------------
-- The server (service role): reads and writes everything, row-level security or not
-- ---------------------------------------------------------------------------
do $$
declare
  t text;
  v_id uuid;
begin
  perform gt_test.act_as('service_role');
  foreach t in array gt_test.app_tables() loop
    perform gt_test.ok(gt_test.rows(format('select * from public.%I', t)) > 0, format('the server can read %s', t));
    perform gt_test.ok(gt_test.changed(gt_test.update_for(t)) > 0, format('the server can change %s', t));
  end loop;
  v_id := public.create_bill('{"doc_type":"credit","status":"needs_review","line_mode":"summary","acknowledged_warnings":[]}'::jsonb, '[]'::jsonb);
  perform gt_test.ok(v_id is not null, 'the server can call create_bill');
  perform gt_test.ok(public.get_bill(v_id) ->> 'doc_type' = 'credit', 'the server can call get_bill');
  perform gt_test.ok(public.save_bill(v_id, 1, '{"memo":"from the server"}'::jsonb, null) ->> 'memo' = 'from the server', 'the server can call save_bill');
  perform gt_test.ok(public.acquire_lock('reckon', 'server-1', 60), 'the server can call acquire_lock');
  perform public.release_lock('reckon', 'server-1');
  perform gt_test.same(gt_test.rows($q$select 1 from public.locks where name = 'reckon'$q$), 0::bigint, 'the server can call release_lock');
  perform gt_test.ok(jsonb_array_length(public.list_bills()) = 2, 'the server can call list_bills');
  perform gt_test.ok(jsonb_array_length(public.ref_data() -> 'suppliers') = 1, 'the server can call ref_data');
  perform gt_test.same(gt_test.changed($q$delete from public.bill_lines where position = 1$q$), 1::bigint, 'the server can delete');
  -- the service role has no staff record: the helper functions simply say no
  perform gt_test.ok(not public.is_staff() and not public.is_admin() and public.current_staff_id() is null, 'the service role is not a staff member');
  perform gt_test.act_as_owner();
end $$;

rollback;
