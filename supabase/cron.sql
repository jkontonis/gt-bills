-- Scheduled calls from the database to the app (pg_cron + pg_net). Run this once in the Supabase SQL editor, after
-- schema.sql, and again whenever it changes: it removes its own jobs first, so running it twice does no harm.
--
-- BEFORE RUNNING, replace the two placeholders in BOTH jobs below:
--   https://YOUR-SITE-URL   the address the app is served from, with no slash on the end (for example https://gt-bills.vercel.app)
--   CRON_SECRET             the value of the CRON_SECRET setting on the hosting platform (keep the word "Bearer " in front of it)
-- Both jobs call POST /api/cron, which does nothing for a caller that does not send that secret.
--
-- Make the secret with:   openssl rand -hex 32
-- That gives 64 letters and digits, nothing that needs escaping inside the quotes below. Put the same value in the
-- CRON_SECRET setting on Vercel (and redeploy), then here.
--
-- CHECKING THAT THE CALLS GET THROUGH. Do not go by cron.job_run_details: it says "succeeded" as soon as the call has
-- been queued, even when the app turned it away or the address was wrong. What the app answered is in
-- net._http_response (kept for about 6 hours). To test straight away, send the harmless "tick" call by hand, with the
-- same address and secret as below, wait a few seconds, and look:
--
--   select net.http_post(url := 'https://YOUR-SITE-URL/api/cron',
--     headers := '{"Content-Type": "application/json", "Authorization": "Bearer CRON_SECRET"}'::jsonb,
--     body := '{"job": "tick"}'::jsonb);
--   select created, status_code, error_msg, left(content::text, 200) from net._http_response order by created desc limit 5;
--
-- status_code 200 is right. 401 means the secret here does not match the CRON_SECRET setting (or Vercel has not been
-- redeployed since it was set). An empty status_code with an error_msg, or 404, means the address is wrong.
-- After 6:05 am on the next weekday, Settings > Reckon shows when the morning copy last reached the app, and warns
-- (there and above the bills ready to send) if a weekday's copy never arrives.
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
