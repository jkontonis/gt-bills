-- Stand-ins for the parts of pg_cron and pg_net that supabase/cron.sql uses, so tools/check-schema.sh can run that
-- file on a plain Postgres. Same names and arguments as the real extensions (pg_cron 1.6, pg_net 0.14):
--   cron.job (jobid, jobname, schedule, command), cron.schedule(job_name, schedule, command) -> jobid,
--   cron.unschedule(job_id) -> boolean, net.http_post(url, body, params, headers, timeout_milliseconds) -> request id.
-- Nothing here runs a job or sends anything: a scheduled job is a row in cron.job, and a call is a row in
-- net.http_request_queue, which is all the checks need to look at.
create schema if not exists cron;
create table if not exists cron.job (
  jobid    bigserial primary key,
  schedule text not null,
  command  text not null,
  jobname  text unique
);

create or replace function cron.schedule(job_name text, schedule text, command text)
returns bigint language plpgsql as $$
declare
  id bigint;
begin
  insert into cron.job (jobname, schedule, command) values (job_name, schedule, command)
  on conflict (jobname) do update set schedule = excluded.schedule, command = excluded.command
  returning jobid into id;
  return id;
end $$;

create or replace function cron.unschedule(job_id bigint)
returns boolean language plpgsql as $$
begin
  delete from cron.job where jobid = job_id;
  return found;
end $$;

create schema if not exists net;
create table if not exists net.http_request_queue (
  id                   bigserial primary key,
  method               text not null,
  url                  text not null,
  headers              jsonb not null,
  body                 jsonb,
  timeout_milliseconds integer not null
);

create or replace function net.http_post(
  url text,
  body jsonb default '{}'::jsonb,
  params jsonb default '{}'::jsonb,
  headers jsonb default '{"Content-Type": "application/json"}'::jsonb,
  timeout_milliseconds integer default 5000
) returns bigint language plpgsql as $$
declare
  id bigint;
begin
  insert into net.http_request_queue (method, url, headers, body, timeout_milliseconds)
  values ('POST', url, headers, body, timeout_milliseconds)
  returning http_request_queue.id into id;
  return id;
end $$;
