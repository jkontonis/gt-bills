# Putting G&T Bills live

This guide takes you from nothing to G&T Bills running at https://bills.gtchickens.com. Do the parts in order. Each
part only needs things from the parts before it.

Each step says what it is for, what you should see when it worked, and what to do if it did not. Where a value is
secret (a key or a password), this guide never shows it. It tells you where it is made and where it goes.

Keep every secret in a password manager as you make it. Never paste one into email, chat, a document or a
screenshot.

**Once, or again later?** Parts 1 to 8 are done once, when you set the app up. Part 9 is everyday use. Come back to
the guide for these:

- after any change to a Vercel setting: redeploy (section 4.4);
- if you ever change `CRON_SECRET`: redeploy, then run `cron.sql` again with the new value (part 6);
- once a year, or after 45 days without the app being used: connect to Reckon again (section 7.2, "The Reckon
  sign-in runs out"; the Reckon connection tab shows the date);
- after adding or changing suppliers, accounts, tax codes, items or classes in Reckon: press **Copy lists again**
  (section 7.2);
- when you are told of an update: part 12;
- once a month: have a copy of the database made (part 13);
- if your Anthropic key has an end date: make a new one a week before it (part 3).

Contents:

1. [Before you start](#1-before-you-start)
2. [Supabase](#2-supabase)
3. [Anthropic](#3-anthropic)
4. [Vercel](#4-vercel)
5. [Your first sign-in](#5-your-first-sign-in)
6. [Scheduled jobs](#6-scheduled-jobs)
7. [Reckon](#7-reckon)
8. [Staff](#8-staff)
9. [Day to day](#9-day-to-day)
10. [Troubleshooting](#10-troubleshooting)
11. [If Reckon says no](#11-if-reckon-says-no)
12. [Updating the app later](#12-updating-the-app-later)
13. [Backing up](#13-backing-up)

## 1. Before you start

### Send the Reckon application first

Reckon has to approve the app before it gives you the keys. They do not say how long that takes. Send the
application today, using the answers in [reckon-api-application.md](reckon-api-application.md). You can do parts 2
to 6 while you wait.

### Accounts you need

| Account | What it is for | Notes |
| --- | --- | --- |
| GitHub | Holds the app's code. Vercel builds the app from it. | The repository must be in an account you control. |
| Supabase (supabase.com) | The database, the sign-in codes and the stored invoice files. | A new project, separate from the PO tracker's, on the Pro plan. It can go in the same Pro organisation as the PO tracker (see the README, "What it costs each month"). |
| Vercel (vercel.com) | Runs the app. | Pro plan. Hobby is for non-commercial use only. |
| Anthropic Console (platform.claude.com) | The AI reader. | Needs prepaid credits. |
| Reckon Developer Partner | Lets the app talk to Reckon Accounts Hosted. | Free to join. Ask Reckon whether live API use is charged. Approval comes by email. |
| Your domain's DNS | To point bills.gtchickens.com at Vercel, and to let the email sender send as gtchickens.com. | Whoever manages gtchickens.com (your registrar or IT provider) can do this if you cannot. |
| An email sender | Sends the sign-in codes. | See below. |

### The email sender

Every sign-in sends a code by email. Supabase's own built-in sender is only for testing: it sends to very few
addresses and very few emails an hour. You need your own.

Use a sending service such as Amazon SES, Postmark, Resend or SendGrid. Set it up to send from an address at
gtchickens.com, for example `bills@gtchickens.com` (an address for the app, not a person's). The service will ask
you to add some DNS records (SPF and DKIM) to gtchickens.com so its emails are trusted. When it is set up, it gives
you an SMTP host, port, username and password. You need those in part 2.

Two things to watch:

- **Amazon SES starts in a "sandbox".** Until Amazon moves the account out of it, SES only sends to addresses you
  have verified with it, so staff would get no codes. If you choose SES, ask Amazon to move the account out of the
  sandbox (production access) before anyone else signs in.
- **Only one SPF record.** gtchickens.com almost certainly already has an SPF record for its normal email (a TXT
  record starting `v=spf1`). If the service asks for an SPF record on gtchickens.com itself, do not add a second one.
  Ask whoever manages the DNS to add the service to the existing record. Two SPF records break SPF for all of the
  company's email, and its emails can then land in junk.

**It worked if** the service's dashboard shows gtchickens.com (or the sending address) as verified, and a test email
it sends to your own inbox arrives, and not in junk.

A company Microsoft 365 mailbox can also send by SMTP, but only if SMTP sign-in is allowed for that mailbox, and
Microsoft has been retiring that kind of sign-in. A sending service is the safer choice. If you want to use
Microsoft 365, check Microsoft's current advice first.

## 2. Supabase

### 2.1 Create the project

**What it is for:** the app's database, sign-in and file store.

1. Sign in at supabase.com. The project goes in an organisation on the **Pro** plan (the Free plan pauses projects
   and has no automatic backups). If the PO tracker's organisation is already on Pro, you can make the project there:
   it then adds about US$10 a month for its own database, instead of another US$25 for a second organisation.
   Otherwise make a new organisation called G&T Chickens on the Pro plan. Check the prices on the organisation's
   Billing page.
2. Create a new project. Name it `gt-bills`.
3. For the region, choose **Sydney** (ap-southeast-2). If the list offers general areas (such as "Asia-Pacific") as
   well as exact places, choose the exact one, Sydney: a general area can put the project in another country. Check
   this in the dashboard.
4. If the page shows security options, leave **Enable Data API** turned on: the app needs it. An option about giving
   new tables access automatically can be left as it is, because `schema.sql` gives the app the access it needs.
   Check this in the dashboard.
5. Set a strong database password and save it in your password manager. The app never needs it, but it is needed to
   make your own copy of the database (part 13).

**Why Sydney:** it is the closest Supabase region to Flemington, so pages are quicker. Your invoices and business
records stay in Australia. And the app itself runs in Vercel's Sydney region (part 4), right next to the database.

**It worked if** the project's home page opens after a minute or two.

### 2.2 Create the database

**What it is for:** makes the tables, security rules and file store the app needs.

**First, get the latest code.** The gt-bills folder on your Mac is the one from your first trial, and may be older
than what Vercel builds from GitHub. Open Terminal in the gt-bills folder (as in the README, step 2) and run:

```bash
git pull
```

It worked if it ends with "Already up to date." or a list of changed files. If it says your local changes would be
overwritten, stop and ask whoever looks after the code. Do not force it.

1. Copy the whole of `schema.sql`, ready to paste, with:

   ```bash
   pbcopy < supabase/schema.sql
   ```

   Nothing is printed. The file is now on the clipboard.
2. In Supabase, open **SQL Editor**, start a new query, paste it all in (Command-V) and press **Run**. If Supabase
   warns that the query holds destructive operations, that is expected: the file only removes old versions of its
   own rules to put back the new ones. Confirm that you want to run it.

**It worked if** the editor says "Success. No rows returned". If it shows an error, copy the error and the line
number and send them to whoever looks after the code. Do not change the file yourself. Running the file again is
safe.

**Later updates:** when an update changes `schema.sql`, run the whole file again in the same way. Do it only when
nothing is on its way to Reckon: no bill in **Sending** or **Checking with Reckon**. Part 12 says more.

### 2.3 The owner's sign-in: steps 1 and 2

**What it is for:** the app only lets in people on its staff list. Nobody can add themselves, so the first admin
(you) is added by hand. `schema.sql` lists four steps. Do steps 1 and 2 now. Step 3, signing in, comes in part 5,
once everything it needs is in place. Step 4, adding everyone else, is part 8.

**Step 1.** In the SQL Editor, run this, with your own work email address and name in place of the two
placeholders:

```sql
insert into public.staff (email, full_name, role) values ('YOUR-WORK-EMAIL', 'YOUR NAME', 'admin');
```

Keep the single quotes round the email and the name. It worked if it says "Success. No rows returned". If it says
"duplicate key value violates unique constraint", your email is already on the list: go on to step 2.

**Step 2.** Open **Authentication > Users**. Press **Add user**, then **Create new user**. Enter the same email
address. Tick **Auto Confirm User**. If it asks for a password, make a long random one and do not keep it: you will
always sign in with an emailed code. Press the button to create the user.

It worked if your email appears in the list of users. If Supabase says something like "Database error creating new
user", step 1 is not done, or its email is spelt differently: do step 1 first, then step 2 again.

**Do not sign in to the app yet.** Until parts 2 to 4 are finished, the sign-in email has no code in it, or does not
arrive, or opens the wrong address.

### 2.4 Sign-in settings

**What it is for:** makes sure only staff can sign in, and that the sign-in emails come from G&T and carry a code.

If a menu has moved, the page addresses in Supabase end in the part shown in brackets.

**Sign In / Providers** (Authentication > Sign In / Providers, `/auth/providers`):

- Turn **Allow new users to sign up** OFF. This matters: with it on, anyone could make themselves a sign-in. The app
  still turns away anyone not on the staff list, but keep it off.
- Leave **Confirm email** ON.
- Under **Email**, set **Email OTP Length** to 6 (the app accepts codes of 6 to 10 digits) and **Email OTP
  Expiration** to between 900 and 3600 seconds (15 minutes to an hour).
- Save.

**URL Configuration** (Authentication > URL Configuration, `/auth/url-configuration`):

- **Site URL:** `https://bills.gtchickens.com`
- **Redirect URLs:** add `https://bills.gtchickens.com/**`
- Save.

**SMTP Settings** (Authentication > Emails > SMTP Settings, `/auth/smtp`):

- Turn on custom SMTP.
- Fill in the sender email (for example `bills@gtchickens.com`), the sender name (`G&T Bills`), and the host, port,
  username and password from your sending service.
- Save.

**Rate Limits** (Authentication > Rate Limits, `/auth/rate-limits`):

- Set the limit for emails sent to at least 30 an hour. (Supabase only lets you change it once custom SMTP is on.)
- Save.

**Templates** (Authentication > Emails > Templates, `/auth/templates`):

- Open **Magic Link**. Set the subject to `Your G&T Bills sign-in code`. Replace the whole message with:

  ```html
  <p>Your G&T Bills sign-in code is <b>{{ .Token }}</b></p>
  ```

  Make sure `{{ .ConfirmationURL }}` is no longer anywhere in it. Save.
- Open **Confirm signup** and do the same. The app makes every sign-in already confirmed, so this email should never
  be sent, but if it ever is, it will carry only a code.

**It worked if** each page shows your values after you reload it. The real test is your first sign-in in part 5.

### 2.5 The keys the app needs

**What it is for:** the app uses two keys to talk to Supabase. Use the new kind of key. Do not use the **Legacy API
Keys** tab (the "anon" and "service_role" keys): Supabase switches those off after the end of 2026.

Collect these three values now. You enter them in Vercel in part 4.

| Value | Where it is | Goes in the Vercel setting |
| --- | --- | --- |
| Project URL (looks like `https://abcdefgh.supabase.co`) | Project Settings > Data API, "Project URL" | `NEXT_PUBLIC_SUPABASE_URL` |
| Publishable key (starts `sb_publishable_`) | Project Settings > API Keys, "Publishable key" | `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` |
| Secret key (starts `sb_secret_`) | Project Settings > API Keys, under "Secret keys": add a new secret key named `gt-bills`, then reveal and copy it | `SUPABASE_SECRET_KEY` |

The publishable key is safe in a web browser. The secret key gets past every security rule in the database: it
must only ever go in `SUPABASE_SECRET_KEY`, and never in a setting that starts `NEXT_PUBLIC_`. (If it does, the app
refuses to build.)

## 3. Anthropic

**What it is for:** the AI reader. The live app uses an API key that you store in Vercel.

`ant auth login` (in the README) is only for trying the app on your own Mac. The live app cannot use it.

1. Sign in at platform.claude.com. If it asks you to create an organisation, name it G&T Chickens.
2. **Credits.** Open **Settings > Billing**, press **Buy credits** and buy some (US$50 is plenty to start). To have
   the balance top itself up, press **Set up auto-reload** on the same page. Credits run out one year after you buy
   them and are not refunded. If you want a monthly cap, open **Spend limits**
   (platform.claude.com/spending/spend-limits) and press **Set limit** (or **Adjust limit**) next to **Monthly spend
   limit**. Check the exact labels in the Console. If the credits run out, or your own limit is reached, the reader
   stops, and staff see "The AI reader would not take this document" on every document (see "The AI reader" in
   part 10). Bills can still be entered by hand.
3. **The key.** Open https://platform.claude.com/keys/api-keys and press **Create key**. If the Console first asks
   where the key will be used, choose the option for using an API key somewhere else (**Somewhere else** or
   **Continue with an API key**). Fill in:
   - **Name:** `gt-bills-production`.
   - **Expires:** **Never**. This cannot be changed once the key is made, and when a key runs out every read fails.
     If your organisation does not offer Never, choose the longest date and put a reminder in your calendar a week
     before it: then make a new key, put it in Vercel and redeploy (section 4.4).
   - **Scope:** the workspace (normally **Default**), never the whole organisation. A key for the whole organisation
     needs an extra setting the app does not send, so every read would fail.
   - **Linked account:** a service account, if the Console offers one. A key linked to a person stops working when
     that person leaves the organisation. If there is no service account, leave it linked to you.

   Check the exact labels in the Console. Copy the key straight into your password manager: Anthropic shows it only
   once. It goes in the Vercel setting `ANTHROPIC_API_KEY` in part 4.

**It worked if** the key is listed on the keys page, with the expiry you chose. The real test is the first invoice
the live app reads.

**Optional settings.** Leave these out unless you have a reason:

| Setting | What it does | When to set it |
| --- | --- | --- |
| `CLAUDE_MODEL` | Which Claude model reads the invoices. Without it, `claude-opus-5-5`. | Only if Anthropic retires that model, or you are told to change it. |
| `CLAUDE_EFFORT` | How hard the reader thinks: `low`, `medium`, `high`, `xhigh` or `max`. Without it, `medium`. | `high` may read difficult invoices better, but costs more per invoice. `xhigh` and `max` cost more again. `low` costs less. |
| `CLAUDE_FALLBACKS` | Set to `off` to stop Anthropic passing a declined document to another model. | Only if Anthropic ever refuses that feature for your account, which would stop every read. |

If you change one, redeploy the app (section 4.4) for it to take effect.

## 4. Vercel

### 4.1 Import the app

**What it is for:** Vercel builds the app from GitHub and runs it.

1. Sign in at vercel.com with your GitHub account. The team that will own the app must be on the **Pro** plan:
   Vercel's Hobby plan is for personal, non-commercial use only, and G&T is a business.
2. Press **Add New...**, then **Project**. Under **Import Git Repository**, find the gt-bills repository and press
   **Import**. If it is not listed, follow Vercel's link to let it see that repository on GitHub.
3. Vercel should find **Next.js** by itself. Leave the other build settings as they are. (The app needs Node.js
   20.9 or later, and every Node.js version Vercel offers is later than that.)
4. You can enter the settings (section 4.2) on this screen, or press **Deploy** now and add them afterwards. A
   deployment made without them shows **Ready**, but every page shows an error until you add the settings and
   redeploy (end of section 4.2). That is expected.

**The region.** The file `vercel.json` in the code sets the region to `syd1` (Sydney), next to the database. You do
not choose it anywhere. Running in one region works on every Vercel plan, Hobby included, so this does not change
which plan you need: you need Pro because the app is for a business.

### 4.2 The settings

**What it is for:** tells the app how to reach Supabase, Anthropic and Reckon, and holds its own two secrets.

Open the project, then **Settings > Environment Variables**. Add each setting below. For each one:

- type the name exactly as shown (capitals and underscores);
- paste the value with no spaces before or after it;
- tick **Production** only, not Preview or Development. Previews must never get the real Supabase, Anthropic or
  Reckon values;
- mark the ones marked "Yes" as secret. Depending on the dashboard, this is a **Sensitive** switch, or a choice of
  **Secret** rather than **Config**. Check this in the dashboard. Vercel then never shows the value again, so keep
  your own copy in your password manager first.

| Setting | Where the value comes from | Secret (Sensitive) |
| --- | --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | Supabase, Project Settings > Data API, "Project URL" (section 2.5) | No |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Supabase, Project Settings > API Keys, "Publishable key" (section 2.5) | No |
| `SUPABASE_SECRET_KEY` | Supabase, the secret key named gt-bills (section 2.5) | Yes |
| `ANTHROPIC_API_KEY` | Anthropic Console, the key named gt-bills-production (part 3) | Yes |
| `BUSINESS_NAME` | Type `G&T Chickens Pty Ltd` | No |
| `BUSINESS_ABN` | G&T's own ABN (11 digits), so the reader never takes it for a supplier's | No |
| `RECKON_CLIENT_ID` | Reckon's approval email | No |
| `RECKON_CLIENT_SECRET` | Reckon's approval email | Yes |
| `RECKON_SUBSCRIPTION_KEY` | Reckon developer portal, under **Profile**: the primary key | Yes |
| `RECKON_REDIRECT_URI` | Type `https://bills.gtchickens.com/api/reckon/callback` (it must match what Reckon has, see section 7.1) | No |
| `SECRETS_KEY` | Made by you, see below | Yes |
| `CRON_SECRET` | Made by you, see below | Yes |

If Reckon has not approved the application yet, leave out the three Reckon values from the email and the portal.
Add them when they arrive, then redeploy (section 4.4).

**Leave these out** in the live app. They are only for special cases, and `.env.example` explains each:
`CLAUDE_MODEL`, `CLAUDE_EFFORT`, `CLAUDE_FALLBACKS` (part 3), `RECKON_API_BASE` and `RECKON_IDENTITY_BASE` (only for
the pretend Reckon), and `RECKON_SCOPE`. Never add `ANTHROPIC_BASE_URL` to Vercel. If an old `NEXT_PUBLIC_SITE_URL`,
`NEXT_PUBLIC_SUPABASE_ANON_KEY` or `SUPABASE_SERVICE_ROLE_KEY` is there, delete it: the app no longer needs them.

**Making SECRETS_KEY.** This key locks up the Reckon sign-in and the company file password in the database. In
Terminal, run:

```bash
openssl rand -base64 32
```

It prints one line of 44 letters, digits and symbols, ending in `=`. That line is the value. Copy it into your
password manager, then into Vercel.

**SECRETS_KEY must never change once Reckon is connected.** If it changes, the app can no longer read the saved
Reckon sign-in or company file password. An admin then has to connect to Reckon again and type the company file
password again (section 7.2). If you ever move the app to a new Vercel project, copy this value across.

**Making CRON_SECRET.** This is the password the database uses when it calls the app on a schedule (part 6). Run:

```bash
openssl rand -hex 32
```

It prints one line of 64 letters and digits. That line is the value. Copy it into your password manager, then into
Vercel. You need it again in part 6.

**Now redeploy** (section 4.4), so the app picks up these settings. Until you do, every page shows an error.

### 4.3 The domain

**What it is for:** puts the app at https://bills.gtchickens.com.

1. In the project, open **Settings > Domains** and add `bills.gtchickens.com`.
2. Vercel shows a DNS record to add (usually a CNAME record for `bills`). Add exactly that record where the DNS for
   gtchickens.com is managed. If someone else manages it, send them the record as Vercel shows it.
3. Wait until Vercel shows the domain as valid. This can take from a few minutes to a few hours. Vercel sets up the
   padlock (HTTPS) by itself.
4. In the same list there is also an address ending in `.vercel.app`. Edit it and set it to redirect to
   `bills.gtchickens.com`. Check the exact buttons in the dashboard: the option sits with that domain's settings.
   This way everyone, and every link, ends up on the one address.
5. Leave **Settings > Deployment Protection** at its standard setting. Do not turn on the Firewall's Attack
   Challenge Mode: it would turn away the scheduled calls from the database (part 6).

**It worked if** https://bills.gtchickens.com opens the G&T Bills sign-in page in Safari, and the `.vercel.app`
address takes you to it.

### 4.4 Deploy, and redeploy after every settings change

Vercel only reads the settings when it builds the app. After you add or change any setting:

1. Open the **Deployments** tab.
2. On the top (newest) production deployment, open the **...** menu and choose **Redeploy**.
3. Wait until it shows **Ready** (a few minutes).

**If the build fails,** open the failed deployment and read the end of its build log. A message saying a setting
"holds a SECRET key" means the secret key (`sb_secret_...`) was put in a setting that starts `NEXT_PUBLIC_`. Do what
the message says:

1. Put the publishable key (`sb_publishable_...`) in that setting instead.
2. Make a new secret key in Supabase (Project Settings > API Keys), because the old one may have been seen.
3. Put the new secret key in `SUPABASE_SECRET_KEY`.
4. Delete the old secret key in Supabase.
5. Redeploy.

**To check the region,** run this in Terminal once the domain works:

```bash
curl -sI https://bills.gtchickens.com/login
```

Look for the line starting `x-vercel-id`. It holds Vercel's region codes separated by `::`, then a reference. The
first code is the Vercel site nearest you. If there is a second code, it is where the app itself ran, and it should
be `syd1`. If it is something else (such as `iad1`), tell whoever looks after the code: `vercel.json` should set
Sydney. (The project's **Settings > Functions** page also shows the region. Check this in the dashboard.)

## 5. Your first sign-in

**What it is for:** this is step 3 of the owner steps in `schema.sql`. It only works once all of these are done:

- the settings are in Vercel and production is deployed and opens at https://bills.gtchickens.com (part 4);
- URL Configuration, SMTP Settings, Rate Limits and the Magic Link template are set (section 2.4).

Then:

1. Open https://bills.gtchickens.com.
2. Type your work email and press **Email me a sign-in code**.
3. Open the email ("Your G&T Bills sign-in code"), type the code into **Sign-in code** and press **Sign in**.

**It worked if** the Inbox opens and **Settings** shows in the menu (at the top on a computer, in the bar at the
bottom on a phone). Only admins see it.

**If it did not:**

- No email after a few minutes: look in junk mail, then see "Signing in" in part 10.
- The email has a link but no code: the Magic Link template was not saved (section 2.4).
- "That email address is not on the G&T staff list" when you ask for the code: Supabase has no sign-in for the
  address you typed. Open **Authentication > Users** and check your address is there, spelt exactly as you typed it.
  If it is missing, do section 2.3, step 2 again. Also check the same address in Supabase, **Table Editor**, `staff`
  (step 1).
- The page says "Not on the staff list" after the code: the sign-in exists, but the `staff` row does not match it.
  Check the address in **Table Editor**, `staff` against the one in **Authentication > Users**.

## 6. Scheduled jobs

**What it is for:** two jobs in the database call the app on a schedule:

- `gt-bills-tick` runs every 5 minutes, but only while something is under way (a bill being sent or not yet
  confirmed, or a document being read). It finishes off work when nobody has the app open.
- `gt-bills-sync` copies the lists (suppliers, accounts, tax codes, items, classes) from Reckon at 6:05 am Melbourne
  time, Monday to Friday. It also keeps the Reckon sign-in in use, so Reckon does not end it.

**Do this only after the app is live on its own domain** (part 4) **and you have signed in** (part 5). The jobs call
https://bills.gtchickens.com, and a call to any other address is turned away.

1. Get the latest code with `git pull` in Terminal, as at the start of section 2.2. Then copy the whole of
   `cron.sql`, ready to paste, with:

   ```bash
   pbcopy < supabase/cron.sql
   ```

   Nothing is printed. Paste it (Command-V) into a new query in the Supabase **SQL Editor**. The secret only ever
   goes into the SQL Editor, never into the file on your Mac.
2. In the SQL Editor, change four places. Each job has a line starting `url :=` and a line holding
   `"Bearer CRON_SECRET"`:
   - in both `url :=` lines, change `https://YOUR-SITE-URL` to `https://bills.gtchickens.com`. Keep `/api/cron`
     after it, and add no slash between them;
   - in both `"Bearer CRON_SECRET"` lines, change `CRON_SECRET` to the CRON_SECRET value you made in section 4.2.
     Keep the word `Bearer` and the space after it.

   Clicking into each place and typing is the simplest way. Find and Replace (Replace All) also works: it changes
   the same words in the notes at the top as well, which does no harm, and the check at the bottom is written so
   that it is not changed.
3. Press **Run**. If Supabase warns about destructive operations, confirm: the file removes its own old jobs before
   adding them again.

**It worked if** it finishes without an error: Supabase shows "Success. No rows returned" (or a small table). The
file ends with a note saying that both jobs call `https://bills.gtchickens.com/api/cron`, but the SQL Editor may not
show notes like that, so do not wait for it. Go straight to "Check that the calls get through" below. That check is
the real test.

**If it stops with a message,** nothing was scheduled. The messages never show the secret. The closing check in
the file refuses, and says what to change, when:

- a placeholder is still there;
- the address is a `.vercel.app` address (Vercel sends those on to the custom domain, and the call then arrives
  without its secret);
- the address is not `https://`, or ends with a slash;
- the secret is not a long run of letters and digits (the `openssl rand -hex 32` value);
- the two jobs have different addresses or secrets;
- a job is missing.

Fix what it says in the SQL Editor and press **Run** again. Running the file twice does no harm.

**Check that the calls get through.** When the check passes, the file sends one test call (a "tick") to the app. Wait
a few seconds, then run this in a new SQL Editor query:

```sql
select created, status_code, error_msg, left(content::text, 200) from net._http_response order by created desc limit 5;
```

Look at the top row:

| What you see | What it means | What to do |
| --- | --- | --- |
| `status_code` 200 | Right: the calls get through. | Nothing. |
| 307 or 308 | The address is being redirected. | Use `https://bills.gtchickens.com` itself in both jobs and run `cron.sql` again. |
| 401, and the answer says "This address is for the app's scheduled jobs only" | The secret in the jobs does not match `CRON_SECRET` in Vercel, or Vercel was not redeployed after it was set. | Check both values. Redeploy if you changed Vercel. Run `cron.sql` again. |
| 401 or 403 with any other answer (a Vercel sign-in page) | The address is a protected Vercel address, not the custom domain. | Use `https://bills.gtchickens.com` and run `cron.sql` again. |
| 404, or no status code and an `error_msg` | The address is wrong. | Check the address and run `cron.sql` again. |

Do not go by `cron.job_run_details`. It says "succeeded" as soon as a call is queued, even if the app turned it away.
`net._http_response` keeps the app's answers for about 6 hours.

To send another test call later, using the address and secret the job already holds, run:

```sql
select net.http_post(url := substring(command from $$url := '([^']*)'$$),
  headers := substring(command from $$headers := '([^']*)'::jsonb$$)::jsonb,
  body := '{"job": "tick"}'::jsonb) from cron.job where jobname = 'gt-bills-tick';
```

Then look at `net._http_response` again as above.

**If you ever change CRON_SECRET** in Vercel, redeploy, then run `cron.sql` again with the new value.

**The morning copy.** Once Reckon is connected (part 7), Settings > **Reckon connection** shows when the morning copy
last reached the app. If a weekday's copy has not arrived by 8:05 am, a warning shows there and above the bills
ready to send. Check `net._http_response` (above) the next morning after 6:05 am.

## 7. Reckon

You need Reckon's approval for this part: the client ID and client secret from Reckon's email, and the subscription
key from the developer portal. Put them in Vercel (section 4.2) and redeploy before you start.

### 7.1 Before you connect

**The callback address.** When Reckon has finished signing you in, it sends you back to the app at a fixed address,
the "callback". The address registered with Reckon (on the application, see `reckon-api-application.md`) and the
`RECKON_REDIRECT_URI` setting in Vercel must match exactly, character for character:

```text
https://bills.gtchickens.com/api/reckon/callback
```

Same `https`, no `www`, no slash on the end. If they differ, Reckon shows an error instead of its sign-in page, or
the app says "Reckon didn't recognise this app's client ID, client secret or callback address". To change the address
registered with Reckon, ask Reckon support.

**Prepare the company file** (if you have not already, following `reckon-api-application.md`):

1. In Reckon Accounts Hosted, open the company file as the Admin user. Go to **Company > Users > Set Up Users and
   Roles** and add a user just for this app, for example `GT Bills API`. Give it the **Full Access** role and a
   password. Keep both the name and the password to 20 characters or fewer. Both are case-sensitive. Save the
   password in your password manager.
2. Nobody may ever log in to Reckon as that user. If a person is logged in with it, Reckon turns the app away.
3. The company file must be in multi-user mode whenever bills are sent: **File > Switch to Multi-user Mode**.
4. Note the company file's location: inside Reckon, press **Ctrl+1**. It looks like `Q:\Your Company.QBW`.

### 7.2 Connect in Settings

**What it is for:** links the app to your Reckon login and to the company file, then copies in your suppliers,
accounts, tax codes, items and classes.

Sign in to the app and open **Settings**. The **Reckon connection** tab walks through five steps.

![Settings, Reckon connection tab: the five steps, each with a tick once it is done](screenshots/settings-reckon.png)

1. **Keys installed.** This shows a tick when the Reckon keys, `SECRETS_KEY` and the callback address are all in
   Vercel. If it does not, it names what is missing: add it in Vercel and redeploy (section 4.4).
2. **Connect to Reckon.** Press **Connect to Reckon**. Reckon's sign-in page opens. Sign in with your Reckon Hosted
   **User ID** (the number that looks like `1234567-1`), not your username, and your Hosted password. If you do not
   know your User ID, sign in to the Reckon Accounts Hosted dashboard and open **Control Panel > Manage Users**. Allow
   the access it asks for. Reckon sends you back to Settings. Finish within ten minutes, in the same browser.
3. **Company file.** Press **Find my company files** and pick the G&T file. If it lists nothing, type the location
   from Ctrl+1 into **Company file location**. Then enter the app's own Reckon user in **Company-file user name** (for
   example `GT Bills API`) and its password in **Password for that user**. Press **Save**. The password is kept
   encrypted and never shown again.
4. **Test the connection.** Press **Test the connection**. The company file must be in multi-user mode.
5. **Copy lists from Reckon.** Press it. It copies the suppliers, accounts, tax codes, items and classes. Later the
   button reads **Copy lists again**: use it after you change anything in Reckon's lists, so the app sees the change
   straight away instead of the next morning.

**It worked if** the tab shows "Reckon is set up".

**If it did not,** the tab shows Reckon's answer in plain words. The most common ones:

| Message starts | What to do |
| --- | --- |
| "Reckon didn't accept this app's sign-in" | Press **Connect again** and sign in with the Hosted User ID (like 1234567-1), not the username. |
| "Reckon didn't accept the company file username and password" | Check them in Reckon (Company > Users > Set Up Users and Roles). They are case-sensitive. After a few wrong tries Reckon blocks the file for a while: wait 15 minutes. |
| "Reckon couldn't open the company file" | The location is wrong. Press Ctrl+1 in Reckon and copy it exactly. |
| "Someone has the company file open in single-user mode" | In Reckon: **File > Switch to Multi-user Mode**, or ask the person to close the file. |
| "The Reckon user this app signs in with is already logged in" | Someone is using the app's Reckon user. Ask them to log off (**File > Close Company/Logoff**). |
| "Reckon didn't accept this app's subscription key" | Check `RECKON_SUBSCRIPTION_KEY` in Vercel against the primary key under Profile in the developer portal. Redeploy. |

The **Reckon log** tab lists every call the app made to Reckon, newest first, with what it was for and how it ended.
If you need help from Reckon support, give them the request ID shown there.

**The Reckon sign-in runs out.** Reckon asks for a fresh sign-in every 12 months, and ends a sign-in that goes 45
days without use (the morning copy keeps it in use). The Reckon connection tab shows the date to connect again by.
When it comes, press **Connect again** and sign in as in step 2. The company file details stay as they are.

### 7.3 Settings in the Bills tab

Open **Settings > Bills** and check:

- **Tax code for purchases with GST:** normally `NCG`.
- **Tax code for GST-free purchases:** normally `NCF`.
- **How amounts are sent:** **Net** (recommended). Only choose **Gross** if Reckon is set to take amounts including
  GST: in Reckon, **Edit > Preferences > Tax > Company Preferences**, "Allow tax inclusive (gross) prices and costs to
  be entered". Without it, Reckon turns the bills away.
- **Accounts Payable account:** **Let Reckon choose**, unless your accountant says otherwise.
- **Minutes to wait before an unconfirmed send counts as failed:** leave as it is.

Press **Save** if you changed anything.

### 7.4 Reckon's own settings that matter

- **Supplier and account tax codes.** Reckon has a preference to use the supplier's tax code. When it is on and a
  supplier (or an expense account) has its own default tax code, Reckon ignores the GST the app sends and works the
  GST out itself. The bill can then land in Reckon a cent or more away from the supplier's invoice. Reckon's own
  advice for API use is not to set a default tax code on suppliers or expense accounts. Either remove those default
  tax codes, or turn the preference off. The preference is under **Edit > Preferences** in Reckon; check its exact
  name and place in Reckon. After a change, press **Copy lists again**. The app reads this preference with the lists
  and warns on a bill when it looks to be happening.
- **Multi-user mode** whenever bills are sent (section 7.1).
- **The app's own Reckon user** must keep its Full Access role, and nobody may log in with it.

### 7.5 The first live test

Unless you asked Reckon for a separate Dev account (see `reckon-api-application.md`), there is no practice company
file. The first bill the app sends goes into the real G&T file, so start with one small, ordinary bill.

1. **Choose the invoice.** A one-page invoice with GST, from a supplier already in Reckon, for a small amount, that
   has **not** been entered in Reckon. Tell whoever enters bills in Reckon not to enter this one by hand.
2. **Add it.** Press **Add invoices** and choose the file. Wait until it shows **To check**.
3. **Check it.** Open it. Compare every figure with the invoice: supplier, invoice number (Ref No.), dates, each line
   with its account and tax code, the GST and the total. Fix anything wrong. Deal with every item under **Must fix**
   and tick every item under **Please confirm**.
4. **Approve it.** Press **Approve and close** (it reads **Approve and next** if other bills are waiting to be
   checked).
5. **Send only that bill.** Open the **Ready to send** tab. Every bill there starts ticked: untick every bill except
   this one, and check the line above the list says "1 of N ticked". Press **Send 1 to Reckon**, then **Send 1 to
   Reckon** again in the box that asks you to confirm.
6. **Wait** until it shows **In Reckon** (usually under a minute, sometimes a few minutes).
7. **Look at it in Reckon.** Open the supplier in Reckon and find the bill. Check the supplier, the date, the due
   date, the Ref No., each line (account, amount, tax code), the GST and the total against the invoice. The bill's
   Memo starts with a reference beginning `GTB-`: that is how you can tell a bill the app sent from one typed in by
   hand.

**If everything matches,** try a credit note next, and then an invoice with some GST-free lines, the same careful
way. After that, send in small batches for the first week and look at each one in Reckon.

**If anything looks wrong:**

- Do not send anything else yet.
- Correct the bill in Reckon by hand (or delete it there and enter it by hand). The app does not change a bill once it
  is in Reckon.
- Note what was wrong. Take a screenshot of the bill in the app and of the bill in Reckon, and open the **Reckon log**
  tab in Settings. Send these to whoever looks after the code.
- If the bill shows **Not sent**, Reckon did not create it. Read the reason on the bill, fix it, and send it again.
- If it stays on **Checking with Reckon**, do not enter it by hand. See "Not sure if it went in" in part 10.

## 8. Staff

Open **Settings > Staff**.

**Adding someone.** Under **Add a person**, enter their **Name**, their work **Email**, and their **Role**: **Staff**
for ordinary use, **Admin** for people who may also change Settings, connect Reckon and manage staff. Press **Add
person**. They can sign in straight away at https://bills.gtchickens.com with a code emailed to them. Ask the first
person you add to sign in on their own computer, so you know the emails reach addresses other than yours.

**Switching someone off.** In the list of people, untick **Active** on their row, then press the save button at the
end of that row (a small button with a disk picture and no words; it lights up once you change something). They can
no longer sign in, and if they try they are told they are not active. Their name stays on the bills they worked on.
Tick it again to let them back in. Always switch people off here: changing the staff table in Supabase does not stop
their sign-in.

**Removing someone.** Only for someone added by mistake who has never signed in: press the bin button at the end of
their row (it says "Remove from the list" when you rest the pointer on it), then press **Remove** to confirm. Anyone
who has signed in can only be switched off, so the history of who did what stays complete.

**Phones and computers.** The app needs a browser from 2023 or later: on an iPhone or iPad, iOS 16.4 or later
(**Settings > General > Software Update**); on a computer or an Android phone, Safari 16.4, or Chrome, Edge or Firefox
111, or later. An iPhone 6s, 7 or first SE, or an iPad Air 2, cannot go past iOS 15, so it cannot use the app. On an
older browser the page may show, but nothing on it works: pressing a button does nothing.

**Notes:**

- You cannot switch yourself off, take away your own admin role or remove yourself. Another admin can. It is wise to
  have two admins.
- A row that says **Set up sign-in** or **Fix sign-in** has no working sign-in yet (for example a row added with SQL).
  Press it to make one.
- A warning "Supabase still lets anyone make a sign-in for themselves" means "Allow new users to sign up" is on
  in Supabase. Turn it off (section 2.4).
- An email address cannot be changed once the person has signed in. Add them again under the new address and switch
  off the old row.

## 9. Day to day

### 9.1 Adding invoices

Press **Add invoices** at the top of the screen, or drop files anywhere on the Inbox page. On a phone, **Add
invoices** lets you take a photo or choose files (an iPhone needs iOS 16.4 or later: see part 8). When the To check
tab is empty, the page also shows its own button (**Choose files** on a computer, **Take a photo or choose files** on
a phone).

The app takes a PDF, a photo (JPEG, PNG, WebP or GIF) or a saved email (.eml or .msg), up to 25 MB each. In practice
the reader takes files up to about 21 MB: split or rescan anything bigger.

- One file can hold several invoices. Each becomes its own bill.
- A statement or a remittance is marked **Not an invoice**, and no bill is made.
- A file that could not be read is listed under **Files that need attention**, with the reason, a **Try again**
  button and a way to remove it.

### 9.2 Emailed invoices

**The app does not collect invoices from a mailbox.** Nothing reads email by itself. When an invoice arrives by
email, save its PDF and add that, or save the whole email as a file (.eml or .msg) and add the email: the app reads
the invoices attached to it.

### 9.3 Checking and approving

Open a bill from the **To check** tab. The original document is shown beside the bill.

![A bill being checked: the original invoice on the left, the bill read from it on the right, and the Approve buttons along the bottom](screenshots/review.png)

1. Compare the supplier, Ref No. (the supplier's invoice number), dates, lines, GST and total with the document. Fix
   anything wrong.
2. If the supplier is not in Reckon yet, use **Not in Reckon yet? Add supplier**. This adds the supplier to Reckon
   straight away.
3. Deal with everything under **Must fix**. The bill cannot be approved until these are gone.
4. Read everything under **Please confirm** (section 9.7) and tick each one once you have checked it.
5. Press the main button: **Approve and next** when more bills are waiting, which opens the next one, or **Approve
   and close** when this is the last. **Approve** on its own approves the bill and stays on it. Or **Discard** it if
   it should not go to Reckon (a discarded bill can be restored later).

### 9.4 Sending

Before sending, make sure the Reckon company file is in multi-user mode and nobody is logged in to Reckon as the
app's own user.

1. Open the **Ready to send** tab.
2. Every bill starts ticked. Untick any you do not want to send now. (The box at the top unticks them all, or ticks
   them all again.)
3. Press **Send N to Reckon**, then **Send N to Reckon** again in the box that asks you to confirm.
4. A strip at the top of the Inbox says **Sending N bills to Reckon**. The bills move to the **Sending and
   problems** tab, shown as **Sending**, and then to **In Reckon**. This usually takes under a minute, sometimes a
   few minutes. You can keep working meanwhile.

![Ready to send: three approved bills, each ticked, the total of those ticked, and the Send 3 to Reckon button](screenshots/ready-to-send.png)

To change a bill that is ready to send, open it and press **Change it**. It goes back to **To check**, to be checked
and approved again.

### 9.5 Sending and problems

This tab holds what needs attention after sending.

![Sending and problems: one Ironbark bill that Reckon did not create, with Reckon's reason and a Send again button](screenshots/sending-and-problems.png)

- **Not sent:** Reckon did not create the bill. The reason is shown on it. Fix the cause (open the bill if the bill
  itself needs changing, then approve it again), then press **Send again**, or **Send all N again** for several.
- **Checking with Reckon:** it was sent, but Reckon has not confirmed it. The app keeps asking. Do not enter it in
  Reckon by hand. Anyone can press **Check with Reckon again**. See "Not sure if it went in" in part 10.
- **Sending:** on its way. Wait.

### 9.6 The Check in Reckon panel

Sometimes Reckon creates a bill that is not exactly what was sent. Usually Reckon has worked the GST out itself and
the total is a few cents (or more) away from the supplier's invoice. Or the same bill turns out to be in Reckon twice.
Or it went in on an earlier send, before it was changed. The bill is in Reckon all the same, so the app flags it:

- a red banner, "N bills in Reckon need checking there", at the top of the Inbox on every tab, with a **See Sending
  and problems** button (on the Sending and problems tab itself, these bills head the list);
- a red **Check in Reckon** tag on the bill in the lists;
- a red notice on the bill's own page, with both totals and what to do in Reckon.

**What to do:** open the bill, read the notice, then correct the bill in Reckon by hand (or delete the extra copy).
Then come back to the bill and press **Checked in Reckon**. The flag goes, and the bill's history records who checked
it. If it keeps happening for one supplier, see the tax code settings in section 7.4.

### 9.7 Warnings staff will meet

Items under **Must fix** block approval. Items under **Please confirm** need a tick once checked. The most common:

| Warning (in short) | What to do |
| --- | --- |
| The bank details on this document are not the ones last confirmed for this supplier | Changed bank details are how payment scams work. Before anything is paid, phone the supplier on a number you already have, never one from this document. |
| Another document from this supplier with this Ref No. is already in the app | Check it is not the same invoice added twice. If it is, discard this one. |
| Reckon already has a bill from this supplier with this Ref No. (the bill is Not sent) | Usually it is already in Reckon: discard it. If it really is a separate invoice, open it, tick the duplicate warning, approve it again and send it again. |
| The ABN on the document is not the ABN Reckon has for this supplier | Check the right supplier is chosen and the document is genuine. |
| The ABN on the document is not a valid ABN | It may be misread, or the document may not be genuine. Check the original. |
| GST is being claimed, but no ABN could be read | A tax invoice must show the supplier's ABN. Check the document before claiming the GST. |
| The reader was not confident about this document | Check every figure against the original. |
| The totals, the GST or the lines do not add up, or no total was found | Compare the subtotal, GST and total with the document and correct them. A balance brought forward is not part of the invoice. |
| The amount due differs from the total | Check the total against the document. |
| The invoice date is a long time ago, or in the future | Check the year, and that the invoice has not been entered before. |
| This document is addressed to another business | Check it is meant for G&T before entering it. |
| No GST amount was found on the document, but GST is being claimed | Look at the document. Tick only if it shows the GST or says its total includes GST. |
| Part of the bill is treated as GST-free without the document saying so | Usually a misread total or GST, or a balance brought forward. Correct it, or tick if it is right. |
| Reckon may ignore the GST on this line | See section 7.4. You can tick it and send: the app compares what Reckon creates and flags it for checking if it differs. |
| The currency is unclear, or not Australian dollars | Do not approve it. Enter it in Reckon by hand. |
| The reader left a note | Read it and act on it. |
| A line has an amount of zero | Remove the line if it is not needed. |
| (Must fix) A supplier, account, tax code, item or class is missing, unknown or inactive | Choose another. If it is inactive or new in Reckon, fix it in Reckon and press **Copy lists again** in Settings. |
| (Must fix) No supplier, no Ref No., no date, no total, or a line with no account or tax code | Fill it in from the document. |

### 9.8 The Suppliers page

**Suppliers** in the menu lists the suppliers copied from Reckon. Search by name or ABN, and open one to see how its
bills are coded:

![One supplier's screen: how its bills are coded (One line, the usual account and the tax code), its reading notes, and the bank details last confirmed](screenshots/supplier.png)

- **How bills are coded:** whether each bill comes across as **One line** or **Every line**; the **Usual account**
  (every bill from this supplier starts on it); a **Usual class**, if its bills always carry the same one; and the
  **Tax code when the invoice does not say**. Press **Save** after a change. The person checking a bill can still
  change anything on it.
- **Reading notes:** short notes for the AI reader about this supplier's invoices.
- **Learnt line rules:** what the app has learnt from approved bills. Each rule can be forgotten.
- **Bank details last confirmed:** the bank details on this supplier's last approved invoice. The bank-details
  warning in section 9.7 compares new invoices with these. Use **Forget these details** only when the saved details
  are wrong.

Nothing on this page changes Reckon.

### 9.9 Bills already in Reckon

The **In Reckon** tab lists the bills and bill credits the app has created in Reckon, newest first. Search it by the
supplier's name or the Ref No. Open one to see when it was created in Reckon and as which transaction (Reckon's
transaction ID, which Reckon support asks for), who approved it and who sent it, with the original document beside
it. It cannot be changed in the app any more: to change it, change it in Reckon.

![The In Reckon tab: three bills the app has created in Reckon, each with the day it was sent, and a search box](screenshots/in-reckon.png)

## 10. Troubleshooting

The app's messages are written to say what to do. This table collects the ones you are most likely to meet. The left
column is the start of the message as staff see it.

### Signing in

| What you see | What it means | What to do |
| --- | --- | --- |
| No sign-in email arrives | The email was not sent, or was filtered. | Look in junk mail. Check the sending service's log for the email. Check Supabase, Authentication > Emails > SMTP Settings. Ask a staff member at another address to try (section 8). |
| "The sign-in email could not be sent, because the app's email settings have not been finished." | Supabase is still using its built-in test sender. | Set up custom SMTP (section 2.4). |
| "The sign-in email could not be sent. Try again in a minute; if it keeps happening, let John know." | Supabase could not hand the email to your sending service. | Check the host, port, username and password in SMTP Settings against the sending service, and that the sending address is verified there. |
| "Too many sign-in emails have been asked for. Wait a few minutes, then try again." | The hourly email limit, or the minimum gap between emails to one person, was reached. | Wait. If it happens often, raise the limit in Authentication > Rate Limits (section 2.4). |
| "Too many tries. Wait a few minutes, then ask for a new sign-in email." | Too many wrong codes. | Wait, then ask for a new code. |
| "That email address is not on the G&T staff list." | There is no sign-in for this address. Nobody has added it, or it was added but its sign-in was never made. | Add the person in Settings > Staff. If they are already there and their row shows **Set up sign-in** or **Fix sign-in**, press it. |
| "That email address is not active on the G&T staff list, so it cannot sign in." | The person has been switched off. | Tick **Active** on their row in Settings > Staff, if they should be let in. |
| "That code did not work." | A wrong or old code. | Use the code from the newest email. Codes run out after the time set in section 2.4. |
| The email has a link but no code | The Magic Link template still has its link. | Fix the template (section 2.4). |
| "That sign-in link was opened in a different browser or on a different device" | A link from an old-style email was opened elsewhere. | Type the code instead, on the device that asked for it. |
| "Not on the staff list" page after signing in | The sign-in exists, but no active row on the staff list matches it. | In Settings > Staff, check the person is there with **Active** ticked. If their row shows **Set up sign-in** or **Fix sign-in**, press it. Then they sign in again. |

### Scheduled jobs

Check these with the `net._http_response` query in part 6.

| What you see | What it means | What to do |
| --- | --- | --- |
| `status_code` 307 or 308 | The jobs call an address that is redirected (a `.vercel.app` address, or a domain sent on to another one). | Run `cron.sql` again with `https://bills.gtchickens.com`. |
| 401, with "This address is for the app's scheduled jobs only" | The secret in the jobs differs from `CRON_SECRET` in Vercel, or Vercel was not redeployed after `CRON_SECRET` was set. | Make the two match, redeploy, and run `cron.sql` again. |
| 401 or 403 with a Vercel page | The jobs call a protected Vercel address. | Use the custom domain. |
| 404, or an `error_msg` | The address is wrong. | Check it and run `cron.sql` again. |
| "The automatic morning copy from Reckon did not happen" (Settings, and above the bills ready to send) | No morning copy arrived by 8:05 am. | Check `net._http_response`. Check the jobs exist: run `select jobname, schedule, active from cron.job;` and look for `gt-bills-tick` and `gt-bills-sync`. If they are missing, run `cron.sql` again. Meanwhile press **Copy lists again** in Settings. |

### Not sure if it went in

A bill shows **Checking with Reckon** when it was sent but Reckon's answer never came back clearly. The app never
sends such a bill again on a guess. It asks Reckon for bills from that supplier with that Ref No., and looks for the
`GTB-` reference the app puts at the start of the Memo.

1. **Do not enter it in Reckon by hand,** and do not send it again.
2. Wait. The app keeps checking, every few seconds while someone has it open and every 5 minutes otherwise. Most
   settle within minutes. You can press **Check with Reckon again**.
3. If Reckon has it, the bill moves to **In Reckon** by itself. If Reckon does not have it once the waiting time in
   Settings > Bills has passed, the bill moves to **Not sent**, with a note that it is safe to send again.
4. If it is still stuck after an hour or so, an admin can look in Reckon for a bill from that supplier with that Ref
   No. If it is there with a Memo starting `GTB-`, press **Check with Reckon again**. If it is definitely not there,
   press **Mark as not sent** on the bill's page, then send it again from **Sending and problems** (**Send again**:
   it does not need approving again). If it is there but typed in by hand
   (no `GTB-` Memo), do not mark it: tell whoever looks after the books.

Related messages:

| What you see | What to do |
| --- | --- |
| "Reckon is still working on the last request, so nothing new was sent." | Give it a minute or two, then try again. |
| "Sending to Reckon is paused after several errors in a row, so nothing was sent." | Fix the cause of the errors (the bills' reasons and the Reckon log tab show it), then press **Resume sending** in Settings > Reckon connection. |
| "Reckon has temporarily blocked this company file after several failed requests in a row" | Do not keep retrying. Fix the cause (usually the company file user name or password), wait 15 minutes, then try again. |
| "Someone has the company file open in single-user mode" | In Reckon: **File > Switch to Multi-user Mode**. |
| "The Reckon user this app signs in with is already logged in to the company file" | Someone is using the app's Reckon user: ask them to log off. Or the app has just sent something: wait a few minutes. |
| "Reckon didn't accept this app's sign-in" | An admin presses **Connect again** in Settings and signs in with the Hosted User ID. |
| "Reckon didn't recognise this app's client ID, client secret or callback address." | Check `RECKON_CLIENT_ID`, `RECKON_CLIENT_SECRET` and `RECKON_REDIRECT_URI` in Vercel against Reckon's email and the registered callback (section 7.1). Redeploy. |
| "The sign-in with Reckon took longer than ten minutes, or was started in a different browser or from a different address." | Connect again, from https://bills.gtchickens.com, and finish within ten minutes. |
| "This app has not been set up to talk to Reckon yet." | The Reckon settings are missing from Vercel (section 4.2). |
| "This app cannot keep the Reckon sign-in safe yet because its SECRETS_KEY setting is missing or not usable." | Add `SECRETS_KEY` in Vercel (section 4.2) and redeploy. |
| "The app could not read its saved Reckon sign-in details." | `SECRETS_KEY` has changed. Put the old value back if you have it. If not, connect to Reckon again and type the company file password again (section 7.2). |

### The AI reader

| What you see | What to do |
| --- | --- |
| "The AI reader declined to read this document" | Check it is the right file. If it is an ordinary supplier invoice, enter it in Reckon by hand this time, and tell whoever looks after the code. |
| "The AI reader is busy at the moment. Wait a minute and try again." | Wait, then press **Try again**. |
| "The AI reader is not connected: its key is missing or was not accepted." | Check `ANTHROPIC_API_KEY` in Vercel. Make a new key if needed (part 3), then redeploy. |
| "The AI reader would not take this document" | If only one file gets this, save it as a PDF on its own and add it again. If every document gets it, the Anthropic account is the cause. In the Anthropic Console check three things: the credit balance (**Settings > Billing**), your own **Monthly spend limit** (**Spend limits**), and that the key's **Scope** is the workspace, not the whole organisation (part 3). |
| "The AI reader's account needs attention before it can read documents (a billing problem)." | In the Anthropic Console, **Settings > Billing**: buy credits, or fix the payment card. |
| "The AI reader has reached its spending limit" | This is the monthly cap of your Anthropic usage tier, not the limit you set yourself. Ask for a higher tier with **Request tier increase** on the **Rate limits** page (platform.claude.com/spending/rate-limits), or wait for the new month (it starts again at 00:00 UTC on the 1st, which is 10 or 11 am in Melbourne). |
| "The AI reader's key is not allowed to do this." | In the Anthropic Console, **API keys**, check the key is still active and belongs to the workspace. If in doubt, make a new key (part 3), put it in `ANTHROPIC_API_KEY` in Vercel and redeploy. |
| "The AI reader is set to a model that is not available." | Remove or correct `CLAUDE_MODEL` in Vercel and redeploy. |
| "The AI reader took too long to answer." or "could not be reached" or "had a problem at its end" | Try again in a minute. If one file keeps failing, split it. |
| "This document is too long for the reader to finish in one go." | Split the file and add a few invoices at a time. One very long invoice: enter it by hand. |
| "The reader's answer for this document came back garbled" | Try again. If it happens again, tell whoever looks after the code. |
| "The reader could not open this file. It may be damaged, or locked with a password." | Save or scan it again as an ordinary PDF and add that. |
| A message about a HEIC photo | Save it as a JPEG or a PDF. On an iPhone, Settings > Camera > Formats > Most Compatible makes the camera save JPEGs. |

### A document that is too large

| What you see | What to do |
| --- | --- |
| "... and the largest file that can be added is 25 MB." | Scan it again at a lower quality, or split it into smaller files. |
| "This file is N MB, which is too big for the reader to take in one go (it can take files up to about 21 MB)." | Split the PDF into a few pages each, or scan it again at 200 dpi. |
| "This file is too big for the reader. Scan it at a lower quality or split it into smaller files" | The same. |
| "A picture in this file is too large for the reader." | Save a smaller copy, or scan the page to PDF. |
| "The PDFs attached to this email have N pages between them, which is more than the reader can take at once (600)." | Save the attachments from the email and add them one at a time. |

### Other things

- **A page will not load, or shows an error for everyone:** look at the project in Vercel. A failed deployment shows
  in red under Deployments. Open it and read the build log, or roll back (part 12).
- **Something odd with Reckon:** Settings > **Reckon log** shows every call to Reckon, newest first, with what was
  sent (**Show what was sent**) and how it ended. Reckon support may ask for the request ID shown there. Entries older
  than 180 days are deleted by the morning job.

## 11. If Reckon says no

If Reckon will not give API access for this app, the app cannot send bills to Reckon. There are two other ways:

- **A commercial service such as Billsy.** These services read supplier invoices and send them to Reckon themselves,
  under their own agreement with Reckon. They charge a monthly fee. Check on the service's website that it works with
  Reckon Accounts Hosted, and what it costs.
- **Importing bills from a file (IIF).** Reckon Accounts can import IIF files (Intuit Interchange Format). It is not
  confirmed that Reckon Accounts Hosted can, or who may do it there: Reckon's help says importing and exporting data
  is one of the rights only the company file's built-in Admin user has, and one Hosted help article says exporting to
  IIF does not work for a Hosted login with an Administrator role. Ask Reckon support, or search help.reckon.com for
  "IIF", before you rely on it.

**The app does not make IIF files today.** Building that would be new work.

## 12. Updating the app later

**How updates arrive.** Changes to the code go into the GitHub repository's main branch. Vercel builds and puts each
change live by itself within a few minutes. You can watch it under **Deployments**.

**When an update changes the database** (`supabase/schema.sql`), it comes with a note saying so.

1. Choose a quiet time. Open the Inbox, **Sending and problems** tab, and make sure no bill shows **Sending** or
   **Checking with Reckon**. If any do, wait until they settle.
2. Run the new `schema.sql` in the Supabase SQL Editor, the same way as in section 2.2. Get the latest code with
   `git pull` first, as that section says, or you will run the old file.
3. Let the code update go live, and follow anything else the note says. (Some updates ask for bills that were Not
   sent or Checking with Reckon at the time to be approved again.)

**When an update changes the scheduled jobs** (`supabase/cron.sql`), get the latest code with `git pull`, then run it
again as in part 6, with the same address and CRON_SECRET.

**When an update adds a setting** to `.env.example`, add it in Vercel (section 4.2) and redeploy.

**After any update,** sign in, open Settings > **Reckon connection** and check it still says "Reckon is set up".

**If an update breaks something,** go to **Deployments** in Vercel, find the last deployment that worked, and use its
**...** menu to make it the live one again (Vercel calls this promoting, or rolling back; check the exact wording in
the dashboard). This puts back the old code only. It does not undo a database change.

## 13. Backing up

**The database.** On the Pro plan, Supabase backs up the database every day and keeps each backup for 7 days. You
can see them under **Database > Backups**, and Supabase can put one back for you. You may not be able to download
them there: new projects use a kind of backup that can be restored but not downloaded.

For a longer history, keep your own copy. Once a month, ask whoever looks after the code to make one with the
Supabase command-line tool (`supabase db dump`). They will need the database password from section 2.1. Keep the copy
somewhere safe: it holds the staff list, every bill and its history, and the encrypted Reckon details.

Supabase also sells point-in-time recovery as an extra. It costs about US$100 a month for 7 days of history, and it
needs a larger computer for the project (at least the **Small** size, which costs more again). Check the prices in
the dashboard. For an app this size the daily backups and a monthly copy are usually enough.

**The invoice files are not in those backups.** Supabase's backups cover the database, not the stored files. Reckon
holds the bills, but not the suppliers' PDFs. The ATO expects you to keep tax invoices for five years, so keep the
originals where they arrive (for example the accounts mailbox, or a shared folder) as you do now. The files the app
holds can be downloaded from Supabase under **Storage**, in the `bill-documents` bucket, if you ever need them.

**The secrets.** Keep these in your password manager: `SECRETS_KEY`, `CRON_SECRET`, the Supabase secret key, the
Anthropic key, the Reckon client secret and subscription key, and the password of the app's own Reckon user.
`SECRETS_KEY` matters most: a restored database is only usable with the same `SECRETS_KEY` (otherwise connect to Reckon
again and type the company file password again).

**Reckon** keeps its own backups of the company file. Nothing in this app replaces them.
