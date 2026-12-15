-- Scheduled calls from the database to the app (pg_cron + pg_net). Run this once in the Supabase SQL editor, after
-- schema.sql and after the app is live on its own domain, and again whenever it changes: it removes its own jobs
-- first, so running it twice does no harm.
--
-- BEFORE RUNNING, replace the two placeholders in BOTH jobs below:
--   https://YOUR-SITE-URL   the app's own domain, https, with no slash on the end: https://bills.gtchickens.com
--                           Never a .vercel.app address or a preview address. Vercel sends calls to those on to the
--                           custom domain (a 307 or 308 redirect), and a call sent on that way arrives without its
--                           secret, so the app turns every one away.
--   CRON_SECRET             the value of the CRON_SECRET setting on Vercel (keep the word "Bearer " in front of it)
-- Both jobs call POST /api/cron, which does nothing for a caller that does not send that secret.
--
-- Make the secret with:   openssl rand -hex 32
-- That gives 64 letters and digits, nothing that needs escaping inside the quotes below. Put the same value in the
-- CRON_SECRET setting on Vercel (and redeploy), then here.
--
-- The check at the end of this file looks at what was typed. If a placeholder is still there, if the address is a
-- .vercel.app one, is not https or ends in a slash, if the secret is not a long run of letters and digits, or if the
-- two jobs differ, it stops with a message saying what to change, and the whole run is undone: nothing is scheduled.
--
-- CHECKING THAT THE CALLS GET THROUGH. When the check passes, this file sends one harmless "tick" call to the app
-- straight away. A few seconds later, look at what the app answered:
--
--   select created, status_code, error_msg, left(content::text, 200) from net._http_response order by created desc limit 5;
--
--   200                 right: the calls get through.
--   307 or 308          the address is redirected (a .vercel.app or preview address, or a domain Vercel sends on to
--                       another one): use the custom domain itself, https://bills.gtchickens.com, and run this again.
--   401, and the answer says "This address is for the app's scheduled jobs only"
--                       the secret here does not match the CRON_SECRET setting on Vercel (or Vercel has not been
--                       redeployed since it was set).
--   401 or 403 with any other answer (a Vercel sign-in page)
--                       the address is a protected .vercel.app or preview address: use the custom domain.
--   404, or no status_code and an error_msg
--                       the address is wrong.
-- Do not go by cron.job_run_details: it says "succeeded" as soon as the call has been queued, even when the app turned
-- it away or the address was wrong. net._http_response keeps what the app answered for about 6 hours. To send another
-- "tick" call later, with the address and secret the job holds:
--
--   select net.http_post(url := substring(command from $$url := '([^']*)'$$),
--     headers := substring(command from $$headers := '([^']*)'::jsonb$$)::jsonb,
--     body := '{"job": "tick"}'::jsonb) from cron.job where jobname = 'gt-bills-tick';
--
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

-- The check described at the top. The SQL editor runs this file as one transaction, so an error here undoes
-- everything above: no job is left calling a wrong address. (The patterns below find the two values in the jobs'
-- own text, so they are checked exactly as pg_cron will send them.)
do $check$
declare
  job        record;
  address    text;
  secret     text;
  addresses  text[] := '{}';
  secrets    text[] := '{}';
  custom     constant text := 'https://bills.gtchickens.com';
  -- The two placeholders are put together from halves, so that a "Replace All" of them in the jobs above leaves this
  -- check as it is (it would otherwise refuse the right values and show the secret in its message).
  site_placeholder   constant text := 'https://YOUR' || '-SITE-URL';
  secret_placeholder constant text := 'CRON' || '_SECRET';
begin
  for job in select jobname, command from cron.job where jobname in ('gt-bills-tick', 'gt-bills-sync') order by jobname loop
    address := substring(job.command from $re$url := '(.*)/api/cron'$re$);
    secret := substring(job.command from $re$"Authorization": "Bearer ([^"]*)"$re$);
    if address is null or secret is null then
      raise exception 'The job % has lost its address or its "Authorization": "Bearer ..." line. Start again from a fresh copy of supabase/cron.sql.', job.jobname;
    end if;
    if position(substring(site_placeholder from 9) in address) > 0 then
      raise exception 'Replace % in both jobs with the app''s own address, %. Nothing has been scheduled.', site_placeholder, custom;
    end if;
    if address ~* '\.vercel\.app' then
      raise exception '% is a .vercel.app address. Vercel sends calls there on to the custom domain, and a call sent on that way arrives without its secret, so the app would turn every one away. Use %. Nothing has been scheduled.', address, custom;
    end if;
    if address !~* '^https://[a-z0-9-]+(\.[a-z0-9-]+)+$' then
      raise exception 'The address % is not right: it must be https:// and the domain alone, with no slash on the end, like %. Nothing has been scheduled.', address, custom;
    end if;
    if secret = secret_placeholder then
      raise exception 'Replace % in both jobs with the value of the % setting on Vercel (made with: openssl rand -hex 32). Keep "Bearer " in front of it. Nothing has been scheduled.', secret_placeholder, secret_placeholder;
    end if;
    if secret !~ '^[0-9A-Za-z]{32,}$' then
      raise exception 'The secret after "Bearer " must be the value made with openssl rand -hex 32 (64 letters and digits), exactly as in the % setting on Vercel. Nothing has been scheduled.', secret_placeholder;
    end if;
    addresses := addresses || address;
    secrets := secrets || secret;
  end loop;
  if cardinality(addresses) <> 2 then
    raise exception 'Both jobs (gt-bills-tick and gt-bills-sync) must be scheduled. Start again from a fresh copy of supabase/cron.sql.';
  end if;
  if addresses[1] <> addresses[2] or secrets[1] <> secrets[2] then
    raise exception 'The two jobs have a different address or secret. Put the same ones in both. Nothing has been scheduled.';
  end if;
  -- one harmless call now, so whoever runs this can see straight away whether the calls get through (see the top)
  perform net.http_post(
    url := addresses[1] || '/api/cron',
    headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || secrets[1]),
    body := '{"job": "tick"}'::jsonb,
    timeout_milliseconds := 60000
  );
  raise notice 'Both jobs call %/api/cron. One "tick" call has been sent: in a few seconds, check net._http_response as the top of this file says.', addresses[1];
end
$check$;
