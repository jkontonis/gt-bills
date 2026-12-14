-- ============================================================================
-- Stand-in for Supabase on a plain Postgres 16, so supabase/schema.sql can be applied and its security rules checked
-- without a Supabase project (see tools/check-schema.sh). NEVER run this on a real Supabase project.
--
-- It provides only what schema.sql and the checks lean on:
--   * the API roles: anon, authenticated, service_role (which bypasses row-level security), and the login role
--     "authenticator" that PostgREST connects as before switching to one of the three
--   * auth.users, auth.uid(), auth.role(), auth.jwt()
--   * storage.buckets and storage.objects with row-level security switched on
--   * the grants Supabase hands those roles on the public schema, now and for anything created later, so that
--     row-level security (not a missing grant) is what decides who gets in, exactly as on Supabase
-- Safe to run more than once.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- Roles
-- ---------------------------------------------------------------------------
do $$ begin create role anon nologin noinherit; exception when duplicate_object then null; end $$;
do $$ begin create role authenticated nologin noinherit; exception when duplicate_object then null; end $$;
do $$ begin create role service_role nologin noinherit bypassrls; exception when duplicate_object then null; end $$;
-- PostgREST signs in as this role and then does "set local role" to whichever role the request's token names.
-- No password: the throwaway cluster only listens on a unix socket with trust authentication.
do $$ begin create role authenticator login noinherit; exception when duplicate_object then null; end $$;
grant anon, authenticated, service_role to authenticator;

-- ---------------------------------------------------------------------------
-- auth
-- ---------------------------------------------------------------------------
create schema if not exists auth;
grant usage on schema auth to anon, authenticated, service_role;

create table if not exists auth.users (
  id         uuid primary key default gen_random_uuid(),
  email      text unique,
  created_at timestamptz default now()
);
-- The columns of Supabase's own auth.users that the schema's triggers and the local gateway read. Added separately so
-- a database made before they were here picks them up too.
alter table auth.users add column if not exists email_confirmed_at timestamptz;
alter table auth.users add column if not exists last_sign_in_at timestamptz;
alter table auth.users add column if not exists banned_until timestamptz;

-- PostgREST puts the verified token's claims in the request.jwt.claims setting as JSON. Older versions set one
-- setting per claim (request.jwt.claim.sub), which is still read as a fallback, as Supabase's own functions do.
create or replace function auth.jwt() returns jsonb language sql stable as $$
  select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb
$$;

create or replace function auth.uid() returns uuid language sql stable as $$
  select coalesce(
    nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub', ''),
    nullif(current_setting('request.jwt.claim.sub', true), '')
  )::uuid
$$;

create or replace function auth.role() returns text language sql stable as $$
  select coalesce(
    nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role', ''),
    nullif(current_setting('request.jwt.claim.role', true), '')
  )
$$;

grant execute on function auth.jwt(), auth.uid(), auth.role() to anon, authenticated, service_role;

-- On Supabase the sign-in service creates the auth.users rows as this role, which has no rights on the public
-- schema. The checks insert as it, to prove the allow-list triggers work for a role that cannot see the staff list.
do $$ begin create role supabase_auth_admin nologin noinherit; exception when duplicate_object then null; end $$;
grant usage on schema auth to supabase_auth_admin;
grant all on auth.users to supabase_auth_admin;

-- ---------------------------------------------------------------------------
-- storage
-- ---------------------------------------------------------------------------
create schema if not exists storage;
grant usage on schema storage to anon, authenticated, service_role;

create table if not exists storage.buckets (
  id                 text primary key,
  name               text not null unique,
  public             boolean default false,
  file_size_limit    bigint,
  allowed_mime_types text[],
  created_at         timestamptz default now(),
  updated_at         timestamptz default now()
);

create table if not exists storage.objects (
  id         uuid primary key default gen_random_uuid(),
  bucket_id  text references storage.buckets(id),
  name       text,
  owner      uuid,
  metadata   jsonb,
  created_at timestamptz default now(),
  updated_at timestamptz default now(),
  unique (bucket_id, name)
);

-- As on Supabase: the API roles hold the table privileges, and row-level security decides what they can touch.
alter table storage.buckets enable row level security;
alter table storage.objects enable row level security;
grant all on storage.buckets, storage.objects to anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- public: what Supabase grants the API roles, on what exists now and on whatever is created later
-- ---------------------------------------------------------------------------
grant usage on schema public to anon, authenticated, service_role;
grant all on all tables    in schema public to anon, authenticated, service_role;
grant all on all sequences in schema public to anon, authenticated, service_role;
grant all on all functions in schema public to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables    to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
