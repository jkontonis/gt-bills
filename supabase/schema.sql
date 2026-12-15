-- ============================================================================
-- G&T Bills : database schema for Supabase (Postgres 15+)
--
-- Paste the whole file into the Supabase SQL editor and run it. It is safe to run again after any later change:
-- every statement is "if not exists", "create or replace" or "drop ... if exists" followed by the new definition.
-- (A column added to a table after its first version needs its own "alter table ... add column if not exists" line
-- under the table, because "create table if not exists" leaves an existing table as it is.)
-- (tools/check-schema.sh applies it twice to a throwaway Postgres and then checks the security rules.)
--
-- This is its own Supabase project, separate from the PO tracker.
--
-- Who can do what:
--   * Signed-in, active staff can READ bills, documents, the reference data copied from Reckon and the settings.
--   * Nobody writes from the browser. There are no insert / update / delete rules for signed-in users on any table
--     except the staff list, which admins manage. Every other write is made by the server with the service-role key,
--     after it has checked who is signed in.
--   * The Reckon connection (encrypted tokens and the company-file password) and the locks are for the server only.
--     The raw Reckon request log is for admins only.
--   * Someone who is not signed in sees nothing at all.
-- Two things enforce this: row-level security on every table, and the table privileges at the end of the file
-- (the API roles only hold the privileges the rules above need). Either one alone would be enough.
--
-- Money is whole cents in a bigint. Reckon list entries are referred to by their Reckon ListID.
-- The tables mirror src/lib/types.ts one to one: a field there is a column here, with the same name.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- Staff (the sign-in allow-list). A person can only sign in if their email is here.
--
-- Each person also needs a sign-in in Supabase Auth. The app makes it when an admin adds them in Settings > Staff
-- (confirmed, no password: they sign in with a code emailed to them). Nobody can make one for themselves: in the
-- Supabase dashboard, Authentication > Sign In / Providers, "Allow new users to sign up" must be OFF.
-- The first admin (the owner), once. Steps 1 and 2 can be done straight after running this file; step 3 cannot.
--   1. insert into public.staff (email, full_name, role) values ('owner@example.com', 'Owner Name', 'admin');
--   2. Authentication > Users > Add user > Create new user: the same email, "Auto Confirm User" ticked (if a password
--      is asked for, a long random one that nobody keeps). The trigger below links it to the row.
--   3. Sign in to the app, but ONLY once all of these are done. Until then the sign-in email has no code in it, or
--      does not arrive, and its link opens the wrong address (a new project's Site URL is http://localhost:3000):
--        - the app's settings are in Vercel, and production is deployed and opens at https://bills.gtchickens.com;
--        - Authentication > URL Configuration: Site URL https://bills.gtchickens.com and the Redirect URL
--          https://bills.gtchickens.com/**;
--        - Authentication > Emails > SMTP Settings: the company's own mail server (SPF and DKIM set up for its
--          domain); then Authentication > Rate Limits: emails at least 30 an hour;
--        - Authentication > Emails > Templates > Magic Link: the email shows the code, {{ .Token }}, and no link.
--      (If the dashboard's menus have moved, those pages' addresses end in /auth/url-configuration, /auth/smtp,
--      /auth/rate-limits and /auth/templates.)
--      Then open https://bills.gtchickens.com, ask for a sign-in code and type it in.
--   4. Add everyone else in Settings > Staff. A row put in with SQL shows "Set up sign-in" there, which makes its
--      sign-in.
-- ---------------------------------------------------------------------------
create table if not exists public.staff (
  id          uuid primary key default gen_random_uuid(),
  email       text not null unique,
  full_name   text not null,
  role        text not null default 'user',
  active      boolean not null default true,
  user_id     uuid unique references auth.users(id) on delete set null,
  created_at  timestamptz not null default now()
);
create index if not exists staff_user_id_idx on public.staff(user_id);

alter table public.staff drop constraint if exists staff_role_ok;
alter table public.staff add constraint staff_role_ok check (role in ('admin','user'));

-- ---------------------------------------------------------------------------
-- Helper functions (security definer so the row-level security rules can call them freely)
-- ---------------------------------------------------------------------------
create or replace function public.current_staff_id()
returns uuid language sql stable security definer set search_path = public as $$
  select id from public.staff where user_id = auth.uid() and active limit 1
$$;

create or replace function public.is_staff()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.staff where user_id = auth.uid() and active)
$$;

create or replace function public.is_admin()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.staff where user_id = auth.uid() and active and role = 'admin')
$$;

-- ---------------------------------------------------------------------------
-- Sign-in allow-list: block anyone who is not on the staff list, link the rest
-- ---------------------------------------------------------------------------
create or replace function public.auth_user_gate()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from public.staff where email = lower(new.email) and active) then
    raise exception 'This email address is not on the G&T staff list.' using errcode = 'P0001';
  end if;
  return new;
end $$;

drop trigger if exists auth_user_gate on auth.users;
create trigger auth_user_gate before insert on auth.users
  for each row execute function public.auth_user_gate();

-- Only a sign-in whose email address is confirmed is linked to a staff row. The app creates every sign-in already
-- confirmed and with no password (POST /api/staff, which also links it); an unconfirmed one can only come from a
-- sign-up the app never asked for (a password sign-up with the public key while "Allow new users to sign up" is
-- still on), and it must never take over a staff row. One confirmed later is linked then, on that update.
create or replace function public.auth_user_link()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.email_confirmed_at is null then
    return new;
  end if;
  update public.staff set user_id = new.id where email = lower(new.email) and user_id is null;
  return new;
end $$;

drop trigger if exists auth_user_link on auth.users;
create trigger auth_user_link after insert or update of email_confirmed_at on auth.users
  for each row execute function public.auth_user_link();

-- when a staff row is added for an email that already has a confirmed sign-in (e.g. the owner), link them
create or replace function public.staff_link_existing_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  new.email := lower(trim(new.email));
  if new.user_id is null then
    select id into new.user_id from auth.users
     where lower(email) = new.email and email_confirmed_at is not null
     limit 1;
  end if;
  return new;
end $$;

drop trigger if exists staff_link_existing_user on public.staff;
create trigger staff_link_existing_user before insert or update of email on public.staff
  for each row execute function public.staff_link_existing_user();

-- ---------------------------------------------------------------------------
-- updated_at is stamped by the database, so every writer gets it right
-- ---------------------------------------------------------------------------
create or replace function public.set_updated_at()
returns trigger language plpgsql set search_path = public as $$
begin
  new.updated_at := now();
  return new;
end $$;

-- ---------------------------------------------------------------------------
-- Documents: the original file a person dropped in (or that arrived by email)
-- ---------------------------------------------------------------------------
create table if not exists public.documents (
  id            uuid primary key default gen_random_uuid(),
  storage_path  text not null unique,          -- object path inside the private 'bill-documents' bucket
  file_name     text not null,
  content_type  text not null,
  size_bytes    bigint not null,
  sha256        text not null,                 -- of the file bytes; the same file dropped twice is caught by this
  source        text not null default 'upload',
  source_ref    text,                          -- for email: the message id
  source_from   text,                          -- for email: who sent it
  status        text not null default 'uploaded',
  error         text,
  kind_note     text,                          -- when status is no_bill: what it looks like ("supplier statement")
  uploaded_by   uuid references public.staff(id),
  created_at    timestamptz not null default now(),
  read_at       timestamptz
);
create index if not exists documents_sha_idx     on public.documents(sha256);
create index if not exists documents_status_idx  on public.documents(status, created_at desc);
create index if not exists documents_created_idx on public.documents(created_at desc);

alter table public.documents drop constraint if exists documents_source_ok;
alter table public.documents add constraint documents_source_ok check (source in ('upload','email'));
alter table public.documents drop constraint if exists documents_status_ok;
alter table public.documents add constraint documents_status_ok check (status in ('uploaded','reading','read','no_bill','failed'));
alter table public.documents drop constraint if exists documents_size_ok;
alter table public.documents add constraint documents_size_ok check (size_bytes >= 0);

-- ---------------------------------------------------------------------------
-- Bills: one supplier invoice or credit note on its way into Reckon
-- ---------------------------------------------------------------------------
create table if not exists public.bills (
  id                     uuid primary key default gen_random_uuid(),
  document_id            uuid references public.documents(id),
  doc_type               text not null default 'bill',
  status                 text not null default 'needs_review',
  version                integer not null default 1,   -- goes up by one on every save; a save with a stale version is refused

  supplier_list_id       text,                         -- Reckon supplier (ListID), once matched or chosen
  supplier_name_printed  text,                         -- as printed on the document
  supplier_abn_printed   text,                         -- 11 digits, no spaces

  invoice_number         text,                         -- as printed
  ref_number             text,                         -- what goes to Reckon as the bill's Ref No.
  invoice_date           date,
  due_date               date,
  po_number              text,
  memo                   text,

  -- the totals printed on the document, in cents (credit notes are stored as positive amounts)
  subtotal_cents         bigint,                       -- before GST
  gst_cents              bigint,
  total_cents            bigint,                       -- including GST

  line_mode              text not null default 'summary',
  page_from              integer,                      -- where it sits inside the document, when one file holds several invoices
  page_to                integer,

  extraction             jsonb,                        -- the AI's reading, kept as it was
  reader_note            text,                         -- anything odd the AI noticed, shown to the reviewer
  confidence             text,
  bank_bsb_printed       text,                         -- payment details printed on the document, digits only
  bank_account_printed   text,
  acknowledged_warnings  text[] not null default '{}', -- the warnings the reviewer ticked off, each as its key (code#fingerprint)

  approved_by            uuid references public.staff(id),
  approved_at            timestamptz,
  approved_version       integer,                      -- the version that was approved; a bill is only sent while it is still at that version
  posted_by              uuid references public.staff(id),
  posted_at              timestamptz,
  reckon_txn_id          text,                         -- Reckon's TxnID once the bill is in Reckon
  reckon_total_cents     bigint,                       -- the total Reckon reported back for the created bill
  post_error             text,                         -- plain-language reason for post_failed / post_unknown
  reckon_duplicate       jsonb,                        -- set when a send was held back because Reckon already has this supplier and Ref No.
  discard_reason         text,

  created_by             uuid references public.staff(id),
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now()
);

-- Added after the first version of the table.
-- approved_version: a bill that was "approved" before the column existed was approved as it stood (changing an
-- approved bill always sent it back to be checked first), so it is given its current version, once, at the moment the
-- column is added, and can still be sent. So are bills already in Reckon, and bills on their way there at that
-- moment (the rule below needs it of them).
-- A bill Reckon did not take (post_failed) is NOT given one, and nor is one still being checked with Reckon
-- (post_unknown), which becomes post_failed if Reckon turns out not to have it: before this column existed such a
-- bill could be changed and sent again without being approved again, so nobody can say it is still what was
-- approved. It has to be approved again before it can be sent. (Tested by tools/sql/10_upgrade.sql.)
do $$
begin
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'public' and table_name = 'bills' and column_name = 'approved_version') then
    alter table public.bills add column approved_version integer;
    update public.bills set approved_version = version
     where status = 'posting' or (approved_at is not null and status in ('approved','posted'));
  end if;
end $$;
alter table public.bills add column if not exists reckon_duplicate jsonb;

alter table public.bills drop constraint if exists bills_doc_type_ok;
alter table public.bills add constraint bills_doc_type_ok check (doc_type in ('bill','credit'));
alter table public.bills drop constraint if exists bills_status_ok;
alter table public.bills add constraint bills_status_ok
  check (status in ('needs_review','approved','posting','posted','post_failed','post_unknown','discarded'));
alter table public.bills drop constraint if exists bills_line_mode_ok;
alter table public.bills add constraint bills_line_mode_ok check (line_mode in ('summary','lines'));
alter table public.bills drop constraint if exists bills_confidence_ok;
alter table public.bills add constraint bills_confidence_ok check (confidence is null or confidence in ('high','medium','low'));
alter table public.bills drop constraint if exists bills_version_ok;
alter table public.bills add constraint bills_version_ok check (version >= 1);
-- "Posted" means it is in Reckon, so it must carry the transaction id Reckon gave it.
alter table public.bills drop constraint if exists bills_posted_has_txn;
alter table public.bills add constraint bills_posted_has_txn
  check (status <> 'posted' or (reckon_txn_id is not null and reckon_txn_id <> ''));
-- What goes to Reckon is exactly what a person approved: a bill can only be on its way there ("posting") while the
-- version that was approved is the version it has. save_bill moves the version on and takes the approval back, and
-- claim_bill only claims a bill whose approval still matches, so this can never be broken by the app; the constraint
-- is here so that nothing else can break it either.
alter table public.bills drop constraint if exists bills_sending_as_approved;
alter table public.bills add constraint bills_sending_as_approved
  check (status <> 'posting' or (approved_version is not null and approved_version = version));
alter table public.bills drop constraint if exists bills_approved_version_ok;
alter table public.bills add constraint bills_approved_version_ok check (approved_version is null or approved_version >= 1);

create index if not exists bills_status_created_idx on public.bills(status, created_at desc);
create index if not exists bills_created_idx        on public.bills(created_at desc);
create index if not exists bills_document_idx       on public.bills(document_id);
-- Bills that are in Reckon but still have something for a person to check there (Reckon's total differs, say). The
-- inbox counts and lists these on every visit, however many posted bills there are.
create index if not exists bills_posted_to_check_idx on public.bills(posted_at desc) where status = 'posted' and post_error is not null;

-- A Ref No. as the duplicate check compares it: without the white space around it, in lower case.
-- "White space" is every character JavaScript's trim() removes, spelt out below, because trim() is how the app
-- tidies a Ref No. before it is compared, shown or sent to Reckon. A Ref No. stored with a non-breaking space after
-- it (common in text copied out of a PDF) goes to Reckon without it, so it has to count as the same Ref No. here.
-- The list: space, tab, line feed, vertical tab, form feed, carriage return, no-break space, U+1680,
-- U+2000 to U+200A, line and paragraph separators, U+202F, U+205F, U+3000 and U+FEFF.
-- refKey() and REF_WHITE_SPACE in src/lib/repo/checks.ts are the same rule in TypeScript; keep the two in step
-- (tools/sql/09_text.sql and tests/repo/checks.test.ts hold them to each other).
create or replace function public.ref_key(p_ref text)
returns text language sql immutable set search_path = public as $$
  select lower(btrim(p_ref,
    E' \t\n\u000B\f\r\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF'))
$$;

-- Duplicate check: the same supplier and the same ref_key(). find_bills_by_supplier_ref() looks it up this way.
-- Dropped and built again on every run, on purpose: an index over a function holds what the function returned when
-- each row was written, so it must be rebuilt whenever the function's rule changes, and "create index if not exists"
-- would quietly keep one built to an older rule. (The table is small; this takes no time.)
drop index if exists public.bills_supplier_ref_idx;
create index bills_supplier_ref_idx on public.bills(supplier_list_id, public.ref_key(ref_number));

drop trigger if exists bills_set_updated_at on public.bills;
create trigger bills_set_updated_at before update on public.bills
  for each row execute function public.set_updated_at();

-- A line exactly as it will be sent to Reckon. Summary mode simply has fewer, synthesised lines.
create table if not exists public.bill_lines (
  id               uuid primary key default gen_random_uuid(),
  bill_id          uuid not null references public.bills(id) on delete cascade,
  position         integer not null,           -- 0-based order on the bill
  description      text not null default '',
  quantity         numeric,                    -- informational for account lines; sent to Reckon for item lines
  unit_price       numeric,                    -- dollars, informational (can have more than two decimals)
  amount_ex_cents  bigint not null,            -- excluding GST; negative for a discount line
  gst_cents        bigint not null default 0,  -- GST on this line
  tax_code         text,                       -- Reckon tax code name, e.g. NCG
  target           text not null default 'account',
  account_list_id  text,                       -- when target = account
  item_list_id     text,                       -- when target = item
  class_list_id    text,
  unique (bill_id, position)
);

alter table public.bill_lines drop constraint if exists bill_lines_target_ok;
alter table public.bill_lines add constraint bill_lines_target_ok check (target in ('account','item'));
alter table public.bill_lines drop constraint if exists bill_lines_position_ok;
alter table public.bill_lines add constraint bill_lines_position_ok check (position >= 0);

-- ---------------------------------------------------------------------------
-- Sending to Reckon
-- ---------------------------------------------------------------------------
-- One row per attempt to send a bill. Written before the request leaves, so a crash mid-send is visible.
create table if not exists public.post_attempts (
  id              uuid primary key default gen_random_uuid(),
  bill_id         uuid not null references public.bills(id),
  batch_id        text not null,               -- bills sent together in one request share this
  marker          text not null,               -- short tag written into the Reckon memo, used to find the bill again
  outcome         text not null,
  request_id      text,                        -- Reckon's RequestId for a request that is still running
  http_status     integer,
  status_code     integer,                     -- qbXML statusCode of this bill's response
  status_message  text,
  txn_id          text,
  started_by      uuid references public.staff(id),
  -- what the bill was sent as, so a bill changed after a send that was written off can still be looked for in Reckon
  sent_supplier_list_id text,
  sent_ref_number       text,
  sent_doc_type         text,
  sent_fingerprint      text,                    -- a digest of what was sent: a bill that no longer gives it was changed since
  started_at      timestamptz not null default now(),
  resolved_at     timestamptz
);
alter table public.post_attempts add column if not exists sent_supplier_list_id text;
alter table public.post_attempts add column if not exists sent_ref_number       text;
alter table public.post_attempts add column if not exists sent_doc_type         text;
alter table public.post_attempts add column if not exists sent_fingerprint      text;
create index if not exists post_attempts_bill_idx    on public.post_attempts(bill_id, started_at desc);
create index if not exists post_attempts_outcome_idx on public.post_attempts(outcome, started_at);
create index if not exists post_attempts_marker_idx  on public.post_attempts(marker);
create index if not exists post_attempts_batch_idx   on public.post_attempts(batch_id);

alter table public.post_attempts drop constraint if exists post_attempts_outcome_ok;
alter table public.post_attempts add constraint post_attempts_outcome_ok
  check (outcome in ('sending','pending','succeeded','failed','unknown'));
alter table public.post_attempts drop constraint if exists post_attempts_sent_doc_type_ok;
alter table public.post_attempts add constraint post_attempts_sent_doc_type_ok
  check (sent_doc_type is null or sent_doc_type in ('bill','credit'));
alter table public.post_attempts drop constraint if exists post_attempts_sent_fingerprint_ok;
alter table public.post_attempts add constraint post_attempts_sent_fingerprint_ok
  check (sent_fingerprint is null or sent_fingerprint ~ '^[0-9a-f]{64}$');

-- Raw request / response log, admins only. Never holds the company-file password or tokens.
create table if not exists public.reckon_log (
  id            uuid primary key default gen_random_uuid(),
  purpose       text not null,
  batch_id      text,
  request_xml   text,
  http_status   integer,
  request_id    text,
  response_xml  text,
  error         text,
  duration_ms   integer,
  created_at    timestamptz not null default now()
);
create index if not exists reckon_log_created_idx on public.reckon_log(created_at desc);
create index if not exists reckon_log_batch_idx   on public.reckon_log(batch_id);

alter table public.reckon_log drop constraint if exists reckon_log_purpose_ok;
alter table public.reckon_log add constraint reckon_log_purpose_ok
  check (purpose in ('post','duplicate_check','reconcile','sync','test','poll'));

-- ---------------------------------------------------------------------------
-- Reference data copied from Reckon. Rows are never deleted (bills point at them); an entry that has gone from
-- Reckon is marked inactive instead.
-- ---------------------------------------------------------------------------
create table if not exists public.reckon_suppliers (
  list_id        text primary key,
  name           text not null,
  company_name   text,
  abn            text,                         -- 11 digits when Reckon has one
  terms_name     text,
  is_active      boolean not null default true,
  time_modified  text,                         -- Reckon's TimeModified, kept exactly as Reckon reported it
  synced_at      timestamptz not null default now()
);

create table if not exists public.reckon_accounts (
  list_id         text primary key,
  full_name       text not null,               -- "Parent:Child"
  account_type    text not null,               -- Reckon AccountType, e.g. Expense, CostOfGoodsSold, FixedAsset
  account_number  text,
  tax_code        text,                        -- the account's default tax code, if any
  description     text,
  is_active       boolean not null default true,
  synced_at       timestamptz not null default now()
);

create table if not exists public.reckon_tax_codes (
  list_id                text primary key,
  name                   text not null,        -- e.g. NCG
  description            text,
  is_taxable             boolean not null,
  purchase_rate_percent  numeric,              -- e.g. 10 for NCG, 0 for NCF; null when Reckon gives no rate
  is_active              boolean not null default true,
  synced_at              timestamptz not null default now()
);

create table if not exists public.reckon_items (
  list_id            text primary key,
  full_name          text not null,
  item_type          text not null,            -- Service, Inventory, NonInventory, OtherCharge ...
  description        text,                     -- purchase description when there is one
  purchase_tax_code  text,
  is_active          boolean not null default true,
  synced_at          timestamptz not null default now()
);

create table if not exists public.reckon_classes (
  list_id    text primary key,
  full_name  text not null,
  is_active  boolean not null default true,
  synced_at  timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- What the app has learnt about each supplier
-- ---------------------------------------------------------------------------
create table if not exists public.supplier_settings (
  supplier_list_id         text primary key,
  line_mode                text not null default 'summary',
  default_account_list_id  text,
  default_class_list_id    text,
  default_tax_code         text,               -- null = follow what the invoice shows
  notes                    text,               -- plain-English reading notes handed to the AI for this supplier
  bank_bsb                 text,               -- payment details last confirmed by a person, digits only
  bank_account             text,
  updated_at               timestamptz not null default now()
);

alter table public.supplier_settings drop constraint if exists supplier_settings_line_mode_ok;
alter table public.supplier_settings add constraint supplier_settings_line_mode_ok check (line_mode in ('summary','lines'));

drop trigger if exists supplier_settings_set_updated_at on public.supplier_settings;
create trigger supplier_settings_set_updated_at before update on public.supplier_settings
  for each row execute function public.set_updated_at();

-- "For this supplier, a line reading X is coded to account Y with tax code Z." Learnt when a person approves a bill.
create table if not exists public.supplier_line_rules (
  id                uuid primary key default gen_random_uuid(),
  supplier_list_id  text not null,
  match_text        text not null,             -- normalised description
  target            text not null default 'account',
  account_list_id   text,
  item_list_id      text,
  class_list_id     text,
  tax_code          text,
  uses              integer not null default 1,
  updated_at        timestamptz not null default now(),
  unique (supplier_list_id, match_text)
);

alter table public.supplier_line_rules drop constraint if exists supplier_line_rules_target_ok;
alter table public.supplier_line_rules add constraint supplier_line_rules_target_ok check (target in ('account','item'));

drop trigger if exists supplier_line_rules_set_updated_at on public.supplier_line_rules;
create trigger supplier_line_rules_set_updated_at before update on public.supplier_line_rules
  for each row execute function public.set_updated_at();

-- "A document printed with this name / ABN belongs to this Reckon supplier." Learnt when a person picks the supplier.
create table if not exists public.supplier_aliases (
  id                uuid primary key default gen_random_uuid(),
  alias             text not null,             -- normalised printed name
  abn               text,
  supplier_list_id  text not null,
  created_at        timestamptz not null default now()
);
-- one row per printed name and ABN; "no ABN" counts as a value of its own
create unique index if not exists supplier_aliases_key on public.supplier_aliases (alias, (coalesce(abn, '')));
create index if not exists supplier_aliases_supplier_idx on public.supplier_aliases(supplier_list_id);

-- ---------------------------------------------------------------------------
-- Settings and the Reckon connection (one row each)
-- ---------------------------------------------------------------------------
create table if not exists public.app_settings (
  id                     integer primary key default 1,
  gst_tax_code           text not null default 'NCG',     -- tax code for purchases with GST
  gst_free_tax_code      text not null default 'NCF',     -- tax code for GST-free purchases
  amounts_mode           text not null default 'net',     -- how amounts are sent to Reckon; net (excluding GST) is the safe default
  ap_account_list_id     text,                            -- Accounts Payable account to use; null lets Reckon pick its default
  unknown_grace_minutes  integer not null default 65,     -- how long a send may stay unconfirmed before "not found in Reckon" means it failed
  reckon_uses_supplier_tax_code boolean                   -- Reckon's "use supplier tax code" preference, copied with the lists; null until Reckon has said
);

-- Reckon's own preference, copied across with the lists and never set by staff. When it is on, Reckon works the GST
-- of a bill line out itself and ignores the GST it is sent, so the app warns before sending a bill that would land
-- with a different total.
alter table public.app_settings add column if not exists reckon_uses_supplier_tax_code boolean;

alter table public.app_settings drop constraint if exists app_settings_single_row;
alter table public.app_settings add constraint app_settings_single_row check (id = 1);
alter table public.app_settings drop constraint if exists app_settings_amounts_mode_ok;
alter table public.app_settings add constraint app_settings_amounts_mode_ok check (amounts_mode in ('net','gross'));
alter table public.app_settings drop constraint if exists app_settings_tax_codes_ok;
alter table public.app_settings add constraint app_settings_tax_codes_ok check (gst_tax_code <> '' and gst_free_tax_code <> '');
alter table public.app_settings drop constraint if exists app_settings_grace_ok;
alter table public.app_settings add constraint app_settings_grace_ok check (unknown_grace_minutes >= 0);

insert into public.app_settings (id) values (1) on conflict (id) do nothing;

-- The single Reckon connection. Only the server (service role) can read or write this table.
-- Columns ending in _enc are encrypted by the app (SECRETS_KEY) before they get here.
create table if not exists public.reckon_connection (
  id                         integer primary key default 1,
  access_token_enc           text,
  access_token_expires_at    timestamptz,
  refresh_token_enc          text,
  refresh_token_obtained_at  timestamptz,
  file_path                  text,                        -- e.g. Q:\G&T Chickens.QBW
  file_username              text,
  file_password_enc          text,
  connected_by               uuid references public.staff(id),
  connected_at               timestamptz,
  company_name               text,                        -- the company name Reckon reported when the connection was last tested
  last_sync_at               timestamptz,
  last_sync_error            text,
  -- When the scheduled weekday copy of the lists (supabase/cron.sql) last reached the app with the right secret.
  -- Settings and the inbox warn when one that was due has not arrived.
  last_sync_job_at           timestamptz,
  -- A request other than a bill send that Reckon is still working on. Nothing else may be sent to Reckon until its
  -- answer has been collected; the purpose says what to do with the answer.
  pending_request_id         text,
  pending_request_purpose    text,
  pending_request_started_at timestamptz,
  consecutive_errors         integer not null default 0,  -- processing errors in a row; sending pauses when this gets high
  paused_until               timestamptz,
  last_error                 text,
  updated_at                 timestamptz not null default now()
);
-- (columns added after the first version of this file: a table that already exists is not touched by the
--  "create table if not exists" above, so they are added here as well)
alter table public.reckon_connection add column if not exists company_name               text;
alter table public.reckon_connection add column if not exists pending_request_id         text;
alter table public.reckon_connection add column if not exists pending_request_purpose    text;
alter table public.reckon_connection add column if not exists pending_request_started_at timestamptz;
alter table public.reckon_connection add column if not exists last_sync_job_at           timestamptz;

alter table public.reckon_connection drop constraint if exists reckon_connection_single_row;
alter table public.reckon_connection add constraint reckon_connection_single_row check (id = 1);
alter table public.reckon_connection drop constraint if exists reckon_connection_errors_ok;
alter table public.reckon_connection add constraint reckon_connection_errors_ok check (consecutive_errors >= 0);
alter table public.reckon_connection drop constraint if exists reckon_connection_pending_purpose_ok;
alter table public.reckon_connection add constraint reckon_connection_pending_purpose_ok
  check (pending_request_purpose is null or pending_request_purpose in ('sync','duplicate_check','test','reconcile'));
-- A secret must arrive encrypted ("v1.<iv>.<tag>.<ciphertext>", see src/lib/crypto.ts). Anything else is refused,
-- so a token or password can never be stored in the clear by mistake.
alter table public.reckon_connection drop constraint if exists reckon_connection_secrets_encrypted;
alter table public.reckon_connection add constraint reckon_connection_secrets_encrypted check (
  (access_token_enc  is null or access_token_enc  ~ '^v[0-9]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$') and
  (refresh_token_enc is null or refresh_token_enc ~ '^v[0-9]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$') and
  (file_password_enc is null or file_password_enc ~ '^v[0-9]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$'));

drop trigger if exists reckon_connection_set_updated_at on public.reckon_connection;
create trigger reckon_connection_set_updated_at before update on public.reckon_connection
  for each row execute function public.set_updated_at();

insert into public.reckon_connection (id) values (1) on conflict (id) do nothing;

-- ---------------------------------------------------------------------------
-- Locks: a mutex with an expiry shared by every copy of the server.
-- "reckon" serialises every call to the Reckon API; "token" serialises token refresh.
-- ---------------------------------------------------------------------------
create table if not exists public.locks (
  name        text primary key,
  owner       text not null,
  expires_at  timestamptz not null
);

-- ---------------------------------------------------------------------------
-- Audit trail
-- ---------------------------------------------------------------------------
create table if not exists public.bill_events (
  id           uuid primary key default gen_random_uuid(),
  bill_id      uuid references public.bills(id),
  document_id  uuid references public.documents(id),
  actor_id     uuid references public.staff(id),   -- null for the system
  actor_name   text,                               -- the person's name at the time, filled in by the trigger below
  type         text not null,                      -- uploaded, read, edited, approved, unapproved, sent, posted, post_failed, reconciled, discarded, restored ...
  detail       text,
  created_at   timestamptz not null default now()
);
create index if not exists bill_events_bill_idx     on public.bill_events(bill_id, created_at);
create index if not exists bill_events_document_idx on public.bill_events(document_id, created_at);

-- The name is taken from the staff list, never from the caller, so the trail cannot name someone else.
create or replace function public.bill_events_set_actor()
returns trigger language plpgsql set search_path = public as $$
begin
  new.actor_name := (select s.full_name from public.staff s where s.id = new.actor_id);
  return new;
end $$;

drop trigger if exists bill_events_set_actor on public.bill_events;
create trigger bill_events_set_actor before insert on public.bill_events
  for each row execute function public.bill_events_set_actor();

-- ---------------------------------------------------------------------------
-- Bills: the operations that must happen in one step. Server only (see the grants at the end).
-- ---------------------------------------------------------------------------

-- A bill with its lines in order, as one JSON object. Null when there is no such bill.
create or replace function public.get_bill(p_id uuid)
returns jsonb language sql stable set search_path = public as $$
  select to_jsonb(b) || jsonb_build_object('lines',
           coalesce((select jsonb_agg(to_jsonb(l) order by l.position) from public.bill_lines l where l.bill_id = b.id), '[]'::jsonb))
    from public.bills b
   where b.id = p_id
$$;

-- Creates a bill and its lines together and returns the new id.
-- p_bill is a bill as JSON (id, version, created_at and updated_at are set here, whatever was sent);
-- p_lines is an array of lines as JSON.
create or replace function public.create_bill(p_bill jsonb, p_lines jsonb)
returns uuid language plpgsql set search_path = public as $$
declare
  n public.bills;
  v_id uuid;
begin
  if p_bill is null or jsonb_typeof(p_bill) <> 'object' then
    raise exception 'create_bill: the bill must be a JSON object.' using errcode = '22023';
  end if;
  if p_lines is null or jsonb_typeof(p_lines) <> 'array' then
    raise exception 'create_bill: the lines must be a JSON array.' using errcode = '22023';
  end if;
  n := jsonb_populate_record(null::public.bills, p_bill);

  insert into public.bills (
    document_id, doc_type, status,
    supplier_list_id, supplier_name_printed, supplier_abn_printed,
    invoice_number, ref_number, invoice_date, due_date, po_number, memo,
    subtotal_cents, gst_cents, total_cents,
    line_mode, page_from, page_to,
    extraction, reader_note, confidence, bank_bsb_printed, bank_account_printed, acknowledged_warnings,
    approved_by, approved_at, approved_version, posted_by, posted_at, reckon_txn_id, reckon_total_cents, post_error,
    reckon_duplicate, discard_reason,
    created_by)
  values (
    n.document_id, n.doc_type, n.status,
    n.supplier_list_id, n.supplier_name_printed, n.supplier_abn_printed,
    n.invoice_number, n.ref_number, n.invoice_date, n.due_date, n.po_number, n.memo,
    n.subtotal_cents, n.gst_cents, n.total_cents,
    n.line_mode, n.page_from, n.page_to,
    n.extraction, n.reader_note, n.confidence, n.bank_bsb_printed, n.bank_account_printed, n.acknowledged_warnings,
    n.approved_by, n.approved_at, n.approved_version, n.posted_by, n.posted_at, n.reckon_txn_id, n.reckon_total_cents, n.post_error,
    n.reckon_duplicate, n.discard_reason,
    n.created_by)
  returning id into v_id;

  insert into public.bill_lines (bill_id, position, description, quantity, unit_price, amount_ex_cents, gst_cents,
                                 tax_code, target, account_list_id, item_list_id, class_list_id)
  select v_id, r.position, r.description, r.quantity, r.unit_price, r.amount_ex_cents, r.gst_cents,
         r.tax_code, r.target, r.account_list_id, r.item_list_id, r.class_list_id
    from jsonb_populate_recordset(null::public.bill_lines, p_lines) r;

  return v_id;
end $$;

-- Saves a reviewer's edits in one step and returns the bill with its lines (as get_bill does).
--   * p_expected_version must be the stored version, otherwise someone else saved first: SQLSTATE GT001.
--   * Only a bill that is needs_review, approved or post_failed can be changed: SQLSTATE GT002 otherwise
--     (the detail carries the status it is in).
--   * Only the columns a reviewer may change are taken from p_patch; anything else in it is ignored.
--     A key that is present is applied (JSON null clears the column); a key that is absent leaves the column alone.
--   * When p_lines is not null, the lines are replaced by it.
--   * An approval never outlives a change. In the same statement the bill goes (back) to needs_review and who
--     approved it, when, and the version approved are cleared, whatever was changed and whether it had been approved
--     or Reckon had not taken it. It has to be approved again as it now stands before it can be sent.
-- The bill row is locked first, so a save and a status change (approved -> posting) can never interleave:
-- once a bill is being sent, nothing can alter it or its lines.
create or replace function public.save_bill(p_id uuid, p_expected_version int, p_patch jsonb, p_lines jsonb default null)
returns jsonb language plpgsql set search_path = public as $$
declare
  b public.bills;
  n public.bills;
  patchable constant text[] := array[
    'doc_type','supplier_list_id','invoice_number','ref_number','invoice_date','due_date','po_number','memo',
    'subtotal_cents','gst_cents','total_cents','line_mode','acknowledged_warnings'];
begin
  select * into b from public.bills where id = p_id for update;
  if not found then
    raise exception 'Bill not found.' using errcode = 'GT003';
  end if;
  if p_expected_version is null or b.version <> p_expected_version then
    raise exception 'This bill was changed by someone else. Reload it and try again.'
      using errcode = 'GT001', detail = format('expected version %s, stored version %s', p_expected_version, b.version);
  end if;
  if b.status not in ('needs_review','approved','post_failed') then
    raise exception 'This bill can no longer be changed (it is %).', b.status
      using errcode = 'GT002', detail = b.status;
  end if;
  if p_patch is not null and jsonb_typeof(p_patch) not in ('object','null') then
    raise exception 'save_bill: the changes must be a JSON object.' using errcode = '22023';
  end if;

  n := jsonb_populate_record(b, coalesce(
         (select jsonb_object_agg(e.key, e.value)
            from jsonb_each(case when jsonb_typeof(p_patch) = 'object' then p_patch else '{}'::jsonb end) e
           where e.key = any (patchable)),
         '{}'::jsonb));

  update public.bills set
    doc_type = n.doc_type,
    supplier_list_id = n.supplier_list_id,
    invoice_number = n.invoice_number,
    ref_number = n.ref_number,
    invoice_date = n.invoice_date,
    due_date = n.due_date,
    po_number = n.po_number,
    memo = n.memo,
    subtotal_cents = n.subtotal_cents,
    gst_cents = n.gst_cents,
    total_cents = n.total_cents,
    line_mode = n.line_mode,
    acknowledged_warnings = n.acknowledged_warnings,
    version = b.version + 1,
    status = 'needs_review',
    approved_by = null,
    approved_at = null,
    approved_version = null
  where id = p_id;

  if p_lines is not null and jsonb_typeof(p_lines) <> 'null' then
    if jsonb_typeof(p_lines) <> 'array' then
      raise exception 'save_bill: the lines must be a JSON array.' using errcode = '22023';
    end if;
    delete from public.bill_lines where bill_id = p_id;
    insert into public.bill_lines (bill_id, position, description, quantity, unit_price, amount_ex_cents, gst_cents,
                                   tax_code, target, account_list_id, item_list_id, class_list_id)
    select p_id, r.position, r.description, r.quantity, r.unit_price, r.amount_ex_cents, r.gst_cents,
           r.tax_code, r.target, r.account_list_id, r.item_list_id, r.class_list_id
      from jsonb_populate_recordset(null::public.bill_lines, p_lines) r;
  end if;

  return public.get_bill(p_id);
end $$;

-- Status changes are not a function: the server issues one conditional statement,
--   update bills set status = $to, ... where id = $id and status = any($from) returning *
-- which Postgres runs atomically. Of two requests racing to move the same bill, exactly one gets the row back.
--
-- The one exception is the start of a send. Claiming a bill for sending also has to compare two columns (the version
-- approved and the version the bill has), which a plain conditional update through the API cannot do, so it is this
-- function: approved or post_failed -> posting, with post_error cleared, and only when the bill is approved exactly as
-- it stands. It returns the bill, or no row when it was not claimed (someone else has it, it is in another status,
-- or it was changed after it was approved). One statement, so of two requests racing for a bill one gets it.
create or replace function public.claim_bill(p_id uuid)
returns setof public.bills language sql set search_path = public as $$
  update public.bills
     set status = 'posting', post_error = null
   where id = p_id
     and status in ('approved','post_failed')
     and approved_at is not null
     and approved_version is not null
     and approved_version = version
  returning *
$$;

-- How many bills are in each status (statuses with no bills are left out).
create or replace function public.bill_status_counts()
returns table (status text, count bigint) language sql stable set search_path = public as $$
  select b.status, count(*) from public.bills b group by b.status
$$;

-- The inbox / history list: bills newest first, each with the supplier's name in Reckon (the printed name when the
-- supplier has not been matched) and the file name of its document. Returned as one JSON array.
-- p_search is matched as plain text, ignoring case, against the supplier name, the printed name, the invoice number and
-- the Ref No. (which the lists show, and which a person may have changed from the invoice number printed).
create or replace function public.list_bills(
  p_status   text[] default null,
  p_supplier text   default null,
  p_search   text   default null,
  p_limit    int    default 200,
  p_offset   int    default 0)
returns jsonb language sql stable set search_path = public as $$
  select coalesce(jsonb_agg(x.j order by x.created_at desc, x.id desc), '[]'::jsonb)
    from (
      select b.created_at, b.id,
             to_jsonb(b) || jsonb_build_object(
               'supplier_name', coalesce(s.name, b.supplier_name_printed),
               'document_file_name', d.file_name) as j
        from public.bills b
        left join public.reckon_suppliers s on s.list_id = b.supplier_list_id
        left join public.documents d on d.id = b.document_id
       where (p_status is null or b.status = any (p_status))
         and (p_supplier is null or b.supplier_list_id = p_supplier)
         and (coalesce(p_search, '') = ''
              or strpos(lower(coalesce(s.name, '')), lower(p_search)) > 0
              or strpos(lower(coalesce(b.supplier_name_printed, '')), lower(p_search)) > 0
              or strpos(lower(coalesce(b.invoice_number, '')), lower(p_search)) > 0
              or strpos(lower(coalesce(b.ref_number, '')), lower(p_search)) > 0)
       order by b.created_at desc, b.id desc
       limit greatest(coalesce(p_limit, 200), 0) offset greatest(coalesce(p_offset, 0), 0)
    ) x
$$;

-- Other bills for the same supplier and Ref No. (ignoring case and white space around it, see ref_key), newest
-- first, as a JSON array. Discarded bills do not count. Used to stop the same invoice going into Reckon twice.
create or replace function public.find_bills_by_supplier_ref(p_supplier text, p_ref text, p_exclude uuid default null)
returns jsonb language sql stable set search_path = public as $$
  select coalesce(jsonb_agg(to_jsonb(b) order by b.created_at desc, b.id desc), '[]'::jsonb)
    from public.bills b
   where b.supplier_list_id = p_supplier
     and public.ref_key(b.ref_number) = public.ref_key(p_ref)
     and public.ref_key(p_ref) <> ''
     and b.status <> 'discarded'
     and (p_exclude is null or b.id <> p_exclude)
$$;

-- ---------------------------------------------------------------------------
-- Locks
-- ---------------------------------------------------------------------------
-- True when p_owner now holds the lock: it was free, it had expired, or p_owner already held it (which renews it).
-- One statement, so two callers can never both be told yes.
create or replace function public.acquire_lock(p_name text, p_owner text, p_ttl_seconds int)
returns boolean language plpgsql set search_path = public as $$
declare
  got boolean;
begin
  if coalesce(p_name, '') = '' or coalesce(p_owner, '') = '' then
    raise exception 'acquire_lock: a lock needs a name and an owner.' using errcode = '22023';
  end if;
  if p_ttl_seconds is null or p_ttl_seconds <= 0 then
    raise exception 'acquire_lock: the time to live must be a positive number of seconds.' using errcode = '22023';
  end if;
  with won as (
    insert into public.locks as l (name, owner, expires_at)
    values (p_name, p_owner, clock_timestamp() + make_interval(secs => p_ttl_seconds))
    on conflict (name) do update
      set owner = excluded.owner, expires_at = excluded.expires_at
      where l.expires_at <= clock_timestamp() or l.owner = excluded.owner
    returning 1
  )
  select exists (select 1 from won) into got;
  return got;
end $$;

-- Lets go of a lock, but only if p_owner still holds it.
create or replace function public.release_lock(p_name text, p_owner text)
returns void language sql set search_path = public as $$
  delete from public.locks where name = p_name and owner = p_owner
$$;

-- ---------------------------------------------------------------------------
-- Reference data copied from Reckon
-- ---------------------------------------------------------------------------
-- Replace-style sync of one list, in one step. p_list is suppliers, accounts, tax_codes, items or classes;
-- p_rows is an array of rows as JSON (synced_at is stamped here). Rows are added or refreshed by list_id.
-- When p_complete is true the caller is saying "this is the whole list", and every entry that is not in p_rows is
-- marked inactive (it was deleted or made inactive in Reckon). Nothing is ever deleted: bills may point at it.
create or replace function public.sync_reckon_list(p_list text, p_rows jsonb, p_complete boolean)
returns void language plpgsql set search_path = public as $$
declare
  ids text[];
begin
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' then
    raise exception 'sync_reckon_list: the rows must be a JSON array.' using errcode = '22023';
  end if;
  if p_complete is null then
    raise exception 'sync_reckon_list: say whether this is the complete list.' using errcode = '22023';
  end if;
  ids := array(select x ->> 'list_id' from jsonb_array_elements(p_rows) x);

  if p_list = 'suppliers' then
    insert into public.reckon_suppliers (list_id, name, company_name, abn, terms_name, is_active, time_modified, synced_at)
    select r.list_id, r.name, r.company_name, r.abn, r.terms_name, r.is_active, r.time_modified, now()
      from jsonb_populate_recordset(null::public.reckon_suppliers, p_rows) r
    on conflict (list_id) do update set
      name = excluded.name, company_name = excluded.company_name, abn = excluded.abn, terms_name = excluded.terms_name,
      is_active = excluded.is_active, time_modified = excluded.time_modified, synced_at = excluded.synced_at;
    if p_complete then
      update public.reckon_suppliers set is_active = false where is_active and list_id <> all (ids);
    end if;

  elsif p_list = 'accounts' then
    insert into public.reckon_accounts (list_id, full_name, account_type, account_number, tax_code, description, is_active, synced_at)
    select r.list_id, r.full_name, r.account_type, r.account_number, r.tax_code, r.description, r.is_active, now()
      from jsonb_populate_recordset(null::public.reckon_accounts, p_rows) r
    on conflict (list_id) do update set
      full_name = excluded.full_name, account_type = excluded.account_type, account_number = excluded.account_number,
      tax_code = excluded.tax_code, description = excluded.description, is_active = excluded.is_active, synced_at = excluded.synced_at;
    if p_complete then
      update public.reckon_accounts set is_active = false where is_active and list_id <> all (ids);
    end if;

  elsif p_list = 'tax_codes' then
    insert into public.reckon_tax_codes (list_id, name, description, is_taxable, purchase_rate_percent, is_active, synced_at)
    select r.list_id, r.name, r.description, r.is_taxable, r.purchase_rate_percent, r.is_active, now()
      from jsonb_populate_recordset(null::public.reckon_tax_codes, p_rows) r
    on conflict (list_id) do update set
      name = excluded.name, description = excluded.description, is_taxable = excluded.is_taxable,
      purchase_rate_percent = excluded.purchase_rate_percent, is_active = excluded.is_active, synced_at = excluded.synced_at;
    if p_complete then
      update public.reckon_tax_codes set is_active = false where is_active and list_id <> all (ids);
    end if;

  elsif p_list = 'items' then
    insert into public.reckon_items (list_id, full_name, item_type, description, purchase_tax_code, is_active, synced_at)
    select r.list_id, r.full_name, r.item_type, r.description, r.purchase_tax_code, r.is_active, now()
      from jsonb_populate_recordset(null::public.reckon_items, p_rows) r
    on conflict (list_id) do update set
      full_name = excluded.full_name, item_type = excluded.item_type, description = excluded.description,
      purchase_tax_code = excluded.purchase_tax_code, is_active = excluded.is_active, synced_at = excluded.synced_at;
    if p_complete then
      update public.reckon_items set is_active = false where is_active and list_id <> all (ids);
    end if;

  elsif p_list = 'classes' then
    insert into public.reckon_classes (list_id, full_name, is_active, synced_at)
    select r.list_id, r.full_name, r.is_active, now()
      from jsonb_populate_recordset(null::public.reckon_classes, p_rows) r
    on conflict (list_id) do update set
      full_name = excluded.full_name, is_active = excluded.is_active, synced_at = excluded.synced_at;
    if p_complete then
      update public.reckon_classes set is_active = false where is_active and list_id <> all (ids);
    end if;

  else
    raise exception 'sync_reckon_list: unknown list "%".', p_list using errcode = '22023';
  end if;
end $$;

-- Everything the screens and the checks need from Reckon, as one JSON object:
-- { suppliers, accounts, taxCodes, items, classes }, each in name order. Inactive entries only when asked for.
create or replace function public.ref_data(p_include_inactive boolean default false)
returns jsonb language sql stable set search_path = public as $$
  select jsonb_build_object(
    'suppliers', coalesce((select jsonb_agg(to_jsonb(t) order by t.name, t.list_id)
                             from public.reckon_suppliers t where coalesce(p_include_inactive, false) or t.is_active), '[]'::jsonb),
    'accounts',  coalesce((select jsonb_agg(to_jsonb(t) order by t.full_name, t.list_id)
                             from public.reckon_accounts t where coalesce(p_include_inactive, false) or t.is_active), '[]'::jsonb),
    'taxCodes',  coalesce((select jsonb_agg(to_jsonb(t) order by t.name, t.list_id)
                             from public.reckon_tax_codes t where coalesce(p_include_inactive, false) or t.is_active), '[]'::jsonb),
    'items',     coalesce((select jsonb_agg(to_jsonb(t) order by t.full_name, t.list_id)
                             from public.reckon_items t where coalesce(p_include_inactive, false) or t.is_active), '[]'::jsonb),
    'classes',   coalesce((select jsonb_agg(to_jsonb(t) order by t.full_name, t.list_id)
                             from public.reckon_classes t where coalesce(p_include_inactive, false) or t.is_active), '[]'::jsonb))
$$;

-- ---------------------------------------------------------------------------
-- What the app has learnt about suppliers
-- ---------------------------------------------------------------------------
-- Adds a coding rule, or, when the supplier already has one for this text, updates the coding and counts one more use.
create or replace function public.upsert_line_rule(
  p_supplier_list_id text,
  p_match_text       text,
  p_target           text,
  p_account_list_id  text default null,
  p_item_list_id     text default null,
  p_class_list_id    text default null,
  p_tax_code         text default null)
returns void language sql set search_path = public as $$
  insert into public.supplier_line_rules as r
         (supplier_list_id, match_text, target, account_list_id, item_list_id, class_list_id, tax_code, uses)
  values (p_supplier_list_id, p_match_text, p_target, p_account_list_id, p_item_list_id, p_class_list_id, p_tax_code, 1)
  on conflict (supplier_list_id, match_text) do update set
    target = excluded.target, account_list_id = excluded.account_list_id, item_list_id = excluded.item_list_id,
    class_list_id = excluded.class_list_id, tax_code = excluded.tax_code, uses = r.uses + 1
$$;

-- Adds a printed name (and ABN) for a supplier, or points an existing one at a different supplier.
create or replace function public.upsert_alias(p_alias text, p_abn text, p_supplier_list_id text)
returns void language sql set search_path = public as $$
  insert into public.supplier_aliases (alias, abn, supplier_list_id)
  values (p_alias, p_abn, p_supplier_list_id)
  on conflict (alias, (coalesce(abn, ''))) do update set supplier_list_id = excluded.supplier_list_id
$$;

-- ---------------------------------------------------------------------------
-- Row-level security: on for every table. Signed-in staff may read; nobody writes from the browser.
-- ---------------------------------------------------------------------------
alter table public.staff               enable row level security;
alter table public.documents           enable row level security;
alter table public.bills               enable row level security;
alter table public.bill_lines          enable row level security;
alter table public.post_attempts       enable row level security;
alter table public.reckon_log          enable row level security;
alter table public.reckon_suppliers    enable row level security;
alter table public.reckon_accounts     enable row level security;
alter table public.reckon_tax_codes    enable row level security;
alter table public.reckon_items        enable row level security;
alter table public.reckon_classes      enable row level security;
alter table public.supplier_settings   enable row level security;
alter table public.supplier_line_rules enable row level security;
alter table public.supplier_aliases    enable row level security;
alter table public.app_settings        enable row level security;
alter table public.reckon_connection   enable row level security;
alter table public.locks               enable row level security;
alter table public.bill_events         enable row level security;

-- the staff list: staff can see it, admins manage it
drop policy if exists staff_select on public.staff;
create policy staff_select on public.staff for select to authenticated using (public.is_staff());
drop policy if exists staff_admin_write on public.staff;
create policy staff_admin_write on public.staff for all to authenticated using (public.is_admin()) with check (public.is_admin());

-- read-only for staff
drop policy if exists documents_select on public.documents;
create policy documents_select on public.documents for select to authenticated using (public.is_staff());
drop policy if exists bills_select on public.bills;
create policy bills_select on public.bills for select to authenticated using (public.is_staff());
drop policy if exists bill_lines_select on public.bill_lines;
create policy bill_lines_select on public.bill_lines for select to authenticated using (public.is_staff());
drop policy if exists post_attempts_select on public.post_attempts;
create policy post_attempts_select on public.post_attempts for select to authenticated using (public.is_staff());
drop policy if exists reckon_suppliers_select on public.reckon_suppliers;
create policy reckon_suppliers_select on public.reckon_suppliers for select to authenticated using (public.is_staff());
drop policy if exists reckon_accounts_select on public.reckon_accounts;
create policy reckon_accounts_select on public.reckon_accounts for select to authenticated using (public.is_staff());
drop policy if exists reckon_tax_codes_select on public.reckon_tax_codes;
create policy reckon_tax_codes_select on public.reckon_tax_codes for select to authenticated using (public.is_staff());
drop policy if exists reckon_items_select on public.reckon_items;
create policy reckon_items_select on public.reckon_items for select to authenticated using (public.is_staff());
drop policy if exists reckon_classes_select on public.reckon_classes;
create policy reckon_classes_select on public.reckon_classes for select to authenticated using (public.is_staff());
drop policy if exists supplier_settings_select on public.supplier_settings;
create policy supplier_settings_select on public.supplier_settings for select to authenticated using (public.is_staff());
drop policy if exists supplier_line_rules_select on public.supplier_line_rules;
create policy supplier_line_rules_select on public.supplier_line_rules for select to authenticated using (public.is_staff());
drop policy if exists supplier_aliases_select on public.supplier_aliases;
create policy supplier_aliases_select on public.supplier_aliases for select to authenticated using (public.is_staff());
drop policy if exists app_settings_select on public.app_settings;
create policy app_settings_select on public.app_settings for select to authenticated using (public.is_staff());
drop policy if exists bill_events_select on public.bill_events;
create policy bill_events_select on public.bill_events for select to authenticated using (public.is_staff());

-- the raw Reckon log: admins only
drop policy if exists reckon_log_select on public.reckon_log;
create policy reckon_log_select on public.reckon_log for select to authenticated using (public.is_admin());

-- reckon_connection and locks: no rules at all, on purpose. With row-level security on and no rule, only the
-- service role (which bypasses row-level security) can read or write them.

-- ---------------------------------------------------------------------------
-- Privileges. Supabase hands the API roles every privilege on new tables and functions by default; take back
-- everything the rules above do not need, so row-level security is not the only thing standing in the way.
-- ---------------------------------------------------------------------------
revoke all on
  public.staff, public.documents, public.bills, public.bill_lines, public.post_attempts, public.reckon_log,
  public.reckon_suppliers, public.reckon_accounts, public.reckon_tax_codes, public.reckon_items, public.reckon_classes,
  public.supplier_settings, public.supplier_line_rules, public.supplier_aliases, public.app_settings,
  public.reckon_connection, public.locks, public.bill_events
from public, anon, authenticated;

grant usage on schema public to anon, authenticated, service_role;

grant select on
  public.staff, public.documents, public.bills, public.bill_lines, public.post_attempts, public.reckon_log,
  public.reckon_suppliers, public.reckon_accounts, public.reckon_tax_codes, public.reckon_items, public.reckon_classes,
  public.supplier_settings, public.supplier_line_rules, public.supplier_aliases, public.app_settings, public.bill_events
to authenticated;
grant insert, update, delete on public.staff to authenticated;   -- admins only, by the staff_admin_write rule

grant all on
  public.staff, public.documents, public.bills, public.bill_lines, public.post_attempts, public.reckon_log,
  public.reckon_suppliers, public.reckon_accounts, public.reckon_tax_codes, public.reckon_items, public.reckon_classes,
  public.supplier_settings, public.supplier_line_rules, public.supplier_aliases, public.app_settings,
  public.reckon_connection, public.locks, public.bill_events
to service_role;

-- The helper functions are for signed-in users (the rules call them) and the server.
revoke all on function public.current_staff_id(), public.is_staff(), public.is_admin() from public, anon;
grant execute on function public.current_staff_id(), public.is_staff(), public.is_admin() to authenticated, service_role;

-- Everything else is for the server alone. (ref_key is in the list because writing a bill works it out for the
-- index, so whoever writes bills must be allowed to call it; nobody else needs to.)
revoke all on function
  public.ref_key(text),
  public.get_bill(uuid),
  public.create_bill(jsonb, jsonb),
  public.save_bill(uuid, int, jsonb, jsonb),
  public.claim_bill(uuid),
  public.bill_status_counts(),
  public.list_bills(text[], text, text, int, int),
  public.find_bills_by_supplier_ref(text, text, uuid),
  public.acquire_lock(text, text, int),
  public.release_lock(text, text),
  public.sync_reckon_list(text, jsonb, boolean),
  public.ref_data(boolean),
  public.upsert_line_rule(text, text, text, text, text, text, text),
  public.upsert_alias(text, text, text)
from public, anon, authenticated;

grant execute on function
  public.ref_key(text),
  public.get_bill(uuid),
  public.create_bill(jsonb, jsonb),
  public.save_bill(uuid, int, jsonb, jsonb),
  public.claim_bill(uuid),
  public.bill_status_counts(),
  public.list_bills(text[], text, text, int, int),
  public.find_bills_by_supplier_ref(text, text, uuid),
  public.acquire_lock(text, text, int),
  public.release_lock(text, text),
  public.sync_reckon_list(text, jsonb, boolean),
  public.ref_data(boolean),
  public.upsert_line_rule(text, text, text, text, text, text, text),
  public.upsert_alias(text, text, text)
to service_role;

-- The trigger functions can only run as triggers; nobody needs to call them.
revoke all on function
  public.auth_user_gate(), public.auth_user_link(), public.staff_link_existing_user(),
  public.set_updated_at(), public.bill_events_set_actor()
from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Storage: private bucket for the original documents (25 MB a file).
-- Staff upload and read; only admins delete; there is no rule for replacing a file, so an original cannot be
-- overwritten. application/octet-stream is allowed because browsers send it for .eml and .msg files.
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('bill-documents', 'bill-documents', false, 26214400,
        array['application/pdf','image/jpeg','image/png','image/webp','image/gif',
              'message/rfc822','application/vnd.ms-outlook','text/plain','application/octet-stream'])
on conflict (id) do update
  set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists bill_docs_read on storage.objects;
create policy bill_docs_read on storage.objects for select to authenticated
  using (bucket_id = 'bill-documents' and public.is_staff());
drop policy if exists bill_docs_insert on storage.objects;
create policy bill_docs_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'bill-documents' and public.is_staff());
drop policy if exists bill_docs_delete on storage.objects;
create policy bill_docs_delete on storage.objects for delete to authenticated
  using (bucket_id = 'bill-documents' and public.is_admin());
