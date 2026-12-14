-- Two people to sign in as on the local dev stack: an admin and an ordinary user. Applied by start.sh after
-- supabase/schema.sql, every time, so it has to be safe to run again. NEVER run this on a real Supabase project.
--
-- Order matters: the staff rows go in first, because the schema's trigger on auth.users refuses an email that is not
-- on the staff list (and links the new auth user to its staff row when it is confirmed).
-- The auth users are made as the app makes them (Settings > Staff): already confirmed. The gateway, like Supabase with
-- sign-ups off, never makes a user at sign-in and refuses a sign-in email for one that is not confirmed.
-- The auth user ids are fixed so that mint-session.mjs can make a session for either person without asking the database.
insert into public.staff (email, full_name, role) values
  ('admin@gtbills.test', 'Dev Admin', 'admin'),
  ('user@gtbills.test',  'Dev User',  'user')
on conflict (email) do nothing;

insert into auth.users (id, email, email_confirmed_at) values
  ('00000000-0000-4000-8000-000000000001', 'admin@gtbills.test', now()),
  ('00000000-0000-4000-8000-000000000002', 'user@gtbills.test', now())
on conflict do nothing;

-- (a stack made before users were confirmed: confirm the two seeded ones)
update auth.users set email_confirmed_at = now()
 where email_confirmed_at is null
   and id in ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002');

-- (only matters if someone unlinked them by hand)
update public.staff s
   set user_id = u.id
  from auth.users u
 where s.user_id is null
   and lower(u.email) = s.email
   and s.email in ('admin@gtbills.test', 'user@gtbills.test');
