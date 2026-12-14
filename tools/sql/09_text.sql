-- Text: what counts as white space around a Ref No. (ref_key), matching whatever the case of the letters,
-- accented letters included, and the characters Postgres cannot store at all.
-- Run as the service role, the way the server calls the functions.
-- (this file holds accented letters, so say how it is written whatever the terminal's own setting is)
set client_encoding = 'UTF8';
begin;
select gt_test.seed();

-- ---------------------------------------------------------------------------
-- ref_key: a Ref No. without the white space around it, in lower case
-- ---------------------------------------------------------------------------
do $$
declare
  -- every character JavaScript's trim() removes (REF_WHITE_SPACE in src/lib/repo/checks.ts is the same list)
  ws constant int[] := array[
    9, 10, 11, 12, 13, 32, 160, 5760,
    8192, 8193, 8194, 8195, 8196, 8197, 8198, 8199, 8200, 8201, 8202,
    8232, 8233, 8239, 8287, 12288, 65279];
  -- characters that look like nothing but are not white space to trim(): next line, soft hyphen, the Mongolian
  -- vowel separator, zero width space / non-joiner / joiner, word joiner
  not_ws constant int[] := array[133, 173, 6158, 8203, 8204, 8205, 8288];
  cp int;
  v_nbsp uuid; v_plain uuid; v_zero uuid;
begin
  perform gt_test.act_as('service_role');

  perform gt_test.same(cardinality(ws), 25, 'the list of white space has its 25 characters');
  foreach cp in array ws loop
    perform gt_test.same(public.ref_key(chr(cp) || 'Inv-1' || chr(cp)), 'inv-1', format('U+%s around a Ref No. is ignored', upper(lpad(to_hex(cp), 4, '0'))));
    perform gt_test.same(public.ref_key('Inv' || chr(cp) || '1'), 'inv' || chr(cp) || '1', format('U+%s inside a Ref No. is kept', upper(lpad(to_hex(cp), 4, '0'))));
  end loop;
  foreach cp in array not_ws loop
    perform gt_test.same(public.ref_key('Inv-1' || chr(cp)), 'inv-1' || chr(cp), format('U+%s is not white space: it stays', upper(lpad(to_hex(cp), 4, '0'))));
  end loop;
  perform gt_test.same(public.ref_key(E' \t\u00A0\u3000Inv-1\uFEFF\u2003\r\n'), 'inv-1', 'a mixture of white space on both sides is ignored');
  perform gt_test.same(public.ref_key(''), '', 'an empty Ref No. has an empty key');
  perform gt_test.same(public.ref_key(E'\u00A0 \u3000'), '', 'a Ref No. of nothing but white space has an empty key');
  perform gt_test.ok(public.ref_key(null) is null, 'no Ref No. has no key');

  -- the duplicate check uses it on both sides
  v_nbsp  := public.create_bill(jsonb_build_object('doc_type', 'bill', 'status', 'approved', 'line_mode', 'summary', 'acknowledged_warnings', '[]'::jsonb,
               'supplier_list_id', 'S-WS', 'ref_number', 'INV-77' || chr(160)), '[]'::jsonb);
  v_plain := public.create_bill(jsonb_build_object('doc_type', 'bill', 'status', 'needs_review', 'line_mode', 'summary', 'acknowledged_warnings', '[]'::jsonb,
               'supplier_list_id', 'S-WS', 'ref_number', 'inv-77'), '[]'::jsonb);
  v_zero  := public.create_bill(jsonb_build_object('doc_type', 'bill', 'status', 'needs_review', 'line_mode', 'summary', 'acknowledged_warnings', '[]'::jsonb,
               'supplier_list_id', 'S-WS', 'ref_number', 'INV-77' || chr(8203)), '[]'::jsonb);
  perform gt_test.same(
    (select array_agg(e ->> 'id' order by e ->> 'id') from jsonb_array_elements(public.find_bills_by_supplier_ref('S-WS', 'INV-77')) e),
    (select array_agg(x::text order by x::text) from unnest(array[v_nbsp, v_plain]) x),
    'a Ref No. stored with a non-breaking space after it is found by the plain Ref No. (and one with a zero width space is not)');
  perform gt_test.same(
    (select array_agg(e ->> 'id' order by e ->> 'id') from jsonb_array_elements(public.find_bills_by_supplier_ref('S-WS', chr(8195) || 'inv-77' || chr(65279), v_plain)) e),
    array[v_nbsp::text],
    'the Ref No. asked for is tidied the same way');
  perform gt_test.same(public.find_bills_by_supplier_ref('S-WS', chr(160) || chr(12288)), '[]'::jsonb, 'a Ref No. of nothing but white space matches nothing');

  perform gt_test.act_as_owner();
  perform gt_test.ok(pg_get_indexdef('public.bills_supplier_ref_idx'::regclass) like '%ref_key(ref_number)%', 'the duplicate-check index is built on ref_key');
  perform gt_test.ok((select p.provolatile = 'i' from pg_proc p where p.oid = 'public.ref_key(text)'::regprocedure), 'ref_key is immutable, as an index needs');
end $$;

-- ---------------------------------------------------------------------------
-- Accented letters: matching ignores their case too. This needs a database created in a UTF-8 locale, as a Supabase
-- project is; in the plain "C" locale lower() only knows A to Z. tools/check-schema.sh picks a UTF-8 locale when the
-- machine has one and says so loudly when it has not, in which case these checks are skipped.
-- ---------------------------------------------------------------------------
do $$
declare
  v_upper uuid; v_lower uuid; v_named uuid;
begin
  if lower('ÄÉÑ') is distinct from 'äéñ' then
    raise warning 'SKIPPED: this database cannot fold accented letters (locale %), so matching of accented text was not checked',
      (select datctype from pg_database where datname = current_database());
    return;
  end if;

  perform gt_test.act_as('service_role');
  perform public.sync_reckon_list('suppliers', $j$[{"list_id":"S-AE","name":"ÄRGER Müller GmbH","company_name":null,"abn":null,"terms_name":null,"is_active":true,"time_modified":null}]$j$, false);
  v_upper := public.create_bill('{"doc_type":"bill","status":"needs_review","line_mode":"summary","acknowledged_warnings":[],"supplier_list_id":"S-AE","supplier_name_printed":"Ärger Müller","invoice_number":"ÄB-9","ref_number":"ÄB-9"}'::jsonb, '[]'::jsonb);
  v_lower := public.create_bill('{"doc_type":"bill","status":"needs_review","line_mode":"summary","acknowledged_warnings":[],"supplier_list_id":"S-AE","supplier_name_printed":"Ärger Müller","invoice_number":"äb-9","ref_number":"äb-9"}'::jsonb, '[]'::jsonb);
  v_named := public.create_bill('{"doc_type":"bill","status":"needs_review","line_mode":"summary","acknowledged_warnings":[],"supplier_list_id":null,"supplier_name_printed":"CAFÉ Señor","invoice_number":"C-1","ref_number":"C-1"}'::jsonb, '[]'::jsonb);

  perform gt_test.same(public.ref_key(' ÄB-9 '), 'äb-9', 'ref_key lowers accented letters');
  perform gt_test.same(jsonb_array_length(public.find_bills_by_supplier_ref('S-AE', 'äb-9')), 2, 'a Ref No. with an accented letter is found whatever its case (asked in lower case)');
  perform gt_test.same(jsonb_array_length(public.find_bills_by_supplier_ref('S-AE', 'Äb-9')), 2, 'a Ref No. with an accented letter is found whatever its case (asked in upper case)');
  perform gt_test.same(jsonb_array_length(public.find_bills_by_supplier_ref('S-AE', 'ab-9')), 0, 'an accented letter is not the same as the plain one');

  perform gt_test.same(jsonb_array_length(public.list_bills(p_search => 'ärger')), 2, 'search finds an accented supplier name typed in lower case');
  perform gt_test.same(jsonb_array_length(public.list_bills(p_search => 'MÜLLER GMBH')), 2, 'search finds an accented supplier name typed in upper case');
  perform gt_test.same(jsonb_array_length(public.list_bills(p_search => 'café señor')), 1, 'search finds an accented printed name');
  perform gt_test.same(jsonb_array_length(public.list_bills(p_search => 'ÄB-')), 2, 'search finds an accented invoice number');
  perform gt_test.same(jsonb_array_length(public.list_bills(p_search => 'arger')), 0, 'search does not drop accents');

  perform gt_test.act_as_owner();
end $$;

-- ---------------------------------------------------------------------------
-- What Postgres cannot store. src/lib/repo/checks.ts refuses these before they are sent, naming the field; these
-- checks record that the database itself would refuse them (with a message that names nothing).
-- ---------------------------------------------------------------------------
do $$
declare
  v_whole uuid;
begin
  perform gt_test.act_as('service_role');
  perform gt_test.same(gt_test.state_of($q$select public.create_bill('{"doc_type":"bill","status":"needs_review","line_mode":"summary","acknowledged_warnings":[],"memo":"a\u0000b"}'::jsonb, '[]'::jsonb)$q$),
                       '22P05', 'the character U+0000 cannot be stored in text');
  perform gt_test.same(gt_test.state_of($q$select public.create_bill('{"doc_type":"bill","status":"needs_review","line_mode":"summary","acknowledged_warnings":[],"extraction":{"text":"a\u0000b"}}'::jsonb, '[]'::jsonb)$q$),
                       '22P05', 'nor inside the stored reading');
  perform gt_test.same(gt_test.state_of($q$select public.create_bill('{"doc_type":"bill","status":"needs_review","line_mode":"summary","acknowledged_warnings":[],"memo":"a\ud83db"}'::jsonb, '[]'::jsonb)$q$),
                       '22P02', 'half of a two-part character cannot be stored');
  -- (created in a statement of its own: get_bill is "stable", so it reads the database as it stood when the
  --  statement calling it began, and would not see a bill created inside that same statement)
  v_whole := public.create_bill('{"doc_type":"bill","status":"needs_review","line_mode":"summary","acknowledged_warnings":[],"memo":"ok 🐔","extraction":{"text":"ok 🐔"}}'::jsonb, '[]'::jsonb);
  perform gt_test.same(public.get_bill(v_whole) ->> 'memo', 'ok ' || chr(128020), 'a whole two-part character is stored as it is');
  perform gt_test.same(public.get_bill(v_whole) -> 'extraction' ->> 'text', 'ok ' || chr(128020), 'and so is one inside the stored reading');
  perform gt_test.act_as_owner();
end $$;

rollback;
