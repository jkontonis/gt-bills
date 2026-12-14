-- Two people to sign in as on the local dev stack: an admin and an ordinary user. Applied by start.sh after
-- supabase/schema.sql, every time, so it has to be safe to run again. NEVER run this on a real Supabase project.
--
-- Order matters: the staff rows go in first, because the schema's trigger on auth.users refuses an email that is not
-- on the staff list (and links the new auth user to its staff row when it is).
-- The auth user ids are fixed so that mint-session.mjs can make a session for either person without asking the database.
insert into public.staff (email, full_name, role) values
  ('admin@gtbills.test', 'Dev Admin', 'admin'),
  ('user@gtbills.test',  'Dev User',  'user')
on conflict (email) do nothing;

insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-000000000001', 'admin@gtbills.test'),
  ('00000000-0000-4000-8000-000000000002', 'user@gtbills.test')
on conflict do nothing;

-- (only matters if someone unlinked them by hand)
update public.staff s
   set user_id = u.id
  from auth.users u
 where s.user_id is null
   and lower(u.email) = s.email
   and s.email in ('admin@gtbills.test', 'user@gtbills.test');
