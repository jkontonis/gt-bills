-- Row-level security on its own. The schema takes table privileges away from the API roles as a second barrier;
-- here every privilege is handed back (which is how Supabase creates tables by default, and what would happen if
-- someone "fixed" a permission error by granting everything), to prove the rules alone still keep people out.
-- Nothing here is kept: the transaction rolls back.
begin;
select gt_test.seed();

grant all on all tables in schema public to anon, authenticated;
grant execute on all functions in schema public to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Not signed in
-- ---------------------------------------------------------------------------
do $$
declare
  t text;
  before bigint;
begin
  foreach t in array gt_test.app_tables() loop
    execute format('select count(*) from public.%I', t) into before;
    perform gt_test.act_as('anon');
    perform gt_test.same(gt_test.rows(format('select * from public.%I', t)), 0::bigint, format('rules alone: anon sees nothing in %s', t));
    perform gt_test.same(gt_test.state_of(gt_test.insert_for(t)), '42501', format('rules alone: anon cannot add to %s', t));
    perform gt_test.same(gt_test.changed(gt_test.update_for(t)), 0::bigint, format('rules alone: anon changes nothing in %s', t));
    perform gt_test.same(gt_test.changed(format('delete from public.%I', t)), 0::bigint, format('rules alone: anon deletes nothing from %s', t));
    perform gt_test.act_as_owner();
    perform gt_test.same(gt_test.rows(format('select * from public.%I', t)), before, format('rules alone: %s is untouched after anon tried', t));
  end loop;

  perform gt_test.act_as('anon');
  perform gt_test.ok(not public.is_staff() and not public.is_admin(), 'rules alone: anon is not staff');
  -- the server's functions run with the caller's own rights, so the rules stop them too
  perform gt_test.same(gt_test.state_of($q$select public.create_bill('{"doc_type":"bill","status":"needs_review","line_mode":"summary","acknowledged_warnings":[]}'::jsonb, '[]'::jsonb)$q$), '42501', 'rules alone: create_bill is refused for anon');
  perform gt_test.same(gt_test.state_of(format($q$select public.save_bill(%L, 1, '{"memo":"hello"}'::jsonb, null)$q$, gt_test.seed_bill())), 'GT003', 'rules alone: save_bill cannot even find the bill for anon');
  perform gt_test.ok(public.get_bill(gt_test.seed_bill()) is null, 'rules alone: get_bill finds nothing for anon');
  perform gt_test.same(public.list_bills(), '[]'::jsonb, 'rules alone: list_bills is empty for anon');
  perform gt_test.same(public.ref_data() -> 'suppliers', '[]'::jsonb, 'rules alone: ref_data is empty for anon');
  perform gt_test.same(gt_test.state_of($q$select public.acquire_lock('reckon', 'intruder', 60)$q$), '42501', 'rules alone: acquire_lock is refused for anon');
  perform gt_test.same(gt_test.state_of($q$select public.sync_reckon_list('suppliers', '[{"list_id":"S-9","name":"Fake","is_active":true}]'::jsonb, false)$q$), '42501', 'rules alone: sync_reckon_list is refused for anon');
  perform gt_test.same(gt_test.state_of($q$select public.upsert_alias('x', null, 'S-1')$q$), '42501', 'rules alone: upsert_alias is refused for anon');
  perform gt_test.act_as_owner();
end $$;

-- ---------------------------------------------------------------------------
-- Signed in but not staff (taken off the list, or made inactive)
-- ---------------------------------------------------------------------------
do $$
declare
  t text;
  who record;
  before bigint;
begin
  for who in
    select * from (values
      ('someone taken off the staff list', gt_test.uid_outsider()),
      ('an inactive staff member',         gt_test.uid_inactive())) v(label, uid)
  loop
    foreach t in array gt_test.app_tables() loop
      execute format('select count(*) from public.%I', t) into before;
      perform gt_test.act_as('authenticated', who.uid);
      perform gt_test.same(gt_test.rows(format('select * from public.%I', t)), 0::bigint, format('rules alone: %s sees nothing in %s', who.label, t));
      perform gt_test.same(gt_test.state_of(gt_test.insert_for(t)), '42501', format('rules alone: %s cannot add to %s', who.label, t));
      perform gt_test.same(gt_test.changed(gt_test.update_for(t)), 0::bigint, format('rules alone: %s changes nothing in %s', who.label, t));
      perform gt_test.same(gt_test.changed(format('delete from public.%I', t)), 0::bigint, format('rules alone: %s deletes nothing from %s', who.label, t));
      perform gt_test.act_as_owner();
      perform gt_test.same(gt_test.rows(format('select * from public.%I', t)), before, format('rules alone: %s is untouched after %s tried', t, who.label));
    end loop;
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- Active staff, and an admin
-- ---------------------------------------------------------------------------
do $$
declare
  t text;
  who record;
  before bigint;
begin
  for who in
    select * from (values ('staff', gt_test.uid_user(), false), ('an admin', gt_test.uid_admin(), true)) v(label, uid, is_admin)
  loop
    foreach t in array gt_test.app_tables() loop
      execute format('select count(*) from public.%I', t) into before;
      perform gt_test.act_as('authenticated', who.uid);
      if t in ('reckon_connection', 'locks') or (t = 'reckon_log' and not who.is_admin) then
        perform gt_test.same(gt_test.rows(format('select * from public.%I', t)), 0::bigint, format('rules alone: %s sees nothing in %s', who.label, t));
      else
        perform gt_test.same(gt_test.rows(format('select * from public.%I', t)), before, format('rules alone: %s sees all of %s', who.label, t));
      end if;
      if not (t = 'staff' and who.is_admin) then
        perform gt_test.same(gt_test.state_of(gt_test.insert_for(t)), '42501', format('rules alone: %s cannot add to %s', who.label, t));
        perform gt_test.same(gt_test.changed(gt_test.update_for(t)), 0::bigint, format('rules alone: %s changes nothing in %s', who.label, t));
        perform gt_test.same(gt_test.changed(format('delete from public.%I', t)), 0::bigint, format('rules alone: %s deletes nothing from %s', who.label, t));
      end if;
      perform gt_test.act_as_owner();
      perform gt_test.same(gt_test.rows(format('select * from public.%I', t)), before, format('rules alone: %s is untouched after %s tried', t, who.label));
    end loop;

    perform gt_test.act_as('authenticated', who.uid);
    perform gt_test.same(gt_test.rows('select file_password_enc from public.reckon_connection'), 0::bigint, format('rules alone: %s cannot read the stored company-file password', who.label));
    perform gt_test.same(gt_test.changed($q$update public.bills set status = 'posted', reckon_txn_id = 'FAKE'$q$), 0::bigint, format('rules alone: %s cannot mark a bill as posted', who.label));
    perform gt_test.same(gt_test.state_of($q$select public.create_bill('{"doc_type":"bill","status":"needs_review","line_mode":"summary","acknowledged_warnings":[]}'::jsonb, '[]'::jsonb)$q$), '42501', format('rules alone: create_bill is refused for %s', who.label));
    -- save_bill finds the bill (they may read it) but the change itself is refused: no row comes back changed
    perform gt_test.ok(gt_test.state_of(format($q$select public.save_bill(%L, 1, '{"memo":"hello"}'::jsonb, '[]'::jsonb)$q$, gt_test.seed_bill())) <> '00000'
                       or (select memo is null from public.bills where id = gt_test.seed_bill()),
                       format('rules alone: save_bill changes nothing for %s', who.label));
    perform gt_test.same(gt_test.state_of($q$select public.acquire_lock('reckon', 'intruder', 60)$q$), '42501', format('rules alone: acquire_lock is refused for %s', who.label));
    perform gt_test.same(gt_test.state_of($q$select public.upsert_line_rule('S-1', 'x', 'account')$q$), '42501', format('rules alone: upsert_line_rule is refused for %s', who.label));
    perform gt_test.act_as_owner();
    perform gt_test.same((select count(*) from public.bill_lines where bill_id = gt_test.seed_bill()), 2::bigint, format('rules alone: the bill still has its lines after %s tried save_bill', who.label));
    perform gt_test.same((select version from public.bills where id = gt_test.seed_bill()), 1, format('rules alone: the bill is still at version 1 after %s tried save_bill', who.label));
    perform gt_test.same((select count(*) from public.locks where owner = 'intruder'), 0::bigint, format('rules alone: no lock was taken by %s', who.label));
  end loop;
end $$;

rollback;
