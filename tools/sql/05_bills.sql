-- Bills: create_bill, get_bill, save_bill (version check GT001, status guard GT002), the conditional status change,
-- list_bills, bill_status_counts, find_bills_by_supplier_ref and the constraints that keep bad rows out.
-- Run as the service role, the way the server calls them.
begin;
select gt_test.seed();

-- ---------------------------------------------------------------------------
-- create_bill and get_bill
-- ---------------------------------------------------------------------------
do $$
declare
  v_id uuid;
  b jsonb;
begin
  perform gt_test.act_as('service_role');

  v_id := public.create_bill(
    $j${"id":"11111111-1111-4111-8111-111111111111","version":42,"created_at":"2001-01-01T00:00:00Z","updated_at":"2001-01-01T00:00:00Z",
        "document_id":null,"doc_type":"credit","status":"needs_review",
        "supplier_list_id":null,"supplier_name_printed":"Bob's Bins & Co","supplier_abn_printed":null,
        "invoice_number":"CN-77","ref_number":"CN-77","invoice_date":"2026-11-30","due_date":null,"po_number":null,"memo":null,
        "subtotal_cents":123456789012,"gst_cents":0,"total_cents":123456789012,
        "line_mode":"summary","page_from":2,"page_to":3,
        "extraction":{"supplier":{"name":"Bob's Bins & Co"},"lines":[{"description":"Bin hire","amount":12.5}]},
        "reader_note":"Handwritten total","confidence":"low","bank_bsb_printed":"063000","bank_account_printed":"12345678",
        "acknowledged_warnings":["total_mismatch","new_bank_details"],
        "approved_by":null,"approved_at":null,"posted_by":null,"posted_at":null,"reckon_txn_id":null,"reckon_total_cents":null,
        "post_error":null,"discard_reason":null,"created_by":null}$j$,
    $j$[{"position":1,"description":"Second","quantity":2.5,"unit_price":1.23456,"amount_ex_cents":-309,"gst_cents":0,"tax_code":"NCF","target":"item","account_list_id":null,"item_list_id":"I-1","class_list_id":null},
        {"position":0,"description":"First","quantity":null,"unit_price":null,"amount_ex_cents":123456789321,"gst_cents":0,"tax_code":null,"target":"account","account_list_id":"A-1","item_list_id":null,"class_list_id":"C-1"}]$j$);
  b := public.get_bill(v_id);

  perform gt_test.ok(v_id <> '11111111-1111-4111-8111-111111111111', 'create_bill makes its own id');
  perform gt_test.same((b ->> 'version')::int, 1, 'a new bill starts at version 1 whatever was sent');
  perform gt_test.ok((b ->> 'created_at')::timestamptz > now() - interval '1 hour', 'created_at is stamped by the database');
  perform gt_test.same(b ->> 'created_at', b ->> 'updated_at', 'a new bill has updated_at equal to created_at');
  perform gt_test.same(b ->> 'doc_type', 'credit', 'doc_type is stored');
  perform gt_test.same(b ->> 'supplier_name_printed', 'Bob''s Bins & Co', 'text with quotes and ampersands survives');
  perform gt_test.same(b ->> 'invoice_date', '2026-11-30', 'dates come back as yyyy-mm-dd');
  perform gt_test.same(jsonb_typeof(b -> 'total_cents'), 'number', 'cents come back as a JSON number');
  perform gt_test.same((b ->> 'total_cents')::bigint, 123456789012, 'large cent amounts are exact');
  perform gt_test.same(b -> 'acknowledged_warnings', '["total_mismatch","new_bank_details"]'::jsonb, 'acknowledged_warnings comes back as an array');
  perform gt_test.same(b -> 'extraction' -> 'lines' -> 0 ->> 'description', 'Bin hire', 'the extraction is kept as JSON');
  perform gt_test.same(b ->> 'confidence', 'low', 'confidence is stored');
  perform gt_test.same((b ->> 'page_from')::int, 2, 'page_from is stored');
  perform gt_test.same(jsonb_array_length(b -> 'lines'), 2, 'the bill has its two lines');
  perform gt_test.same(b -> 'lines' -> 0 ->> 'description', 'First', 'lines come back in position order');
  perform gt_test.same((b -> 'lines' -> 1 ->> 'amount_ex_cents')::bigint, -309::bigint, 'a negative line amount is kept');
  perform gt_test.same((b -> 'lines' -> 1 ->> 'unit_price')::numeric, 1.23456, 'a unit price keeps all its decimals');
  perform gt_test.same(b -> 'lines' -> 1 ->> 'bill_id', v_id::text, 'each line carries the bill id');
  perform gt_test.same(b -> 'lines' -> 0 ->> 'quantity', null, 'a missing quantity is null');

  perform gt_test.ok(public.get_bill('22222222-2222-4222-8222-222222222222') is null, 'get_bill is null for an id that does not exist');
  v_id := public.create_bill('{"doc_type":"bill","status":"needs_review","line_mode":"summary","acknowledged_warnings":[]}'::jsonb, '[]'::jsonb);
  perform gt_test.same(jsonb_array_length(public.get_bill(v_id) -> 'lines'), 0, 'a bill with no lines has an empty lines array');

  -- refused, and nothing half-created
  perform gt_test.same(gt_test.state_of($q$select public.create_bill('{"doc_type":"invoice","status":"needs_review","line_mode":"summary","acknowledged_warnings":[]}'::jsonb, '[]'::jsonb)$q$), '23514', 'an unknown doc_type is refused');
  perform gt_test.same(gt_test.state_of($q$select public.create_bill('{"doc_type":"bill","status":"sent","line_mode":"summary","acknowledged_warnings":[]}'::jsonb, '[]'::jsonb)$q$), '23514', 'an unknown status is refused');
  perform gt_test.same(gt_test.state_of($q$select public.create_bill('{"doc_type":"bill","status":"needs_review","line_mode":"each","acknowledged_warnings":[]}'::jsonb, '[]'::jsonb)$q$), '23514', 'an unknown line_mode is refused');
  perform gt_test.same(gt_test.state_of($q$select public.create_bill('{"doc_type":"bill","status":"needs_review","line_mode":"summary","confidence":"sure","acknowledged_warnings":[]}'::jsonb, '[]'::jsonb)$q$), '23514', 'an unknown confidence is refused');
  perform gt_test.same(gt_test.state_of($q$select public.create_bill('{"doc_type":"bill","line_mode":"summary","acknowledged_warnings":[]}'::jsonb, '[]'::jsonb)$q$), '23502', 'a bill with no status is refused');
  perform gt_test.same(gt_test.state_of($q$select public.create_bill('{"doc_type":"bill","status":"needs_review","line_mode":"summary","acknowledged_warnings":[],"total_cents":12.5}'::jsonb, '[]'::jsonb)$q$), '22P02', 'a total that is not whole cents is refused');
  perform gt_test.same(gt_test.state_of($q$select public.create_bill('{"doc_type":"bill","status":"needs_review","line_mode":"summary","acknowledged_warnings":[],"invoice_date":"2026-02-30"}'::jsonb, '[]'::jsonb)$q$), '22008', 'a date that does not exist is refused');
  perform gt_test.same(gt_test.state_of($q$select public.create_bill('{"doc_type":"bill","status":"posted","line_mode":"summary","acknowledged_warnings":[]}'::jsonb, '[]'::jsonb)$q$), '23514', 'a bill cannot be posted without a Reckon transaction id');
  perform gt_test.same(gt_test.state_of($q$select public.create_bill('{"doc_type":"bill","status":"needs_review","line_mode":"summary","acknowledged_warnings":[],"document_id":"33333333-3333-4333-8333-333333333333"}'::jsonb, '[]'::jsonb)$q$), '23503', 'a bill cannot point at a document that does not exist');
  perform gt_test.same(gt_test.state_of($q$select public.create_bill('{"doc_type":"bill","status":"needs_review","line_mode":"summary","acknowledged_warnings":[]}'::jsonb, null)$q$), '22023', 'create_bill needs a lines array');
  perform gt_test.same(gt_test.state_of($q$select public.create_bill('{"doc_type":"bill","status":"needs_review","line_mode":"summary","acknowledged_warnings":[],"memo":"half"}'::jsonb,
      '[{"position":0,"description":"a","amount_ex_cents":1,"gst_cents":0,"target":"account"},{"position":0,"description":"b","amount_ex_cents":1,"gst_cents":0,"target":"account"}]'::jsonb)$q$), '23505', 'two lines in the same position are refused');
  perform gt_test.same(gt_test.state_of($q$select public.create_bill('{"doc_type":"bill","status":"needs_review","line_mode":"summary","acknowledged_warnings":[],"memo":"half"}'::jsonb,
      '[{"position":0,"description":"a","amount_ex_cents":1,"gst_cents":0,"target":"stock"}]'::jsonb)$q$), '23514', 'an unknown line target is refused');
  perform gt_test.same(gt_test.state_of($q$select public.create_bill('{"doc_type":"bill","status":"needs_review","line_mode":"summary","acknowledged_warnings":[],"memo":"half"}'::jsonb,
      '[{"position":0,"description":"a","gst_cents":0,"target":"account"}]'::jsonb)$q$), '23502', 'a line with no amount is refused');
  perform gt_test.same(gt_test.state_of($q$select public.create_bill('{"doc_type":"bill","status":"needs_review","line_mode":"summary","acknowledged_warnings":[],"memo":"half"}'::jsonb,
      '[{"position":-1,"description":"a","amount_ex_cents":1,"gst_cents":0,"target":"account"}]'::jsonb)$q$), '23514', 'a negative line position is refused');
  perform gt_test.same((select count(*) from public.bills where memo = 'half'), 0::bigint, 'a bill whose lines are refused is not created at all');

  perform gt_test.act_as_owner();
end $$;

-- start again from the seeded data
rollback;
begin;
select gt_test.seed();

-- ---------------------------------------------------------------------------
-- save_bill
-- ---------------------------------------------------------------------------
do $$
declare
  v_id uuid := gt_test.seed_bill();
  b jsonb;
  v_line_ids uuid[];
  s text;
begin
  -- make "last changed" old, so the stamp put on by a save can be told apart
  alter table public.bills disable trigger bills_set_updated_at;
  update public.bills set created_at = '2020-01-01T00:00:00Z', updated_at = '2020-01-01T00:00:00Z' where id = v_id;
  alter table public.bills enable trigger bills_set_updated_at;
  select array_agg(id order by position) into v_line_ids from public.bill_lines where bill_id = v_id;

  perform gt_test.act_as('service_role');

  -- a good save: present keys applied, absent keys left alone, null clears, anything a reviewer may not change is ignored
  b := public.save_bill(v_id, 1,
    $j${"invoice_number":"INV-1001A","ref_number":"INV-1001A","due_date":null,"memo":"Checked","total_cents":11550,
        "doc_type":"credit","line_mode":"summary","acknowledged_warnings":["total_mismatch"],
        "status":"posted","version":99,"reckon_txn_id":"FAKE-1","approved_by":"00000000-0000-4000-8000-0000000000b1",
        "created_at":"1999-01-01T00:00:00Z","supplier_name_printed":"Somebody Else","extraction":{"x":1},"id":"11111111-1111-4111-8111-111111111111"}$j$,
    null);
  perform gt_test.same((b ->> 'version')::int, 2, 'a save takes the version from 1 to 2');
  perform gt_test.same(b ->> 'id', v_id::text, 'the id cannot be changed by a save');
  perform gt_test.same(b ->> 'invoice_number', 'INV-1001A', 'invoice_number is changed');
  perform gt_test.same(b ->> 'ref_number', 'INV-1001A', 'ref_number is changed');
  perform gt_test.same(b ->> 'memo', 'Checked', 'memo is changed');
  perform gt_test.same(b ->> 'due_date', null, 'a null in the changes clears the column');
  perform gt_test.same(b ->> 'invoice_date', '2026-12-01', 'a column that is not in the changes is left alone');
  perform gt_test.same((b ->> 'total_cents')::bigint, 11550::bigint, 'total_cents is changed');
  perform gt_test.same((b ->> 'subtotal_cents')::bigint, 10000::bigint, 'subtotal_cents is left alone');
  perform gt_test.same(b ->> 'doc_type', 'credit', 'doc_type is changed');
  perform gt_test.same(b ->> 'line_mode', 'summary', 'line_mode is changed');
  perform gt_test.same(b -> 'acknowledged_warnings', '["total_mismatch"]'::jsonb, 'acknowledged_warnings is changed');
  perform gt_test.same(b ->> 'supplier_list_id', 'S-1', 'supplier_list_id is left alone');
  perform gt_test.same(b ->> 'status', 'needs_review', 'a save cannot set a status of its own choosing');
  perform gt_test.same(b ->> 'approved_version', null, 'a save cannot set the version approved');
  perform gt_test.same(b ->> 'reckon_txn_id', null, 'a save cannot set the Reckon transaction id');
  perform gt_test.same(b ->> 'approved_by', null, 'a save cannot set who approved');
  perform gt_test.same(b ->> 'supplier_name_printed', 'ACME PACKAGING', 'a save cannot change what was printed');
  perform gt_test.same(b ->> 'extraction', null, 'a save cannot change the extraction');
  perform gt_test.same((b ->> 'created_at')::timestamptz, '2020-01-01T00:00:00Z'::timestamptz, 'a save cannot change created_at');
  perform gt_test.same((b ->> 'updated_at')::timestamptz, now(), 'a save stamps updated_at');
  perform gt_test.same((select array_agg(id order by position) from public.bill_lines where bill_id = v_id), v_line_ids, 'with no lines given, the lines are left exactly as they were');
  perform gt_test.same(jsonb_array_length(b -> 'lines'), 2, 'the saved bill comes back with its lines');

  -- a stale version is refused with GT001 and changes nothing
  perform gt_test.same(gt_test.state_of(format($q$select public.save_bill(%L, 1, '{"memo":"late"}'::jsonb, '[]'::jsonb)$q$, v_id)), 'GT001', 'a stale version raises GT001');
  perform gt_test.same(gt_test.message_of(format($q$select public.save_bill(%L, 1, '{"memo":"late"}'::jsonb, null)$q$, v_id)),
                       'This bill was changed by someone else. Reload it and try again.', 'the stale-version message is in plain words');
  perform gt_test.same(gt_test.state_of(format($q$select public.save_bill(%L, 3, '{"memo":"early"}'::jsonb, null)$q$, v_id)), 'GT001', 'a version from the future raises GT001 too');
  perform gt_test.same(gt_test.state_of(format($q$select public.save_bill(%L, null, '{"memo":"none"}'::jsonb, null)$q$, v_id)), 'GT001', 'no version at all raises GT001');
  b := public.get_bill(v_id);
  perform gt_test.same(b ->> 'memo', 'Checked', 'a refused save leaves the bill as it was');
  perform gt_test.same((b ->> 'version')::int, 2, 'a refused save does not move the version');
  perform gt_test.same(jsonb_array_length(b -> 'lines'), 2, 'a refused save leaves the lines');

  -- replacing the lines
  b := public.save_bill(v_id, 2, '{}'::jsonb,
    $j$[{"position":0,"description":"Only line","quantity":1,"unit_price":105,"amount_ex_cents":10500,"gst_cents":1050,"tax_code":"NCG","target":"item","account_list_id":null,"item_list_id":"I-1","class_list_id":null}]$j$);
  perform gt_test.same((b ->> 'version')::int, 3, 'a save that only replaces the lines still moves the version');
  perform gt_test.same(jsonb_array_length(b -> 'lines'), 1, 'the lines are replaced');
  perform gt_test.same(b -> 'lines' -> 0 ->> 'description', 'Only line', 'the new line is there');
  perform gt_test.same(b ->> 'memo', 'Checked', 'empty changes leave the bill fields alone');
  perform gt_test.ok(not (b -> 'lines' -> 0 ->> 'id')::uuid = any (v_line_ids), 'replaced lines get new ids');

  -- bad lines: the whole save is refused, bill fields included
  s := gt_test.state_of(format($q$select public.save_bill(%L, 3, '{"memo":"should not stick"}'::jsonb,
        '[{"position":0,"description":"a","amount_ex_cents":1,"gst_cents":0,"target":"account"},{"position":0,"description":"b","amount_ex_cents":1,"gst_cents":0,"target":"account"}]'::jsonb)$q$, v_id));
  perform gt_test.same(s, '23505', 'a save with two lines in the same position is refused');
  b := public.get_bill(v_id);
  perform gt_test.same(b ->> 'memo', 'Checked', 'a save refused for its lines changes nothing on the bill');
  perform gt_test.same((b ->> 'version')::int, 3, 'a save refused for its lines does not move the version');
  perform gt_test.same(b -> 'lines' -> 0 ->> 'description', 'Only line', 'a save refused for its lines keeps the old lines');
  perform gt_test.same(gt_test.state_of(format($q$select public.save_bill(%L, 3, '{"doc_type":null}'::jsonb, null)$q$, v_id)), '23502', 'doc_type cannot be cleared');
  perform gt_test.same(gt_test.state_of(format($q$select public.save_bill(%L, 3, '{"line_mode":"each"}'::jsonb, null)$q$, v_id)), '23514', 'an unknown line_mode is refused');
  perform gt_test.same(gt_test.state_of(format($q$select public.save_bill(%L, 3, '{"gst_cents":"ten"}'::jsonb, null)$q$, v_id)), '22P02', 'cents that are not a number are refused');
  perform gt_test.same(gt_test.state_of(format($q$select public.save_bill(%L, 3, '{"invoice_date":"31/12/2026"}'::jsonb, null)$q$, v_id)), '22008', 'a date that is not yyyy-mm-dd is refused');
  perform gt_test.same(gt_test.state_of(format($q$select public.save_bill(%L, 3, '[1,2]'::jsonb, null)$q$, v_id)), '22023', 'changes that are not an object are refused');
  perform gt_test.same(gt_test.state_of(format($q$select public.save_bill(%L, 3, '{}'::jsonb, '{"position":0}'::jsonb)$q$, v_id)), '22023', 'lines that are not an array are refused');
  perform gt_test.same(gt_test.state_of($q$select public.save_bill('22222222-2222-4222-8222-222222222222', 1, '{}'::jsonb, null)$q$), 'GT003', 'saving a bill that does not exist raises GT003');

  -- emptying the lines
  b := public.save_bill(v_id, 3, null, '[]'::jsonb);
  perform gt_test.same(jsonb_array_length(b -> 'lines'), 0, 'an empty array removes every line');
  perform gt_test.same((b ->> 'version')::int, 4, 'and the version moves on');

  perform gt_test.act_as_owner();
end $$;

-- start again from the seeded data
rollback;
begin;
select gt_test.seed();

-- ---------------------------------------------------------------------------
-- Status: which statuses can be saved (GT002 otherwise), and the conditional status change
-- ---------------------------------------------------------------------------
do $$
declare
  v_id uuid := gt_test.seed_bill();
  st text;
  n bigint;
  b jsonb;
begin
  perform gt_test.act_as('service_role');

  -- the server's status change: one statement, which only moves the bill if it is still in one of the "from" statuses.
  -- Approving records the version that was approved.
  n := gt_test.changed(format($q$update public.bills set status = 'approved', approved_by = %L, approved_at = now(), approved_version = version where id = %L and status = any (array['needs_review'])$q$, gt_test.staff_admin(), v_id));
  perform gt_test.same(n, 1::bigint, 'needs_review -> approved moves the bill');
  n := gt_test.changed(format($q$update public.bills set status = 'approved' where id = %L and status = any (array['needs_review'])$q$, v_id));
  perform gt_test.same(n, 0::bigint, 'the same change a second time finds nothing to move');
  perform gt_test.same((select version from public.bills where id = v_id), 1, 'a status change does not move the version');

  -- an approval never outlives a change: saving an approved bill puts it back to be checked, in the same step
  b := public.save_bill(v_id, 1, '{"memo":"approved edit"}'::jsonb, null);
  perform gt_test.same((b ->> 'version')::int, 2, 'an approved bill can still be saved');
  perform gt_test.same(b ->> 'status', 'needs_review', 'saving an approved bill puts it back to needs_review');
  perform gt_test.same(b ->> 'approved_by', null, 'saving an approved bill clears who approved it');
  perform gt_test.same(b ->> 'approved_at', null, 'saving an approved bill clears when it was approved');
  perform gt_test.same(b ->> 'approved_version', null, 'saving an approved bill clears the version approved');
  perform gt_test.same((select count(*) from public.claim_bill(v_id)), 0::bigint, 'a bill changed after it was approved is not claimed for sending');
  perform gt_test.same((select status from public.bills where id = v_id), 'needs_review', 'and it stays where it was');

  -- nothing can put a bill on its way to Reckon unless it is approved exactly as it stands
  perform gt_test.same(gt_test.state_of(format($q$update public.bills set status = 'posting' where id = %L$q$, v_id)), '23514', 'a bill that is not approved cannot become posting');
  -- src/lib/repo/supabase.ts tells this refusal from any other by the constraint's name in the message
  perform gt_test.ok(position('bills_sending_as_approved' in gt_test.message_of(format($q$update public.bills set status = 'posting' where id = %L$q$, v_id))) > 0,
                     'the refusal names the bills_sending_as_approved constraint');
  update public.bills set status = 'approved', approved_by = gt_test.staff_admin(), approved_at = now(), approved_version = 1 where id = v_id;
  perform gt_test.same(gt_test.state_of(format($q$update public.bills set status = 'posting' where id = %L$q$, v_id)), '23514', 'a bill approved at an earlier version cannot become posting');
  perform gt_test.same((select count(*) from public.claim_bill(v_id)), 0::bigint, 'a bill approved at an earlier version is not claimed');
  perform gt_test.same((select status from public.bills where id = v_id), 'approved', 'a claim that is refused changes nothing');
  perform gt_test.same(gt_test.state_of(format($q$update public.bills set approved_version = 0 where id = %L$q$, v_id)), '23514', 'the version approved cannot be less than one');

  -- claim_bill: the start of a send
  update public.bills set approved_version = version, post_error = 'left over' where id = v_id;
  perform gt_test.same((select count(*) from public.claim_bill(v_id)), 1::bigint, 'approved -> posting: a bill approved as it stands is claimed');
  perform gt_test.same((select status from public.bills where id = v_id), 'posting', 'a claimed bill is posting');
  perform gt_test.same((select post_error from public.bills where id = v_id), null, 'claiming clears the reason left by an earlier send');
  perform gt_test.same((select count(*) from public.claim_bill(v_id)), 0::bigint, 'a second sender finds the bill already taken');
  perform gt_test.same((select count(*) from public.claim_bill('22222222-2222-4222-8222-222222222222')), 0::bigint, 'claiming a bill that does not exist claims nothing');
  foreach st in array array['needs_review', 'post_unknown', 'posted', 'discarded'] loop
    update public.bills set status = st, reckon_txn_id = case when st = 'posted' then 'TXN-1' end where id = v_id;
    perform gt_test.same((select count(*) from public.claim_bill(v_id)), 0::bigint, format('a %s bill is not claimed', st));
  end loop;
  update public.bills set status = 'post_failed', reckon_txn_id = null, approved_at = null where id = v_id;
  perform gt_test.same((select count(*) from public.claim_bill(v_id)), 0::bigint, 'a bill with no approval on record is not claimed');
  update public.bills set approved_at = now() where id = v_id;
  perform gt_test.same((select count(*) from public.claim_bill(v_id)), 1::bigint, 'post_failed -> posting: a bill Reckon did not take, unchanged since it was approved, is claimed');

  foreach st in array array['posting', 'post_unknown', 'posted', 'discarded'] loop
    update public.bills set status = st, reckon_txn_id = case when st = 'posted' then 'TXN-1' end where id = v_id;
    perform gt_test.same(gt_test.state_of(format($q$select public.save_bill(%L, 2, '{"memo":"too late"}'::jsonb, '[]'::jsonb)$q$, v_id)), 'GT002', format('a %s bill cannot be saved (GT002)', st));
    perform gt_test.same((select memo from public.bills where id = v_id), 'approved edit', format('a %s bill is left as it was', st));
    perform gt_test.same((select count(*) from public.bill_lines where bill_id = v_id), 2::bigint, format('a %s bill keeps its lines', st));
  end loop;
  perform gt_test.ok(gt_test.message_of(format($q$select public.save_bill(%L, 2, '{}'::jsonb, null)$q$, v_id)) like 'This bill can no longer be changed%', 'the GT002 message is in plain words');
  -- a stale version on a bill that also cannot be saved reports the stale version first
  perform gt_test.same(gt_test.state_of(format($q$select public.save_bill(%L, 1, '{}'::jsonb, null)$q$, v_id)), 'GT001', 'a stale version is reported before the status');

  -- a bill Reckon did not take can be corrected, and then it too has to be approved again before it can be sent
  update public.bills set status = 'post_failed', reckon_txn_id = null where id = v_id;
  b := public.save_bill(v_id, 2, '{"memo":"fixed"}'::jsonb, null);
  perform gt_test.same((b ->> 'version')::int, 3, 'a post_failed bill can be saved');
  perform gt_test.same(b ->> 'status', 'needs_review', 'saving a post_failed bill puts it back to needs_review');
  perform gt_test.same(b ->> 'approved_version', null, 'saving a post_failed bill clears the version approved');
  perform gt_test.same(b ->> 'approved_at', null, 'saving a post_failed bill clears when it was approved');
  perform gt_test.same((select count(*) from public.claim_bill(v_id)), 0::bigint, 'a post_failed bill that was changed is not claimed for sending');
  update public.bills set status = 'post_failed' where id = v_id;
  perform gt_test.same((select count(*) from public.claim_bill(v_id)), 0::bigint, 'whatever its status says, a bill with no version approved is not claimed');

  perform gt_test.same(gt_test.state_of(format($q$update public.bills set status = 'posted' where id = %L$q$, v_id)), '23514', 'a bill cannot become posted without a Reckon transaction id');
  perform gt_test.same(gt_test.state_of(format($q$update public.bills set status = 'posted', reckon_txn_id = '' where id = %L$q$, v_id)), '23514', 'an empty Reckon transaction id does not count');
  -- src/lib/repo/supabase.ts tells this refusal from any other by the constraint's name in the message
  perform gt_test.ok(position('bills_posted_has_txn' in gt_test.message_of(format($q$update public.bills set status = 'posted' where id = %L$q$, v_id))) > 0,
                     'the refusal names the bills_posted_has_txn constraint');
  perform gt_test.same(gt_test.state_of(format($q$update public.bills set status = 'posted' where id = %L and status = any (array['approved'])$q$, v_id)), '00000',
                       'a change to posted that finds the bill somewhere else is not an error: nothing is moved');
  perform gt_test.same((select status from public.bills where id = v_id), 'post_failed', 'and the bill is left where it was');
  perform gt_test.same(gt_test.state_of(format($q$update public.bills set status = 'posted', reckon_txn_id = '1A2B-1700000000', reckon_total_cents = 11000, posted_at = now() where id = %L$q$, v_id)), '00000', 'a bill becomes posted with its Reckon transaction id');
  perform gt_test.same(gt_test.state_of(format($q$update public.bills set status = 'finished' where id = %L$q$, v_id)), '23514', 'an unknown status is refused');

  perform gt_test.act_as_owner();
end $$;

-- start again from the seeded data
rollback;
begin;
select gt_test.seed();

-- ---------------------------------------------------------------------------
-- list_bills, bill_status_counts, find_bills_by_supplier_ref
-- ---------------------------------------------------------------------------
do $$
declare
  v_seed uuid := gt_test.seed_bill();
  v_b2 uuid; v_b3 uuid; v_b4 uuid;
  l jsonb;
begin
  perform gt_test.act_as('service_role');
  v_b2 := public.create_bill('{"doc_type":"bill","status":"approved","line_mode":"summary","acknowledged_warnings":[],"supplier_list_id":"S-1","supplier_name_printed":"Acme","invoice_number":"A_50%","ref_number":"  inv-1001 "}'::jsonb, '[]'::jsonb);
  v_b3 := public.create_bill('{"doc_type":"bill","status":"discarded","line_mode":"summary","acknowledged_warnings":[],"supplier_list_id":"S-1","supplier_name_printed":"Acme","invoice_number":"INV-1001","ref_number":"INV-1001"}'::jsonb, '[]'::jsonb);
  v_b4 := public.create_bill('{"doc_type":"bill","status":"needs_review","line_mode":"summary","acknowledged_warnings":[],"supplier_list_id":"S-UNKNOWN","supplier_name_printed":"Zed Transport","invoice_number":"Z-9","ref_number":"INV-1001"}'::jsonb, '[]'::jsonb);
  perform gt_test.act_as_owner();
  -- spread the bills out in time: seed oldest, then b2, b3, b4 newest
  alter table public.bills disable trigger bills_set_updated_at;
  update public.bills set created_at = '2026-12-01T00:00:00Z' where id = v_seed;
  update public.bills set created_at = '2026-12-02T00:00:00Z' where id = v_b2;
  update public.bills set created_at = '2026-12-03T00:00:00Z' where id = v_b3;
  update public.bills set created_at = '2026-12-04T00:00:00Z' where id = v_b4;
  alter table public.bills enable trigger bills_set_updated_at;
  perform gt_test.act_as('service_role');

  l := public.list_bills();
  perform gt_test.same(jsonb_typeof(l), 'array', 'list_bills returns one JSON array');
  perform gt_test.same((select array_agg(e ->> 'id') from jsonb_array_elements(l) e), array[v_b4::text, v_b3::text, v_b2::text, v_seed::text], 'list_bills is newest first');
  perform gt_test.same(l -> 3 ->> 'supplier_name', 'Acme Packaging Pty Ltd', 'a matched bill shows the supplier''s name in Reckon');
  perform gt_test.same(l -> 0 ->> 'supplier_name', 'Zed Transport', 'a bill whose supplier is not in the Reckon copy shows the printed name');
  perform gt_test.same(l -> 3 ->> 'document_file_name', 'invoice.pdf', 'a bill shows the file name of its document');
  perform gt_test.same(l -> 0 ->> 'document_file_name', null, 'a bill with no document has a null file name');
  perform gt_test.same((l -> 3 ->> 'total_cents')::bigint, 11000::bigint, 'list rows carry the bill fields');
  perform gt_test.ok(not (l -> 3) ? 'lines', 'list rows do not carry the lines');

  perform gt_test.same(jsonb_array_length(public.list_bills(p_status => array['needs_review'])), 2, 'filter by one status');
  perform gt_test.same(jsonb_array_length(public.list_bills(p_status => array['approved','discarded'])), 2, 'filter by several statuses');
  perform gt_test.same(jsonb_array_length(public.list_bills(p_status => array[]::text[])), 0, 'an empty status list matches nothing');
  perform gt_test.same(jsonb_array_length(public.list_bills(p_supplier => 'S-1')), 3, 'filter by supplier');
  perform gt_test.same(jsonb_array_length(public.list_bills(p_status => array['needs_review'], p_supplier => 'S-1')), 1, 'filters combine');
  perform gt_test.same(jsonb_array_length(public.list_bills(p_search => 'packaging pty')), 3, 'search matches the supplier name in Reckon, ignoring case');
  perform gt_test.same(jsonb_array_length(public.list_bills(p_search => 'ZED')), 1, 'search matches the printed name');
  -- the lists show the Ref No., so the search covers it as well as the invoice number the reader saw
  perform gt_test.same(jsonb_array_length(public.list_bills(p_search => 'inv-10')), 4, 'search matches the invoice number and the Ref No.');
  perform gt_test.same((select array_agg(e ->> 'id') from jsonb_array_elements(public.list_bills(p_search => 'inv-10', p_status => array['approved'])) e), array[v_b2::text], 'search finds a bill by its Ref No. alone (b2''s invoice number is A_50%)');
  perform gt_test.same((select array_agg(e ->> 'id') from jsonb_array_elements(public.list_bills(p_search => 'z-9')) e), array[v_b4::text], 'search finds a bill by its invoice number alone (b4''s Ref No. is INV-1001)');
  perform gt_test.same(jsonb_array_length(public.list_bills(p_search => '_50%')), 1, 'search treats % and _ as ordinary characters');
  perform gt_test.same(jsonb_array_length(public.list_bills(p_search => '%')), 1, 'a lone % only matches a real %');
  perform gt_test.same(jsonb_array_length(public.list_bills(p_search => 'no such thing')), 0, 'search with no match is empty');
  perform gt_test.same(jsonb_array_length(public.list_bills(p_search => '')), 4, 'an empty search matches everything');
  perform gt_test.same((select array_agg(e ->> 'id') from jsonb_array_elements(public.list_bills(p_limit => 2)) e), array[v_b4::text, v_b3::text], 'limit takes the newest');
  perform gt_test.same((select array_agg(e ->> 'id') from jsonb_array_elements(public.list_bills(p_limit => 2, p_offset => 1)) e), array[v_b3::text, v_b2::text], 'offset skips from the newest');
  perform gt_test.same(jsonb_array_length(public.list_bills(p_offset => 10)), 0, 'an offset past the end is empty');

  perform gt_test.same((select jsonb_object_agg(c.status, c.count) from public.bill_status_counts() c),
                       '{"needs_review":2,"approved":1,"discarded":1}'::jsonb, 'bill_status_counts counts by status');

  -- the duplicate check
  perform gt_test.same((select array_agg(e ->> 'id') from jsonb_array_elements(public.find_bills_by_supplier_ref('S-1', 'INV-1001')) e),
                       array[v_b2::text, v_seed::text], 'same supplier and Ref No.: found whatever the case or spacing, newest first, discarded left out');
  perform gt_test.same((select array_agg(e ->> 'id') from jsonb_array_elements(public.find_bills_by_supplier_ref('S-1', E'\tInv-1001\n')) e),
                       array[v_b2::text, v_seed::text], 'the Ref No. asked for is trimmed and compared without case too');
  perform gt_test.same((select array_agg(e ->> 'id') from jsonb_array_elements(public.find_bills_by_supplier_ref('S-1', 'INV-1001', v_seed)) e),
                       array[v_b2::text], 'the bill being checked can be left out');
  perform gt_test.same(public.find_bills_by_supplier_ref('S-1', 'INV-100'), '[]'::jsonb, 'part of a Ref No. is not a match');
  perform gt_test.same(public.find_bills_by_supplier_ref('S-2', 'INV-1001'), '[]'::jsonb, 'another supplier with the same Ref No. is not a match');
  perform gt_test.same(public.find_bills_by_supplier_ref('S-1', '   '), '[]'::jsonb, 'a blank Ref No. matches nothing');
  perform gt_test.same(public.find_bills_by_supplier_ref('S-1', null), '[]'::jsonb, 'no Ref No. matches nothing');
  perform gt_test.same((public.find_bills_by_supplier_ref('S-1', 'INV-1001') -> 1 ->> 'total_cents')::bigint, 11000::bigint, 'matches come back as whole bills');

  perform gt_test.act_as_owner();
end $$;

-- start again from the seeded data
rollback;
begin;
select gt_test.seed();

-- deleting a bill takes its lines with it, but a bill that has been sent or has history cannot be deleted
do $$
declare
  v_id uuid := gt_test.seed_bill();
  v_plain uuid;
begin
  v_plain := public.create_bill('{"doc_type":"bill","status":"needs_review","line_mode":"summary","acknowledged_warnings":[]}'::jsonb,
                                '[{"position":0,"description":"a","amount_ex_cents":1,"gst_cents":0,"target":"account"}]'::jsonb);
  delete from public.bills where id = v_plain;
  perform gt_test.same((select count(*) from public.bill_lines where bill_id = v_plain), 0::bigint, 'deleting a bill deletes its lines');
  perform gt_test.same(gt_test.state_of(format('delete from public.bills where id = %L', v_id)), '23503', 'a bill with send attempts or history cannot be deleted');
  perform gt_test.same(gt_test.state_of('delete from public.documents'), '23503', 'a document with bills cannot be deleted');
  perform gt_test.same(gt_test.state_of(format('delete from public.staff where id = %L', gt_test.staff_user())), '23503', 'a staff member with history cannot be deleted (make them inactive instead)');
end $$;

rollback;
