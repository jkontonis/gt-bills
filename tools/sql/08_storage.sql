-- Storage rules for the private bill-documents bucket: active staff upload and read, only admins delete,
-- nobody replaces a file, and nobody else gets anything. (On Supabase the storage API runs these statements as the
-- signed-in user; the API roles hold every privilege on storage.objects, so the rules are all that decide.)
begin;
select gt_test.seed();

insert into storage.buckets (id, name, public) values ('some-other-bucket', 'some-other-bucket', false);
insert into storage.objects (bucket_id, name) values
  ('bill-documents', '2026/12/existing-invoice.pdf'),
  ('some-other-bucket', 'not-ours.pdf');

do $$
declare
  who record;
begin
  -- not signed in
  perform gt_test.act_as('anon');
  perform gt_test.same(gt_test.rows('select * from storage.objects'), 0::bigint, 'anon sees no stored files');
  perform gt_test.same(gt_test.rows('select * from storage.buckets'), 0::bigint, 'anon sees no buckets');
  perform gt_test.same(gt_test.state_of($q$insert into storage.objects (bucket_id, name) values ('bill-documents', 'anon.pdf')$q$), '42501', 'anon cannot upload');
  perform gt_test.same(gt_test.changed('delete from storage.objects'), 0::bigint, 'anon cannot delete');

  -- signed in but not staff
  for who in
    select * from (values
      ('someone taken off the staff list', gt_test.uid_outsider()),
      ('an inactive staff member',         gt_test.uid_inactive())) v(label, uid)
  loop
    perform gt_test.act_as('authenticated', who.uid);
    perform gt_test.same(gt_test.rows('select * from storage.objects'), 0::bigint, format('%s sees no stored files', who.label));
    perform gt_test.same(gt_test.state_of($q$insert into storage.objects (bucket_id, name) values ('bill-documents', 'outsider.pdf')$q$), '42501', format('%s cannot upload', who.label));
    perform gt_test.same(gt_test.changed($q$update storage.objects set name = 'renamed.pdf'$q$), 0::bigint, format('%s cannot replace a file', who.label));
    perform gt_test.same(gt_test.changed('delete from storage.objects'), 0::bigint, format('%s cannot delete', who.label));
  end loop;

  -- active staff: upload and read in our bucket only; no replacing, no deleting
  perform gt_test.act_as('authenticated', gt_test.uid_user());
  perform gt_test.same(gt_test.state_of($q$insert into storage.objects (bucket_id, name) values ('bill-documents', '2026/12/new-invoice.pdf')$q$), '00000', 'staff can upload into bill-documents');
  perform gt_test.same(gt_test.rows('select * from storage.objects'), 2::bigint, 'staff can read the files in bill-documents, and only those');
  perform gt_test.same(gt_test.rows($q$select * from storage.objects where bucket_id <> 'bill-documents'$q$), 0::bigint, 'staff see nothing in another bucket');
  perform gt_test.same(gt_test.state_of($q$insert into storage.objects (bucket_id, name) values ('some-other-bucket', 'sneaky.pdf')$q$), '42501', 'staff cannot upload into another bucket');
  perform gt_test.same(gt_test.changed($q$update storage.objects set name = name || '.replaced'$q$), 0::bigint, 'staff cannot replace or rename a file');
  perform gt_test.same(gt_test.changed($q$update storage.objects set bucket_id = 'some-other-bucket'$q$), 0::bigint, 'staff cannot move a file to another bucket');
  perform gt_test.same(gt_test.changed('delete from storage.objects'), 0::bigint, 'staff cannot delete a file');
  perform gt_test.same(gt_test.rows('select * from storage.buckets'), 0::bigint, 'staff cannot list or change buckets');

  -- admin: can also delete, in our bucket only
  perform gt_test.act_as('authenticated', gt_test.uid_admin());
  perform gt_test.same(gt_test.rows('select * from storage.objects'), 2::bigint, 'an admin can read the files in bill-documents');
  perform gt_test.same(gt_test.changed($q$update storage.objects set name = name || '.replaced'$q$), 0::bigint, 'an admin cannot replace a file either');
  perform gt_test.same(gt_test.changed($q$delete from storage.objects where name = '2026/12/new-invoice.pdf'$q$), 1::bigint, 'an admin can delete a file');
  perform gt_test.same(gt_test.changed($q$delete from storage.objects$q$), 1::bigint, 'an admin deleting everything only reaches bill-documents');

  perform gt_test.act_as_owner();
  perform gt_test.same((select array_agg(bucket_id || '/' || name) from storage.objects), array['some-other-bucket/not-ours.pdf'], 'the file in the other bucket was never touched');
end $$;

rollback;
