-- What the schema says, before anyone signs in: row-level security everywhere, read-only rules, the privileges each
-- API role is left with, who may call which function, the two seeded single rows and the storage bucket.
begin;

do $$
declare
  t text;
  r record;
  server_functions text[] := array[
    'public.ref_key(text)',
    'public.get_bill(uuid)', 'public.create_bill(jsonb, jsonb)', 'public.save_bill(uuid, int, jsonb, jsonb)',
    'public.claim_bill(uuid)',
    'public.bill_status_counts()', 'public.list_bills(text[], text, text, int, int)',
    'public.find_bills_by_supplier_ref(text, text, uuid)', 'public.acquire_lock(text, text, int)',
    'public.release_lock(text, text)', 'public.sync_reckon_list(text, jsonb, boolean)', 'public.ref_data(boolean)',
    'public.upsert_line_rule(text, text, text, text, text, text, text)', 'public.upsert_alias(text, text, text)'];
  f text;
begin
  -- the list of tables in the checks is the list of tables in the database: a new table cannot slip past the checks
  perform gt_test.same(
    (select array_agg(c.relname::text order by c.relname::text) from pg_class c
      where c.relnamespace = 'public'::regnamespace and c.relkind in ('r','p')),
    (select array_agg(x order by x) from unnest(gt_test.app_tables()) x),
    'the checks know about every table in the public schema');
  perform gt_test.same(
    (select count(*) from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('v','m')), 0::bigint,
    'there are no views in the public schema (a view could read past row-level security)');

  -- row-level security is on for every table
  foreach t in array gt_test.app_tables() loop
    perform gt_test.ok((select c.relrowsecurity from pg_class c where c.oid = format('public.%I', t)::regclass),
                       format('row-level security is on for %s', t));
  end loop;

  -- the only rule that lets anyone write is the one that lets admins manage staff
  perform gt_test.same(
    (select array_agg(p.tablename || '.' || p.policyname order by p.tablename, p.policyname) from pg_policies p
      where p.schemaname = 'public' and p.cmd <> 'SELECT'),
    array['staff.staff_admin_write'],
    'the only write rule in the public schema is staff_admin_write');
  perform gt_test.same(
    (select count(*) from pg_policies p where p.schemaname = 'public' and p.roles <> '{authenticated}'::name[]), 0::bigint,
    'every rule is for signed-in users only');
  perform gt_test.same(
    (select count(*) from pg_policies p where p.schemaname = 'public' and p.tablename in ('reckon_connection','locks')), 0::bigint,
    'reckon_connection and locks have no rules at all');
  perform gt_test.same(
    (select array_agg(p.tablename::text order by p.tablename::text) from pg_policies p where p.schemaname = 'public' and p.cmd = 'SELECT'),
    (select array_agg(x order by x) from unnest(gt_test.staff_readable() || array['reckon_log']) x),
    'there is one read rule for each readable table, and no others');
  perform gt_test.ok(
    (select p.qual like '%is_admin()%' from pg_policies p where p.schemaname = 'public' and p.tablename = 'reckon_log'),
    'the reckon_log read rule is for admins');
  perform gt_test.same(
    (select count(*) from pg_policies p where p.schemaname = 'public' and p.cmd = 'SELECT' and p.tablename <> 'reckon_log'
        and p.qual not like '%is_staff()%'), 0::bigint,
    'every other read rule is for active staff');

  -- privileges: someone who is not signed in holds nothing
  foreach t in array gt_test.app_tables() loop
    perform gt_test.ok(not has_table_privilege('anon', format('public.%I', t), 'select, insert, update, delete, truncate, references, trigger'),
                       format('anon holds no privilege on %s', t));
    perform gt_test.ok(has_table_privilege('service_role', format('public.%I', t), 'select')
                   and has_table_privilege('service_role', format('public.%I', t), 'insert')
                   and has_table_privilege('service_role', format('public.%I', t), 'update')
                   and has_table_privilege('service_role', format('public.%I', t), 'delete'),
                       format('the service role can read and write %s', t));
  end loop;

  -- privileges: a signed-in user can read what the rules allow and write only the staff list
  foreach t in array gt_test.app_tables() loop
    if t in ('reckon_connection', 'locks') then
      perform gt_test.ok(not has_table_privilege('authenticated', format('public.%I', t), 'select, insert, update, delete, truncate, references, trigger'),
                         format('signed-in users hold no privilege on %s', t));
    elsif t = 'staff' then
      perform gt_test.ok(has_table_privilege('authenticated', 'public.staff', 'select')
                     and has_table_privilege('authenticated', 'public.staff', 'insert')
                     and has_table_privilege('authenticated', 'public.staff', 'update')
                     and has_table_privilege('authenticated', 'public.staff', 'delete')
                     and not has_table_privilege('authenticated', 'public.staff', 'truncate, references, trigger'),
                         'signed-in users hold select, insert, update and delete on staff (the rules narrow it to admins)');
    else
      perform gt_test.ok(has_table_privilege('authenticated', format('public.%I', t), 'select')
                     and not has_table_privilege('authenticated', format('public.%I', t), 'insert, update, delete, truncate, references, trigger'),
                         format('signed-in users hold select and nothing else on %s', t));
    end if;
  end loop;

  -- functions: the server's functions are for the service role alone
  foreach f in array server_functions loop
    perform gt_test.ok(not has_function_privilege('anon', f, 'execute'), format('anon cannot call %s', f));
    perform gt_test.ok(not has_function_privilege('authenticated', f, 'execute'), format('signed-in users cannot call %s', f));
    perform gt_test.ok(has_function_privilege('service_role', f, 'execute'), format('the service role can call %s', f));
  end loop;
  -- ... and that list is complete: nothing else in the public schema can be called by the API roles
  for r in select p.oid::regprocedure::text as sig from pg_proc p where p.pronamespace = 'public'::regnamespace loop
    perform gt_test.ok(not has_function_privilege('anon', r.sig, 'execute'), format('anon cannot call %s', r.sig));
    if r.sig not in ('current_staff_id()', 'is_staff()', 'is_admin()') then
      perform gt_test.ok(not has_function_privilege('authenticated', r.sig, 'execute'), format('signed-in users cannot call %s', r.sig));
    else
      perform gt_test.ok(has_function_privilege('authenticated', r.sig, 'execute'), format('signed-in users can call %s', r.sig));
    end if;
  end loop;
  perform gt_test.same(
    (select count(*) from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prosecdef
        and not coalesce(p.proconfig::text like '%search_path=public%', false)), 0::bigint,
    'every security definer function pins its search path');

  -- the two single rows are there, with the defaults
  perform gt_test.same((select count(*) from public.app_settings), 1::bigint, 'app_settings has exactly one row');
  perform gt_test.same(
    (select row(id, gst_tax_code, gst_free_tax_code, amounts_mode, ap_account_list_id, unknown_grace_minutes)::text from public.app_settings),
    row(1, 'NCG', 'NCF', 'net', null::text, 65)::text,
    'app_settings starts as NCG / NCF / net / no AP account / 65 minutes');
  perform gt_test.same((select count(*) from public.reckon_connection), 1::bigint, 'reckon_connection has exactly one row');
  perform gt_test.ok(
    (select id = 1 and access_token_enc is null and refresh_token_enc is null and file_path is null and file_username is null
        and file_password_enc is null and connected_by is null and company_name is null and consecutive_errors = 0
        and paused_until is null and pending_request_id is null and pending_request_purpose is null
        and pending_request_started_at is null and last_sync_job_at is null
       from public.reckon_connection),
    'reckon_connection starts empty');
  -- D-5: the time the scheduled copy of the lists last arrived is a moment in time, and the app alone records it
  perform gt_test.same(
    (select data_type::text from information_schema.columns where table_schema = 'public' and table_name = 'reckon_connection' and column_name = 'last_sync_job_at'),
    'timestamp with time zone'::text,
    'reckon_connection.last_sync_job_at is a timestamp with a time zone');
  perform gt_test.same(gt_test.state_of($q$insert into public.app_settings (id) values (2)$q$), '23514', 'app_settings cannot have a second row');
  perform gt_test.same(gt_test.state_of($q$insert into public.reckon_connection (id) values (2)$q$), '23514', 'reckon_connection cannot have a second row');

  -- the storage bucket
  perform gt_test.ok(
    (select b.public is false and b.file_size_limit = 25 * 1024 * 1024 from storage.buckets b where b.id = 'bill-documents'),
    'the bill-documents bucket is private with a 25 MB limit');
  perform gt_test.ok(
    (select b.allowed_mime_types @> array['application/pdf','image/jpeg','image/png','image/webp','image/gif',
                                          'message/rfc822','application/vnd.ms-outlook','text/plain','application/octet-stream']
        and cardinality(b.allowed_mime_types) = 9
       from storage.buckets b where b.id = 'bill-documents'),
    'the bucket takes PDF, JPEG, PNG, WebP, GIF, .eml, .msg, plain text and octet-stream, and nothing else');
  perform gt_test.same(
    (select array_agg(p.policyname::text || ':' || p.cmd order by p.policyname::text) from pg_policies p where p.schemaname = 'storage' and p.tablename = 'objects'),
    array['bill_docs_delete:DELETE', 'bill_docs_insert:INSERT', 'bill_docs_read:SELECT'],
    'storage has a read, an upload and a delete rule (no rule for replacing a file)');

  -- the indexes the app leans on
  foreach t in array array['bills_status_created_idx', 'bills_supplier_ref_idx', 'documents_sha_idx',
                           'post_attempts_bill_idx', 'post_attempts_outcome_idx', 'supplier_aliases_key',
                           'bills_posted_to_check_idx'] loop
    perform gt_test.ok(to_regclass('public.' || t) is not null, format('index %s exists', t));
  end loop;
  -- the bills in Reckon that still need checking there are found by this one, however many bills are in Reckon
  perform gt_test.ok(
    (select pg_get_expr(i.indpred, i.indrelid) from pg_index i where i.indexrelid = to_regclass('public.bills_posted_to_check_idx'))
      ~ 'status = ''posted''.* AND .*post_error IS NOT NULL',
    'bills_posted_to_check_idx covers only posted bills with something recorded against them');
end $$;

rollback;
