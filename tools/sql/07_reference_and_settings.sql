-- The copy of Reckon's lists (sync_reckon_list, ref_data), what the app learns about suppliers (upsert_line_rule,
-- upsert_alias), the audit trail's actor name, the updated_at stamps, the settings row and the connection row.
begin;
select gt_test.seed();

-- ---------------------------------------------------------------------------
-- sync_reckon_list and ref_data
-- ---------------------------------------------------------------------------
do $$
declare
  r jsonb;
  v_old timestamptz := '2020-01-01T00:00:00Z';
begin
  update public.reckon_suppliers set synced_at = v_old;
  perform gt_test.act_as('service_role');

  -- a partial sync adds and refreshes, and leaves everything else alone
  perform public.sync_reckon_list('suppliers', $j$[
    {"list_id":"S-2","name":"Bob's Bins","company_name":null,"abn":null,"terms_name":null,"is_active":true,"time_modified":null},
    {"list_id":"S-3","name":"Cool Stores","company_name":"Cool Stores Pty Ltd","abn":"98765432109","terms_name":"7 Days","is_active":true,"time_modified":"2026-12-10T09:30:00+11:00"}]$j$, false);
  perform gt_test.same((select count(*) from public.reckon_suppliers), 3::bigint, 'a partial sync adds the new suppliers');
  perform gt_test.ok((select is_active and synced_at = v_old from public.reckon_suppliers where list_id = 'S-1'), 'a partial sync leaves a supplier it did not mention exactly as it was');
  perform gt_test.same((select time_modified from public.reckon_suppliers where list_id = 'S-3'), '2026-12-10T09:30:00+11:00', 'time_modified is kept exactly as Reckon reported it');
  perform gt_test.same((select synced_at from public.reckon_suppliers where list_id = 'S-3'), now(), 'synced_at is stamped by the database');

  -- a complete sync: S-1 renamed, S-2 gone from Reckon, S-3 unchanged, S-4 new and already inactive in Reckon
  perform public.sync_reckon_list('suppliers', $j$[
    {"list_id":"S-1","name":"Acme Packaging (Aust) Pty Ltd","company_name":"Acme Packaging","abn":"12345678901","terms_name":"14 Days","is_active":true,"time_modified":"2026-12-12T08:00:00+11:00"},
    {"list_id":"S-3","name":"Cool Stores","company_name":"Cool Stores Pty Ltd","abn":"98765432109","terms_name":"7 Days","is_active":true,"time_modified":"2026-12-10T09:30:00+11:00"},
    {"list_id":"S-4","name":"Old Supplier","company_name":null,"abn":null,"terms_name":null,"is_active":false,"time_modified":null}]$j$, true);
  perform gt_test.same((select count(*) from public.reckon_suppliers), 4::bigint, 'a complete sync never deletes a supplier');
  perform gt_test.same((select name || ' / ' || terms_name from public.reckon_suppliers where list_id = 'S-1'), 'Acme Packaging (Aust) Pty Ltd / 14 Days', 'a complete sync refreshes a supplier that changed');
  perform gt_test.same((select is_active from public.reckon_suppliers where list_id = 'S-2'), false, 'a supplier missing from a complete sync is marked inactive');
  perform gt_test.same((select name from public.reckon_suppliers where list_id = 'S-2'), 'Bob''s Bins', 'and keeps its details, so old bills still show its name');
  perform gt_test.same((select is_active from public.reckon_suppliers where list_id = 'S-3'), true, 'a supplier in the complete sync stays active');
  perform gt_test.same((select is_active from public.reckon_suppliers where list_id = 'S-4'), false, 'a supplier Reckon reports as inactive is stored inactive');

  -- ref_data
  r := public.ref_data();
  perform gt_test.same((select array_agg(e ->> 'list_id') from jsonb_array_elements(r -> 'suppliers') e), array['S-1', 'S-3'], 'ref_data lists active suppliers in name order');
  perform gt_test.same((select array_agg(k order by k) from jsonb_object_keys(r) k), array['accounts', 'classes', 'items', 'suppliers', 'taxCodes'], 'ref_data has the five lists');
  perform gt_test.same(jsonb_typeof(r -> 'taxCodes' -> 0 -> 'purchase_rate_percent'), 'number', 'a tax rate comes back as a number');
  perform gt_test.same((r -> 'taxCodes' -> 0 ->> 'purchase_rate_percent')::numeric, 10::numeric, 'the tax rate is right');
  perform gt_test.same(r -> 'accounts' -> 0 ->> 'full_name', 'Packaging', 'ref_data includes the accounts');
  perform gt_test.same(r -> 'items' -> 0 ->> 'item_type', 'NonInventory', 'ref_data includes the items');
  perform gt_test.same(r -> 'classes' -> 0 ->> 'full_name', 'Flemington', 'ref_data includes the classes');
  r := public.ref_data(true);
  perform gt_test.same((select array_agg(e ->> 'list_id') from jsonb_array_elements(r -> 'suppliers') e), array['S-1', 'S-2', 'S-3', 'S-4'], 'ref_data can include inactive entries');

  -- a supplier that comes back is active again
  perform public.sync_reckon_list('suppliers', $j$[{"list_id":"S-2","name":"Bob's Bins","company_name":null,"abn":null,"terms_name":null,"is_active":true,"time_modified":null}]$j$, false);
  perform gt_test.same((select is_active from public.reckon_suppliers where list_id = 'S-2'), true, 'a supplier that reappears is active again');

  -- an empty complete list means Reckon has none: everything is marked inactive, nothing is deleted
  perform public.sync_reckon_list('classes', '[]'::jsonb, true);
  perform gt_test.same((select count(*) filter (where is_active) || ' of ' || count(*) from public.reckon_classes), '0 of 1', 'an empty complete sync marks every entry inactive');
  -- an empty partial list changes nothing
  perform public.sync_reckon_list('items', '[]'::jsonb, false);
  perform gt_test.same((select count(*) filter (where is_active) from public.reckon_items), 1::bigint, 'an empty partial sync changes nothing');

  -- the other lists, each through a complete sync that replaces the seeded entry
  perform public.sync_reckon_list('accounts', $j$[{"list_id":"A-2","full_name":"Freight:Inwards","account_type":"Expense","account_number":null,"tax_code":null,"description":"Freight in","is_active":true}]$j$, true);
  perform gt_test.same((select array_agg(list_id || ':' || is_active order by list_id) from public.reckon_accounts), array['A-1:false', 'A-2:true'], 'accounts sync');
  perform public.sync_reckon_list('tax_codes', $j$[{"list_id":"T-2","name":"NCF","description":"Non-capital GST free","is_taxable":false,"purchase_rate_percent":0,"is_active":true},
                                                  {"list_id":"T-3","name":"INP","description":"Input taxed","is_taxable":false,"purchase_rate_percent":null,"is_active":true}]$j$, true);
  perform gt_test.same((select array_agg(list_id || ':' || is_active || ':' || coalesce(purchase_rate_percent::text, 'none') order by list_id) from public.reckon_tax_codes),
                       array['T-1:false:10', 'T-2:true:0', 'T-3:true:none'], 'tax codes sync, with a rate of zero kept apart from no rate');
  perform public.sync_reckon_list('items', $j$[{"list_id":"I-2","full_name":"Freight","item_type":"Service","description":null,"purchase_tax_code":"NCG","is_active":true}]$j$, true);
  perform gt_test.same((select array_agg(list_id || ':' || is_active order by list_id) from public.reckon_items), array['I-1:false', 'I-2:true'], 'items sync');
  perform public.sync_reckon_list('classes', $j$[{"list_id":"C-1","full_name":"Flemington Plant","is_active":true}]$j$, true);
  perform gt_test.same((select full_name || ':' || is_active from public.reckon_classes where list_id = 'C-1'), 'Flemington Plant:true', 'classes sync');

  -- refused, and nothing half-done
  perform gt_test.same(gt_test.state_of($q$select public.sync_reckon_list('customers', '[]'::jsonb, true)$q$), '22023', 'an unknown list is refused');
  perform gt_test.same(gt_test.state_of($q$select public.sync_reckon_list('suppliers', '{"list_id":"S-9"}'::jsonb, true)$q$), '22023', 'rows that are not an array are refused');
  perform gt_test.same(gt_test.state_of($q$select public.sync_reckon_list('suppliers', '[]'::jsonb, null)$q$), '22023', 'a sync that does not say whether it is complete is refused');
  perform gt_test.same(gt_test.state_of($q$select public.sync_reckon_list('suppliers', '[{"list_id":"S-9","name":"No flag"}]'::jsonb, true)$q$), '23502', 'a row that does not say whether it is active is refused');
  perform gt_test.same(gt_test.state_of($q$select public.sync_reckon_list('suppliers', '[{"name":"No id","is_active":true}]'::jsonb, true)$q$), '23502', 'a row with no list_id is refused');
  perform gt_test.same(gt_test.state_of($q$select public.sync_reckon_list('suppliers', '[{"list_id":"S-9","name":"Twice","is_active":true},{"list_id":"S-9","name":"Twice","is_active":true}]'::jsonb, true)$q$), '21000', 'the same list_id twice in one sync is refused');
  perform gt_test.same((select count(*) filter (where is_active) || ' of ' || count(*) from public.reckon_suppliers), '3 of 4', 'a refused sync leaves the list exactly as it was');

  perform gt_test.act_as_owner();
end $$;

-- ---------------------------------------------------------------------------
-- What the app has learnt about suppliers
-- ---------------------------------------------------------------------------
do $$
declare
  v_rule uuid;
  v_old timestamptz := '2020-01-01T00:00:00Z';
begin
  alter table public.supplier_line_rules disable trigger supplier_line_rules_set_updated_at;
  alter table public.supplier_settings disable trigger supplier_settings_set_updated_at;
  update public.supplier_line_rules set updated_at = v_old;
  update public.supplier_settings set updated_at = v_old;
  alter table public.supplier_line_rules enable trigger supplier_line_rules_set_updated_at;
  alter table public.supplier_settings enable trigger supplier_settings_set_updated_at;
  select id into v_rule from public.supplier_line_rules where supplier_list_id = 'S-1' and match_text = 'cartons';

  perform gt_test.act_as('service_role');

  perform gt_test.same((select uses from public.supplier_line_rules where id = v_rule), 1, 'a new rule has been used once');
  perform public.upsert_line_rule('S-1', 'cartons', 'item', null, 'I-1', 'C-1', 'NCF');
  perform gt_test.same((select count(*) from public.supplier_line_rules where supplier_list_id = 'S-1'), 1::bigint, 'the same supplier and text is still one rule');
  perform gt_test.same((select id from public.supplier_line_rules where supplier_list_id = 'S-1' and match_text = 'cartons'), v_rule, 'the rule keeps its id');
  perform gt_test.same((select concat_ws('/', target, coalesce(account_list_id, '-'), item_list_id, class_list_id, tax_code, uses) from public.supplier_line_rules where id = v_rule),
                       'item/-/I-1/C-1/NCF/2', 'the coding is replaced and the use is counted');
  perform gt_test.same((select updated_at from public.supplier_line_rules where id = v_rule), now(), 'updated_at is stamped when a rule changes');
  perform public.upsert_line_rule('S-1', 'cartons', 'item', null, 'I-1', 'C-1', 'NCF');
  perform gt_test.same((select uses from public.supplier_line_rules where id = v_rule), 3, 'every further use adds one');
  perform public.upsert_line_rule('S-1', 'freight', 'account', 'A-1');
  perform public.upsert_line_rule('S-2', 'cartons', 'account', 'A-1');
  perform gt_test.same((select count(*) from public.supplier_line_rules), 3::bigint, 'another text, or another supplier, is another rule');
  perform gt_test.same(gt_test.state_of($q$select public.upsert_line_rule('S-1', 'pallets', 'stock')$q$), '23514', 'an unknown target is refused');
  perform gt_test.same(gt_test.state_of($q$select public.upsert_line_rule('S-1', null, 'account')$q$), '23502', 'a rule with no text is refused');

  -- aliases: one row per printed name and ABN, where "no ABN" is a value of its own
  perform public.upsert_alias('acme packaging', '12345678901', 'S-9');
  perform gt_test.same((select count(*) from public.supplier_aliases), 1::bigint, 'the same name and ABN is still one alias');
  perform gt_test.same((select supplier_list_id from public.supplier_aliases where alias = 'acme packaging'), 'S-9', 'and it now points at the new supplier');
  perform public.upsert_alias('acme packaging', null, 'S-1');
  perform public.upsert_alias('acme packaging', null, 'S-2');
  perform gt_test.same((select count(*) from public.supplier_aliases where alias = 'acme packaging'), 2::bigint, 'the same name with no ABN is a second alias, and only one');
  perform gt_test.same((select supplier_list_id from public.supplier_aliases where alias = 'acme packaging' and abn is null), 'S-2', 'the no-ABN alias was repointed too');
  perform public.upsert_alias('acme packaging', '', 'S-3');
  perform gt_test.same((select count(*) from public.supplier_aliases where alias = 'acme packaging'), 2::bigint, 'an empty ABN counts as no ABN');
  perform gt_test.same(gt_test.state_of($q$select public.upsert_alias(null, null, 'S-1')$q$), '23502', 'an alias with no name is refused');
  perform gt_test.same(gt_test.state_of($q$select public.upsert_alias('x', null, null)$q$), '23502', 'an alias with no supplier is refused');

  -- supplier settings: the stamp moves on every change
  update public.supplier_settings set notes = 'Prices include freight' where supplier_list_id = 'S-1';
  perform gt_test.same((select updated_at from public.supplier_settings where supplier_list_id = 'S-1'), now(), 'updated_at is stamped when supplier settings change');
  perform gt_test.same((select line_mode from public.supplier_settings where supplier_list_id = 'S-1'), 'summary', 'supplier settings start in summary mode');
  perform gt_test.same(gt_test.state_of($q$update public.supplier_settings set line_mode = 'each'$q$), '23514', 'an unknown line_mode is refused');

  perform gt_test.act_as_owner();
end $$;

-- ---------------------------------------------------------------------------
-- Audit trail: the actor's name comes from the staff list, never from the caller
-- ---------------------------------------------------------------------------
do $$
declare
  v_bill uuid := gt_test.seed_bill();
begin
  perform gt_test.act_as('service_role');
  perform gt_test.same((select actor_name from public.bill_events where type = 'uploaded'), 'Una User', 'an event gets the staff member''s name');
  insert into public.bill_events (bill_id, actor_id, actor_name, type) values (v_bill, gt_test.staff_admin(), 'Somebody Else', 'approved');
  perform gt_test.same((select actor_name from public.bill_events where type = 'approved'), 'Ada Admin', 'a name supplied by the caller is replaced by the real one');
  insert into public.bill_events (bill_id, actor_id, actor_name, type, detail) values (v_bill, null, 'Somebody Else', 'reconciled', 'Found in Reckon');
  perform gt_test.same((select actor_name from public.bill_events where type = 'reconciled'), null, 'an event from the system has no name');
  -- the name is the one at the time: renaming the person later does not rewrite history
  update public.staff set full_name = 'Una Married-Name' where id = gt_test.staff_user();
  perform gt_test.same((select actor_name from public.bill_events where type = 'uploaded'), 'Una User', 'renaming a staff member does not rewrite old events');
  perform gt_test.same(gt_test.state_of(format($q$insert into public.bill_events (bill_id, actor_id, type) values (%L, '99999999-9999-4999-8999-999999999999', 'approved')$q$, v_bill)), '23503', 'an event cannot name an actor who is not on the staff list');
  perform gt_test.same(gt_test.state_of($q$insert into public.bill_events (bill_id, type) values ('99999999-9999-4999-8999-999999999999', 'approved')$q$), '23503', 'an event cannot point at a bill that does not exist');
  perform gt_test.same(gt_test.state_of(format($q$insert into public.bill_events (bill_id) values (%L)$q$, v_bill)), '23502', 'an event needs a type');
  perform gt_test.act_as_owner();
end $$;

-- ---------------------------------------------------------------------------
-- Documents, send attempts and the raw log: the value lists
-- ---------------------------------------------------------------------------
do $$
declare
  v_bill uuid := gt_test.seed_bill();
begin
  perform gt_test.act_as('service_role');
  perform gt_test.same(gt_test.state_of($q$update public.documents set status = 'reading'$q$), '00000', 'a document can move to reading');
  perform gt_test.same(gt_test.changed($q$update public.documents set status = 'read', read_at = now() where status = any (array['reading'])$q$), 1::bigint, 'the conditional status change works for documents');
  perform gt_test.same(gt_test.changed($q$update public.documents set status = 'read' where status = any (array['reading'])$q$), 0::bigint, 'and only once');
  perform gt_test.same(gt_test.state_of($q$update public.documents set status = 'done'$q$), '23514', 'an unknown document status is refused');
  perform gt_test.same(gt_test.state_of($q$update public.documents set source = 'fax'$q$), '23514', 'an unknown document source is refused');
  perform gt_test.same(gt_test.state_of($q$update public.documents set size_bytes = -1$q$), '23514', 'a negative size is refused');
  perform gt_test.same(gt_test.state_of($q$insert into public.documents (storage_path, file_name, content_type, size_bytes, sha256) values ('2026/12/seed-invoice.pdf', 'again.pdf', 'application/pdf', 1, 'ffff')$q$), '23505', 'two documents cannot share a storage path');
  perform gt_test.same(gt_test.state_of($q$insert into public.documents (storage_path, file_name, content_type, size_bytes, sha256) values ('2026/12/other.pdf', 'again.pdf', 'application/pdf', 12345, 'abc123')$q$), '00000', 'the same file contents can be recorded twice (the app decides what to do about it)');
  perform gt_test.same(gt_test.state_of($q$update public.post_attempts set outcome = 'maybe'$q$), '23514', 'an unknown attempt outcome is refused');
  perform gt_test.same(gt_test.state_of($q$update public.post_attempts set outcome = 'unknown'$q$), '00000', 'an attempt can be marked unknown');
  perform gt_test.same(gt_test.state_of($q$update public.post_attempts set sent_fingerprint = 'not a digest'$q$), '23514', 'the digest of what an attempt sent has to be a SHA-256 in hex');
  perform gt_test.same(gt_test.state_of($q$update public.post_attempts set sent_fingerprint = 'a3f1c2d4e5b60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90'$q$), '00000', 'the digest of what an attempt sent can be kept');
  perform gt_test.same(gt_test.state_of($q$update public.post_attempts set sent_fingerprint = null$q$), '00000', 'and left out, for an attempt from before it was kept');
  perform gt_test.same(gt_test.state_of($q$insert into public.post_attempts (bill_id, batch_id, marker, outcome) values ('99999999-9999-4999-8999-999999999999', 'b', 'm', 'sending')$q$), '23503', 'an attempt cannot point at a bill that does not exist');
  perform gt_test.same(gt_test.state_of($q$insert into public.reckon_log (purpose) values ('gossip')$q$), '23514', 'an unknown log purpose is refused');
  perform gt_test.same(gt_test.state_of($q$insert into public.reckon_log (purpose, request_xml, response_xml, duration_ms) values ('poll', null, null, null)$q$), '00000', 'a log entry needs only a purpose');
  perform gt_test.act_as_owner();
end $$;

-- ---------------------------------------------------------------------------
-- Settings and the Reckon connection
-- ---------------------------------------------------------------------------
do $$
declare
  v_old timestamptz := '2020-01-01T00:00:00Z';
begin
  alter table public.reckon_connection disable trigger reckon_connection_set_updated_at;
  update public.reckon_connection set updated_at = v_old;
  alter table public.reckon_connection enable trigger reckon_connection_set_updated_at;

  perform gt_test.act_as('service_role');
  perform gt_test.same(gt_test.state_of($q$update public.app_settings set amounts_mode = 'gross', unknown_grace_minutes = 90, ap_account_list_id = 'A-1' where id = 1$q$), '00000', 'the server can change the settings');
  perform gt_test.same(gt_test.state_of($q$update public.app_settings set amounts_mode = 'both'$q$), '23514', 'an unknown amounts mode is refused');
  perform gt_test.same(gt_test.state_of($q$update public.app_settings set unknown_grace_minutes = -1$q$), '23514', 'a negative grace period is refused');
  perform gt_test.same(gt_test.state_of($q$update public.app_settings set gst_tax_code = ''$q$), '23514', 'an empty GST tax code is refused');
  perform gt_test.same(gt_test.state_of($q$update public.app_settings set gst_free_tax_code = null$q$), '23502', 'a missing GST-free tax code is refused');
  perform gt_test.same(gt_test.state_of($q$update public.app_settings set id = 2$q$), '23514', 'the settings row cannot be renumbered');
  perform gt_test.same(gt_test.state_of($q$delete from public.app_settings; insert into public.app_settings (id) values (1)$q$), '00000', 'the settings row can be put back with its defaults');
  perform gt_test.same((select amounts_mode || '/' || unknown_grace_minutes from public.app_settings), 'net/65', 'the defaults are net and 65 minutes');
  -- what Reckon says about taking tax codes from its suppliers: not known until the lists are copied, then yes or no
  perform gt_test.ok((select reckon_uses_supplier_tax_code is null from public.app_settings), 'whether Reckon uses supplier tax codes starts as not known');
  perform gt_test.same(gt_test.state_of($q$update public.app_settings set reckon_uses_supplier_tax_code = true$q$), '00000', 'the server can record that Reckon uses supplier tax codes');
  perform gt_test.same((select reckon_uses_supplier_tax_code from public.app_settings), true, 'and it is kept');
  perform gt_test.same(gt_test.state_of($q$update public.app_settings set reckon_uses_supplier_tax_code = null$q$), '00000', 'and it can go back to not known');

  -- secrets must arrive encrypted
  perform gt_test.same(gt_test.state_of($q$update public.reckon_connection set file_password_enc = 'Hunter2!'$q$), '23514', 'a company-file password in the clear is refused');
  perform gt_test.same(gt_test.state_of($q$update public.reckon_connection set access_token_enc = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln'$q$), '23514', 'an access token in the clear is refused');
  perform gt_test.same(gt_test.state_of($q$update public.reckon_connection set refresh_token_enc = 'v1.only-two.parts'$q$), '23514', 'something that only looks a bit like ciphertext is refused');
  perform gt_test.same(gt_test.state_of($q$update public.reckon_connection set refresh_token_enc = ''$q$), '23514', 'an empty secret is refused (clear it with null)');
  perform gt_test.same(gt_test.state_of($q$update public.reckon_connection set access_token_enc = 'v1.q83vEjRWeJA.ASNFZ4mrze8BI0VniavN7w.3q2-7w', access_token_expires_at = now() + interval '1 hour'$q$), '00000', 'an encrypted secret is accepted');
  perform gt_test.same(gt_test.state_of($q$update public.reckon_connection set file_password_enc = 'v1.q83vEjRWeJA.ASNFZ4mrze8BI0VniavN7w.'$q$), '00000', 'the encryption of an empty value is accepted');
  perform gt_test.same(gt_test.state_of($q$update public.reckon_connection set access_token_enc = null, refresh_token_enc = null, file_password_enc = null$q$), '00000', 'secrets can be cleared');
  perform gt_test.same((select updated_at from public.reckon_connection), now(), 'updated_at is stamped when the connection changes');
  perform gt_test.same(gt_test.state_of($q$update public.reckon_connection set consecutive_errors = -1$q$), '23514', 'a negative error count is refused');
  perform gt_test.same(gt_test.state_of($q$update public.reckon_connection set pending_request_id = 'req-1', pending_request_purpose = 'sync', pending_request_started_at = now(), company_name = 'G&T Chickens Pty Ltd'$q$), '00000', 'a request Reckon is still working on can be recorded');
  perform gt_test.same(gt_test.state_of($q$update public.reckon_connection set pending_request_purpose = 'post'$q$), '23514', 'a bill send is never recorded as the pending request');
  perform gt_test.same(gt_test.state_of($q$update public.reckon_connection set pending_request_purpose = 'gossip'$q$), '23514', 'an unknown pending purpose is refused');
  perform gt_test.same(gt_test.state_of($q$update public.reckon_connection set pending_request_id = null, pending_request_purpose = null, pending_request_started_at = null$q$), '00000', 'the pending request can be cleared');
  perform gt_test.same(gt_test.state_of($q$update public.reckon_connection set connected_by = '99999999-9999-4999-8999-999999999999'$q$), '23503', 'the connection cannot name someone who is not on the staff list');
  perform gt_test.act_as_owner();
end $$;

rollback;
