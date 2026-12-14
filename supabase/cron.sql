-- Scheduled calls from the database to the app (pg_cron + pg_net). Run this once in the Supabase SQL editor, after
-- schema.sql, and again whenever it changes: it removes its own jobs first, so running it twice does no harm.
--
-- BEFORE RUNNING, replace the two placeholders in BOTH jobs below:
--   https://YOUR-SITE-URL   the address the app is served from, with no slash on the end (for example https://gt-bills.vercel.app)
--   CRON_SECRET             the value of the CRON_SECRET setting on the hosting platform (keep the word "Bearer " in front of it)
-- Both jobs call POST /api/cron, which does nothing for a caller that does not send that secret.
create extension if not exists pg_cron;
create extension if not exists pg_net;

select cron.unschedule(jobid) from cron.job where jobname in ('gt-bills-tick', 'gt-bills-sync');

-- Every 5 minutes, but only while something is in flight: a bill being sent or not yet confirmed, a send whose answer
-- has not been settled, a request Reckon is still working on, or a document being read. The browser asks for the same
-- housekeeping every few seconds while someone has the app open; this is for when nobody does.
select cron.schedule('gt-bills-tick', '*/5 * * * *', $job$
  select net.http_post(
    url := 'https://YOUR-SITE-URL/api/cron',
    headers := '{"Content-Type": "application/json", "Authorization": "Bearer CRON_SECRET"}'::jsonb,
    body := '{"job": "tick"}'::jsonb,
    timeout_milliseconds := 60000
  )
  where exists (select 1 from public.bills b where b.status in ('posting', 'post_unknown'))
     or exists (select 1 from public.post_attempts a where a.outcome in ('sending', 'pending', 'unknown'))
     or exists (select 1 from public.reckon_connection c where c.pending_request_id is not null)
     or exists (select 1 from public.documents d where d.status = 'reading')
$job$);

-- A fresh copy of the lists from Reckon (suppliers, accounts, tax codes, items, classes) at 6:05 am Melbourne time,
-- Monday to Friday, so the day's bills are checked against what Reckon has that morning.
--
-- pg_cron keeps time in UTC, and Melbourne is 10 hours ahead of UTC in winter and 11 hours ahead during daylight
-- saving (first Sunday of October to first Sunday of April). 6:05 am in Melbourne is therefore 20:05 UTC the evening
-- before in winter and 19:05 UTC the evening before in summer. The job is scheduled at both, every day, and the
-- "where" below lets through only the one that is 6 o'clock in Melbourne on a weekday there, so nothing here needs
-- changing when the clocks do.
select cron.schedule('gt-bills-sync', '5 19,20 * * *', $job$
  select net.http_post(
    url := 'https://YOUR-SITE-URL/api/cron',
    headers := '{"Content-Type": "application/json", "Authorization": "Bearer CRON_SECRET"}'::jsonb,
    body := '{"job": "sync"}'::jsonb,
    timeout_milliseconds := 300000
  )
  where extract(hour from (now() at time zone 'Australia/Melbourne')) = 6
    and extract(isodow from (now() at time zone 'Australia/Melbourne')) between 1 and 5
$job$);
