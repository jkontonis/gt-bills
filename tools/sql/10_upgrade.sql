-- Upgrading a database that was set up before bills.approved_version existed.
--
-- The column, the backfill that runs once when it is added, and the rule "a bill is only on its way to Reckon while
-- the version approved is the version it has" all arrived after the first version of the table. This file puts the
-- database back into the old shape, with a bill in every status as the old app could have left it, applies
-- supabase/schema.sql again exactly as an owner pasting it into the SQL editor would, and checks what each of those
-- bills can do afterwards:
--   * a bill that was approved before the change can still be sent (claim_bill takes it);
--   * a bill Reckon did not take, or that was still being checked with Reckon, cannot be sent until it is approved
--     again, because the old app let such a bill be changed without a new approval;
--   * running schema.sql once more hands out no further approvals.
-- Everything happens in one transaction that is rolled back, so nothing here is left behind.
begin;
select gt_test.seed();

-- ---------------------------------------------------------------------------
-- Back to the old shape, and the bills the old app left
-- ---------------------------------------------------------------------------
alter table public.bills drop constraint bills_sending_as_approved;
alter table public.bills drop constraint bills_approved_version_ok;
alter table public.bills drop column approved_version;

insert into public.bills (id, doc_type, status, version, ref_number, approved_by, approved_at, reckon_txn_id, post_error) values
  ('aaaaaaa1-0000-4000-8000-000000000001', 'bill', 'needs_review', 2, 'UP-CHECK',   null,                    null,                      null,    null),
  ('aaaaaaa1-0000-4000-8000-000000000002', 'bill', 'approved',     3, 'UP-READY',   gt_test.staff_admin(),   now() - interval '1 day',  null,    null),
  ('aaaaaaa1-0000-4000-8000-000000000003', 'bill', 'posting',      4, 'UP-GOING',   gt_test.staff_admin(),   now() - interval '1 hour', null,    null),
  ('aaaaaaa1-0000-4000-8000-000000000004', 'bill', 'post_unknown', 5, 'UP-UNSURE',  gt_test.staff_admin(),   now() - interval '2 hour', null,    'No answer came back from Reckon.'),
  ('aaaaaaa1-0000-4000-8000-000000000005', 'bill', 'posted',       6, 'UP-DONE',    gt_test.staff_admin(),   now() - interval '3 day',  'TXN-9', null),
  ('aaaaaaa1-0000-4000-8000-000000000006', 'bill', 'post_failed',  7, 'UP-REFUSED', gt_test.staff_admin(),   now() - interval '2 day',  null,    'Reckon would not create this bill.'),
  ('aaaaaaa1-0000-4000-8000-000000000007', 'bill', 'discarded',    1, 'UP-BINNED',  null,                    null,                      null,    null),
  -- (a second approved bill, to show that a change after the upgrade still takes its approval away)
  ('aaaaaaa1-0000-4000-8000-000000000008', 'credit', 'approved',   1, 'UP-CREDIT',  gt_test.staff_user(),    now() - interval '1 day',  null,    null);

-- ---------------------------------------------------------------------------
-- The owner pastes the current schema.sql into the SQL editor
-- ---------------------------------------------------------------------------
\ir ../../supabase/schema.sql

do $$
declare
  ready   constant uuid := 'aaaaaaa1-0000-4000-8000-000000000002';
  going   constant uuid := 'aaaaaaa1-0000-4000-8000-000000000003';
  unsure  constant uuid := 'aaaaaaa1-0000-4000-8000-000000000004';
  refused constant uuid := 'aaaaaaa1-0000-4000-8000-000000000006';
  credit  constant uuid := 'aaaaaaa1-0000-4000-8000-000000000008';
  b jsonb;
begin
  perform gt_test.same((select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'bills' and column_name = 'approved_version'), 1::bigint,
                       'schema.sql adds approved_version to a bills table that does not have it');
  perform gt_test.same((select count(*) from pg_constraint where conrelid = 'public.bills'::regclass and conname in ('bills_sending_as_approved', 'bills_approved_version_ok')), 2::bigint,
                       'and puts both of its rules in place over the bills already there');

  -- what each bill was given
  perform gt_test.same((select approved_version from public.bills where id = ready), 3, 'a bill approved before the upgrade is approved at the version it has');
  perform gt_test.same((select approved_version from public.bills where id = credit), 1, 'so is a credit note approved before the upgrade');
  perform gt_test.same((select approved_version from public.bills where id = going), 4, 'a bill on its way to Reckon during the upgrade keeps going (the rule needs its version)');
  perform gt_test.same((select approved_version from public.bills where ref_number = 'UP-DONE'), 6, 'a bill already in Reckon is recorded as approved as it stands');
  perform gt_test.same((select approved_version from public.bills where id = refused), null::integer, 'a bill Reckon did not take is NOT given an approval it may not have');
  perform gt_test.same((select approved_version from public.bills where id = unsure), null::integer, 'nor is one that was still being checked with Reckon');
  perform gt_test.same((select count(*) from public.bills where ref_number in ('UP-CHECK', 'UP-BINNED') and approved_version is not null), 0::bigint, 'nor is anything that was never approved');
  perform gt_test.same((select count(*) from public.bills where ref_number like 'UP-%' and (version, status) in ((2, 'needs_review'), (3, 'approved'), (4, 'posting'), (5, 'post_unknown'), (6, 'posted'), (7, 'post_failed'), (1, 'discarded'), (1, 'approved'))), 8::bigint,
                       'the upgrade changes no bill''s status or version');

  perform gt_test.act_as('service_role');

  -- a bill approved before the upgrade can be sent
  perform gt_test.same((select count(*) from public.claim_bill(ready)), 1::bigint, 'a bill approved before the upgrade is claimed for sending');
  perform gt_test.same((select status from public.bills where id = ready), 'posting', 'and is on its way');

  -- one Reckon did not take cannot, until it has been approved again as it stands
  perform gt_test.same((select count(*) from public.claim_bill(refused)), 0::bigint, 'a bill Reckon did not take before the upgrade is not claimed for sending');
  perform gt_test.same((select status from public.bills where id = refused), 'post_failed', 'it stays where it was, with its reason');
  perform gt_test.same(gt_test.state_of(format($q$update public.bills set status = 'posting' where id = %L$q$, refused)), '23514', 'and nothing else can put it on its way either');
  update public.bills set status = 'approved', approved_by = gt_test.staff_user(), approved_at = now(), approved_version = version where id = refused;
  perform gt_test.same((select count(*) from public.claim_bill(refused)), 1::bigint, 'once it has been approved again as it stands, it is claimed');

  -- one that was still being checked: if Reckon turns out not to have it, it too needs a new approval
  update public.bills set status = 'post_failed' where id = unsure;
  perform gt_test.same((select count(*) from public.claim_bill(unsure)), 0::bigint, 'a bill that was unconfirmed at the upgrade and then found not to be in Reckon is not claimed');

  -- and a change to a bill approved before the upgrade takes its approval away, like any other
  b := public.save_bill(credit, 1, '{"memo":"changed after the upgrade"}'::jsonb, null);
  perform gt_test.same(b ->> 'status', 'needs_review', 'saving a bill approved before the upgrade puts it back to needs_review');
  perform gt_test.same(b ->> 'approved_version', null, 'and clears the version approved');
  perform gt_test.same((select count(*) from public.claim_bill(credit)), 0::bigint, 'so it is not claimed for sending');

  perform gt_test.act_as_owner();
  -- for the second run: a bill marked approved with no version on record (an old copy of the app approved it between the two runs)
  update public.bills set status = 'approved', approved_by = gt_test.staff_user(), approved_at = now(), approved_version = null where id = unsure;
end $$;

-- ---------------------------------------------------------------------------
-- ... and pastes it again some other day
-- ---------------------------------------------------------------------------
\ir ../../supabase/schema.sql

do $$
begin
  perform gt_test.same((select approved_version from public.bills where id = 'aaaaaaa1-0000-4000-8000-000000000004'), null::integer,
                       'running schema.sql again hands out no approvals: the backfill runs once, when the column is added');
  perform gt_test.same((select count(*) from public.bills where ref_number like 'UP-%' and approved_version is not null), 4::bigint,
                       'and every other bill keeps exactly what it had');
  perform gt_test.act_as('service_role');
  perform gt_test.same((select count(*) from public.claim_bill('aaaaaaa1-0000-4000-8000-000000000004')), 0::bigint,
                       'a bill marked approved with no version on record is not claimed for sending');
end $$;

rollback;
