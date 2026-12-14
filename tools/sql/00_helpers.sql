-- Helpers for the schema checks (tools/check-schema.sh runs every file in this folder in name order).
-- Everything lives in its own schema, gt_test, so nothing here can be mistaken for part of the app.
-- Each later file runs inside one transaction and rolls back, so no file depends on what another left behind.

drop schema if exists gt_test cascade;
create schema gt_test;
grant usage on schema gt_test to public;

-- Counts the checks that passed. A sequence, because it keeps counting through the rollback at the end of each file.
create sequence gt_test.passed;
grant usage on sequence gt_test.passed to public;

-- One check. Raises (and so fails the whole run) when the condition is false or null.
create function gt_test.ok(p_ok boolean, p_what text) returns void language plpgsql as $$
begin
  if p_ok is not true then
    raise exception 'CHECK FAILED: %', p_what;
  end if;
  perform nextval('gt_test.passed');
end $$;

create function gt_test.same(p_got anyelement, p_want anyelement, p_what text) returns void language plpgsql as $$
begin
  if p_got is distinct from p_want then
    raise exception 'CHECK FAILED: % (got %, wanted %)', p_what, coalesce(p_got::text, 'null'), coalesce(p_want::text, 'null');
  end if;
  perform nextval('gt_test.passed');
end $$;

-- Become one of the API roles for the rest of the transaction, the way PostgREST does it: the token's claims go
-- into request.jwt.claims and the role is switched with "set local role".
create function gt_test.act_as(p_role text, p_user uuid default null) returns void language plpgsql as $$
begin
  execute 'reset role';
  perform set_config('request.jwt.claims',
    case when p_user is null then jsonb_build_object('role', p_role)::text
         else jsonb_build_object('role', p_role, 'sub', p_user)::text end, true);
  execute format('set local role %I', p_role);
end $$;

-- Back to the superuser that runs the checks.
create function gt_test.act_as_owner() returns void language plpgsql as $$
begin
  execute 'reset role';
  perform set_config('request.jwt.claims', '', true);
end $$;

-- How many rows a query returns, as whoever is acting now.
create function gt_test.rows(p_sql text) returns bigint language plpgsql as $$
declare n bigint;
begin
  execute 'select count(*) from (' || p_sql || ') q' into n;
  return n;
end $$;

-- How many rows a statement changed, as whoever is acting now.
create function gt_test.changed(p_sql text) returns bigint language plpgsql as $$
declare n bigint;
begin
  execute p_sql;
  get diagnostics n = row_count;
  return n;
end $$;

-- Runs a statement and reports how it went: '00000' when it ran (its changes are kept), otherwise the SQLSTATE it
-- failed with (and nothing it did is kept).
--   42501 = not allowed (no privilege, or refused by row-level security)
--   23514 = check constraint, 23505 = unique, 23502 = not null, 23503 = foreign key
create function gt_test.state_of(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return '00000';
exception when others then
  return sqlstate;
end $$;

-- The message a statement fails with (null when it runs).
create function gt_test.message_of(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return null;
exception when others then
  return sqlerrm;
end $$;

-- ---------------------------------------------------------------------------
-- The people in the checks
-- ---------------------------------------------------------------------------
create function gt_test.uid_admin()    returns uuid language sql immutable as $$ select '00000000-0000-4000-8000-0000000000a1'::uuid $$;
create function gt_test.uid_user()     returns uuid language sql immutable as $$ select '00000000-0000-4000-8000-0000000000a2'::uuid $$;
create function gt_test.uid_inactive() returns uuid language sql immutable as $$ select '00000000-0000-4000-8000-0000000000a3'::uuid $$;
create function gt_test.uid_outsider() returns uuid language sql immutable as $$ select '00000000-0000-4000-8000-0000000000a4'::uuid $$;

create function gt_test.staff_admin() returns uuid language sql immutable as $$ select '00000000-0000-4000-8000-0000000000b1'::uuid $$;
create function gt_test.staff_user()  returns uuid language sql immutable as $$ select '00000000-0000-4000-8000-0000000000b2'::uuid $$;

-- Every table of the app. reckon_connection and locks are the two nobody but the server may touch.
create function gt_test.app_tables() returns text[] language sql immutable as $$
  select array['staff','documents','bills','bill_lines','post_attempts','reckon_log',
               'reckon_suppliers','reckon_accounts','reckon_tax_codes','reckon_items','reckon_classes',
               'supplier_settings','supplier_line_rules','supplier_aliases','app_settings',
               'reckon_connection','locks','bill_events']
$$;

-- The tables every active staff member may read.
create function gt_test.staff_readable() returns text[] language sql immutable as $$
  select array['staff','documents','bills','bill_lines','post_attempts',
               'reckon_suppliers','reckon_accounts','reckon_tax_codes','reckon_items','reckon_classes',
               'supplier_settings','supplier_line_rules','supplier_aliases','app_settings','bill_events']
$$;

-- A statement that would add a perfectly good row to each table, so that when it is refused the only possible
-- reason is who is asking.
create function gt_test.insert_for(p_table text) returns text language sql immutable as $$
  select case p_table
    when 'staff'               then $q$insert into public.staff (email, full_name) values ('new.person@gt.test', 'New Person')$q$
    when 'documents'           then $q$insert into public.documents (storage_path, file_name, content_type, size_bytes, sha256) values ('2026/12/x-new.pdf', 'new.pdf', 'application/pdf', 10, 'feed')$q$
    when 'bills'               then $q$insert into public.bills (doc_type) values ('bill')$q$
    when 'bill_lines'          then $q$insert into public.bill_lines (bill_id, position, amount_ex_cents) values (gt_test.seed_bill(), 99, 100)$q$
    when 'post_attempts'       then $q$insert into public.post_attempts (bill_id, batch_id, marker, outcome) values (gt_test.seed_bill(), 'batch-new', 'GTB-NEW00001', 'sending')$q$
    when 'reckon_log'          then $q$insert into public.reckon_log (purpose) values ('test')$q$
    when 'reckon_suppliers'    then $q$insert into public.reckon_suppliers (list_id, name) values ('S-NEW', 'New Supplier')$q$
    when 'reckon_accounts'     then $q$insert into public.reckon_accounts (list_id, full_name, account_type) values ('A-NEW', 'New Account', 'Expense')$q$
    when 'reckon_tax_codes'    then $q$insert into public.reckon_tax_codes (list_id, name, is_taxable) values ('T-NEW', 'NEW', true)$q$
    when 'reckon_items'        then $q$insert into public.reckon_items (list_id, full_name, item_type) values ('I-NEW', 'New Item', 'Service')$q$
    when 'reckon_classes'      then $q$insert into public.reckon_classes (list_id, full_name) values ('C-NEW', 'New Class')$q$
    when 'supplier_settings'   then $q$insert into public.supplier_settings (supplier_list_id) values ('S-NEW')$q$
    when 'supplier_line_rules' then $q$insert into public.supplier_line_rules (supplier_list_id, match_text) values ('S-NEW', 'new rule')$q$
    when 'supplier_aliases'    then $q$insert into public.supplier_aliases (alias, supplier_list_id) values ('new alias', 'S-NEW')$q$
    when 'app_settings'        then $q$insert into public.app_settings (id) values (1) on conflict (id) do update set gst_tax_code = 'XXX'$q$
    when 'reckon_connection'   then $q$insert into public.reckon_connection (id) values (1) on conflict (id) do update set file_path = 'X:\stolen.QBW'$q$
    when 'locks'               then $q$insert into public.locks (name, owner, expires_at) values ('new-lock', 'intruder', now() + interval '1 hour')$q$
    when 'bill_events'         then $q$insert into public.bill_events (type) values ('note')$q$
  end
$$;

-- A column that is safe to "change" to itself on each table (so an update that gets through changes nothing real).
create function gt_test.update_for(p_table text) returns text language sql immutable as $$
  select format('update public.%I set %I = %I', p_table, c, c)
    from (select case p_table
            when 'staff' then 'full_name' when 'documents' then 'file_name' when 'bills' then 'memo'
            when 'bill_lines' then 'description' when 'post_attempts' then 'marker' when 'reckon_log' then 'purpose'
            when 'reckon_suppliers' then 'name' when 'reckon_accounts' then 'full_name' when 'reckon_tax_codes' then 'name'
            when 'reckon_items' then 'full_name' when 'reckon_classes' then 'full_name' when 'supplier_settings' then 'notes'
            when 'supplier_line_rules' then 'match_text' when 'supplier_aliases' then 'alias' when 'app_settings' then 'gst_tax_code'
            when 'reckon_connection' then 'file_path' when 'locks' then 'owner' when 'bill_events' then 'type' end as c) x
$$;

-- ---------------------------------------------------------------------------
-- A small, complete set of data: one of everything. Run as the owner at the top of a file.
-- ---------------------------------------------------------------------------
create function gt_test.seed() returns void language plpgsql as $$
declare
  v_doc uuid;
  v_bill uuid;
begin
  -- four people have signed in at some point: an admin, a staff member, someone since made inactive,
  -- and someone since taken off the list altogether
  insert into public.staff (id, email, full_name, role) values
    (gt_test.staff_admin(), 'admin@gt.test', 'Ada Admin', 'admin'),
    (gt_test.staff_user(),  'user@gt.test',  'Una User',  'user');
  insert into public.staff (email, full_name) values ('gone@gt.test', 'Ian Inactive'), ('outsider@gt.test', 'Olly Outsider');
  -- (sign-ins as the app makes them: confirmed when created, so the trigger links each to its staff row)
  insert into auth.users (id, email, email_confirmed_at) values
    (gt_test.uid_admin(), 'admin@gt.test', now()), (gt_test.uid_user(), 'user@gt.test', now()),
    (gt_test.uid_inactive(), 'gone@gt.test', now()), (gt_test.uid_outsider(), 'outsider@gt.test', now());
  update public.staff set active = false where email = 'gone@gt.test';
  delete from public.staff where email = 'outsider@gt.test';

  insert into public.documents (storage_path, file_name, content_type, size_bytes, sha256, uploaded_by)
  values ('2026/12/seed-invoice.pdf', 'invoice.pdf', 'application/pdf', 12345, 'abc123', gt_test.staff_user())
  returning id into v_doc;

  perform public.sync_reckon_list('suppliers', $j$[{"list_id":"S-1","name":"Acme Packaging Pty Ltd","company_name":"Acme Packaging","abn":"12345678901","terms_name":"30 Days","is_active":true,"time_modified":"2026-12-01T10:00:00+11:00"}]$j$, true);
  perform public.sync_reckon_list('accounts',  $j$[{"list_id":"A-1","full_name":"Packaging","account_type":"CostOfGoodsSold","account_number":"5100","tax_code":"NCG","description":null,"is_active":true}]$j$, true);
  perform public.sync_reckon_list('tax_codes', $j$[{"list_id":"T-1","name":"NCG","description":"Non-capital with GST","is_taxable":true,"purchase_rate_percent":10,"is_active":true}]$j$, true);
  perform public.sync_reckon_list('items',     $j$[{"list_id":"I-1","full_name":"Cartons","item_type":"NonInventory","description":"Cartons","purchase_tax_code":"NCG","is_active":true}]$j$, true);
  perform public.sync_reckon_list('classes',   $j$[{"list_id":"C-1","full_name":"Flemington","is_active":true}]$j$, true);

  v_bill := public.create_bill(
    jsonb_build_object(
      'document_id', v_doc, 'doc_type', 'bill', 'status', 'needs_review',
      'supplier_list_id', 'S-1', 'supplier_name_printed', 'ACME PACKAGING', 'supplier_abn_printed', '12345678901',
      'invoice_number', 'INV-1001', 'ref_number', 'INV-1001', 'invoice_date', '2026-12-01', 'due_date', '2026-12-31',
      'subtotal_cents', 10000, 'gst_cents', 1000, 'total_cents', 11000,
      'line_mode', 'lines', 'acknowledged_warnings', '[]'::jsonb, 'created_by', gt_test.staff_user()),
    $j$[{"position":0,"description":"Cartons","quantity":10,"unit_price":8.5,"amount_ex_cents":8500,"gst_cents":850,"tax_code":"NCG","target":"account","account_list_id":"A-1","item_list_id":null,"class_list_id":null},
        {"position":1,"description":"Freight","quantity":null,"unit_price":null,"amount_ex_cents":1500,"gst_cents":150,"tax_code":"NCG","target":"account","account_list_id":"A-1","item_list_id":null,"class_list_id":"C-1"}]$j$);

  insert into public.post_attempts (bill_id, batch_id, marker, outcome, started_by)
  values (v_bill, 'batch-1', 'GTB-SEED0001', 'failed', gt_test.staff_user());
  insert into public.reckon_log (purpose, batch_id, request_xml, http_status, response_xml, duration_ms)
  values ('post', 'batch-1', '<QBXML/>', 200, '<QBXML/>', 1200);
  insert into public.supplier_settings (supplier_list_id, default_account_list_id) values ('S-1', 'A-1');
  perform public.upsert_line_rule('S-1', 'cartons', 'account', 'A-1', null, null, 'NCG');
  perform public.upsert_alias('acme packaging', '12345678901', 'S-1');
  perform public.acquire_lock('seed-lock', 'seed-owner', 3600);
  insert into public.bill_events (bill_id, document_id, actor_id, type, detail)
  values (v_bill, v_doc, gt_test.staff_user(), 'uploaded', 'invoice.pdf');
  update public.reckon_connection
     set file_path = 'Q:\G&T Chickens.QBW', file_username = 'api', file_password_enc = 'v1.aXY.dGFn.Y2lwaGVy',
         refresh_token_enc = 'v1.aXY.dGFn.cmVmcmVzaA', connected_by = gt_test.staff_admin(), connected_at = now()
   where id = 1;
end $$;

-- The id of the seeded bill. Security definer, so that every visitor in the checks can name the bill
-- whether or not they are allowed to see it.
create function gt_test.seed_bill() returns uuid language sql stable security definer set search_path = public as $$
  select id from public.bills where invoice_number = 'INV-1001' order by created_at limit 1
$$;
