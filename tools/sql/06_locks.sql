-- Locks: one holder at a time, taken over only once expired, renewed by the holder, released only by the holder.
begin;

do $$
declare
  t0 timestamptz;
  t1 timestamptz;
begin
  perform gt_test.act_as('service_role');

  perform gt_test.same(public.acquire_lock('reckon', 'server-a', 60), true, 'a free lock is taken');
  perform gt_test.same((select owner from public.locks where name = 'reckon'), 'server-a', 'the lock records its holder');
  select expires_at into t0 from public.locks where name = 'reckon';
  perform gt_test.ok(t0 > clock_timestamp() + interval '50 seconds' and t0 <= clock_timestamp() + interval '60 seconds', 'the lock expires after its time to live');

  perform gt_test.same(public.acquire_lock('reckon', 'server-b', 60), false, 'a second owner is refused while the lock is held');
  perform gt_test.same((select owner from public.locks where name = 'reckon'), 'server-a', 'a refused attempt leaves the holder in place');
  perform gt_test.same((select expires_at from public.locks where name = 'reckon'), t0, 'a refused attempt does not move the expiry');
  perform gt_test.same(public.acquire_lock('token', 'server-b', 60), true, 'a lock with another name is separate');

  -- the holder asking again keeps the lock and renews it
  perform gt_test.same(public.acquire_lock('reckon', 'server-a', 600), true, 'the holder can take its own lock again');
  select expires_at into t1 from public.locks where name = 'reckon';
  perform gt_test.ok(t1 > t0 + interval '8 minutes', 'taking it again moves the expiry out');
  perform gt_test.same((select count(*) from public.locks where name = 'reckon'), 1::bigint, 'there is still one row for the lock');

  -- only the holder can let go
  perform public.release_lock('reckon', 'server-b');
  perform gt_test.same((select owner from public.locks where name = 'reckon'), 'server-a', 'someone else releasing the lock does nothing');
  perform gt_test.same(public.acquire_lock('reckon', 'server-b', 60), false, 'and the lock is still held');
  perform public.release_lock('reckon', 'server-a');
  perform gt_test.same((select count(*) from public.locks where name = 'reckon'), 0::bigint, 'the holder releasing the lock frees it');
  perform public.release_lock('reckon', 'server-a');
  perform public.release_lock('never-taken', 'server-a');
  perform gt_test.same(public.acquire_lock('reckon', 'server-b', 60), true, 'a released lock can be taken by someone else');

  -- expiry: a holder that died does not block for ever
  perform gt_test.act_as_owner();
  update public.locks set expires_at = clock_timestamp() - interval '1 second' where name = 'reckon';
  perform gt_test.act_as('service_role');
  perform gt_test.same(public.acquire_lock('reckon', 'server-c', 60), true, 'an expired lock is taken over');
  perform gt_test.same((select owner from public.locks where name = 'reckon'), 'server-c', 'the lock now belongs to the new owner');
  perform gt_test.ok((select expires_at > clock_timestamp() + interval '50 seconds' from public.locks where name = 'reckon'), 'the taken-over lock has a fresh expiry');
  perform gt_test.same(public.acquire_lock('reckon', 'server-b', 60), false, 'the previous holder cannot walk back in');
  perform public.release_lock('reckon', 'server-b');
  perform gt_test.same((select owner from public.locks where name = 'reckon'), 'server-c', 'the previous holder releasing late does not free the new holder''s lock');

  -- real time: a one-second lock is free again after a second
  perform gt_test.same(public.acquire_lock('short', 'server-a', 1), true, 'a one-second lock is taken');
  perform gt_test.same(public.acquire_lock('short', 'server-b', 1), false, 'and held for the moment');
  perform pg_sleep(1.1);
  perform gt_test.same(public.acquire_lock('short', 'server-b', 1), true, 'after a second it has expired and can be taken');

  -- nonsense is refused
  perform gt_test.same(gt_test.state_of($q$select public.acquire_lock('reckon', 'server-a', 0)$q$), '22023', 'a time to live of zero is refused');
  perform gt_test.same(gt_test.state_of($q$select public.acquire_lock('reckon', 'server-a', -5)$q$), '22023', 'a negative time to live is refused');
  perform gt_test.same(gt_test.state_of($q$select public.acquire_lock('reckon', 'server-a', null)$q$), '22023', 'no time to live is refused');
  perform gt_test.same(gt_test.state_of($q$select public.acquire_lock('', 'server-a', 60)$q$), '22023', 'a lock with no name is refused');
  perform gt_test.same(gt_test.state_of($q$select public.acquire_lock('reckon', '', 60)$q$), '22023', 'a lock with no owner is refused');
  perform gt_test.same(gt_test.state_of($q$select public.acquire_lock('reckon', null, 60)$q$), '22023', 'a lock with a null owner is refused');

  perform gt_test.act_as_owner();
end $$;

rollback;
