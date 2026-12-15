# G&T Bills

G&T Bills is an in-house tool for G&T Chickens Pty Ltd. Staff add supplier invoices to it. Claude, Anthropic's AI,
reads each one. A person checks every bill on screen and approves it. The app then creates it as a Bill in Reckon
Accounts Hosted.

- To try it on your own computer, see [Trying it on your own computer](#trying-it-on-your-own-computer).
- To put it live, follow [docs/SETUP.md](docs/SETUP.md) from top to bottom.
- To apply for Reckon API access, use [docs/reckon-api-application.md](docs/reckon-api-application.md). Send that
  application first, because Reckon takes a while to approve it.

## What the app does

### The life of a bill

1. **Someone adds an invoice.** They press **Add invoices**, or drop files anywhere on the Inbox page. The app takes
   a PDF, a photo (JPEG, PNG, WebP or GIF) or a saved email (.eml or .msg), up to 25 MB each.
2. **The AI reads it.** This usually takes under a minute. The reader finds the supplier, the invoice number, the
   dates, the lines and the GST. One PDF can hold several invoices; each one becomes its own bill. A credit note
   becomes a Bill Credit.
3. **A person checks it.** The bill shows next to the original document. The app lists anything that looks wrong:
   **Must fix** items stop the bill being approved, and each **Please confirm** item needs a tick.
4. **The person approves it.** It is now ready to send.
5. **Someone sends it.** They press **Send N to Reckon** (N is the number of bills chosen). The bill goes to Reckon.
6. **Reckon confirms it.** The bill is now in Reckon. Nothing more needs doing.

![The Inbox on the To check tab: five supplier bills waiting to be checked, with tabs for Ready to send, Sending and problems, In Reckon and Discarded](docs/screenshots/inbox-to-check.png)

![Checking a bill: the supplier's invoice on the left, and on the right the bill's supplier, Ref No., dates and totals read from it, with Approve and Approve and next at the bottom](docs/screenshots/review.png)

### What each status means

| Status | What it means | What staff do |
| --- | --- | --- |
| To check | Read from the document and waiting for a person to check it against the original. | Open it, compare it with the document, fix anything wrong, then approve or discard it. |
| Ready to send | Checked and approved. It goes into Reckon the next time bills are sent. | Send it. Press **Change it** if something needs fixing first. |
| Sending | On its way to Reckon now. The page updates by itself. | Wait. Do not enter it in Reckon by hand. |
| Checking with Reckon | It was sent but Reckon has not confirmed it yet. The app keeps checking and will not send it twice. | Wait. Do not enter it in Reckon by hand. Anyone can press **Check with Reckon again**. An admin can press **Mark as not sent**, but only after looking in Reckon. |
| Not sent | Reckon did not create this bill. | Read the reason, fix it, then approve and send it again. |
| In Reckon | Created in Reckon as a Bill (or a Bill Credit). | Nothing. If it has a red **Check in Reckon** tag, look at it in Reckon (see docs/SETUP.md, "The Check in Reckon panel"). |
| Discarded | Thrown out by a person. It will not go to Reckon. | Nothing. Press **Restore** to bring it back. |

The Inbox has five tabs: **To check**, **Ready to send**, **Sending and problems**, **In Reckon** and **Discarded**.
"Sending and problems" holds the bills that are Sending, Checking with Reckon or Not sent. It also holds bills that
are in Reckon but need a second look there.

The files themselves show how far they have got, in the **Files you added** list on the Inbox: **Uploading**,
**Waiting to be read**, **Reading**, then **Ready to check** (with a **Check it** button). A file can also show **Not an
invoice** (for example a statement), **Already added**, or **Could not be read** (with the reason and **Try again**).

The **Suppliers** page shows how each supplier's bills are coded, and the bank details last confirmed for it (see
docs/SETUP.md, "The Suppliers page").

## What the app does not do

- **It does not collect invoices from an email inbox.** Nothing reads a mailbox. To use an emailed invoice, save
  the email (.eml or .msg) or its PDF and add that.
- **It does not send anything to Reckon without a person.** Every bill is checked and approved by someone, and
  someone presses Send.
- **It does not pay bills.** Payments are still made in Reckon and the bank as now.
- **It does not change Reckon's lists**, with one exception. Whoever is checking a bill can add a new supplier to
  Reckon from it ("Not in Reckon yet? Add supplier"). Accounts, tax codes and items are only copied from Reckon,
  never changed.
- **It does not make IIF or other import files.**
- **It is not a backup of your invoices.** See docs/SETUP.md, "Backing up".
- **It only works with Reckon Accounts Hosted** (not Reckon One, not the desktop version).

## What it costs each month

These are the running costs once it is live. All are charged in US dollars, so the Australian dollar amount moves
with the exchange rate, and GST may be added.

| What | Plan | Cost |
| --- | --- | --- |
| Supabase (database, sign-in, file storage) | **Pro** | US$25 a month for the organisation. That includes US$10 a month of computing credit, which covers one project at the smallest size (Micro). If the PO tracker's project is already in a Pro organisation, put gt-bills in the same one: the US$25 is already being paid, but the PO tracker uses up the credit, so gt-bills adds about US$10 a month. A separate organisation costs another US$25 a month. Check the figures on the organisation's Billing page. The Free plan pauses a project after 7 days of little use and has no automatic backups, so it is not suitable for live use. |
| Vercel (runs the app) | **Pro** | Vercel's Hobby plan is for personal, non-commercial use only. G&T is a business, so you need Pro. Pro is charged per team member each month: check the current price at vercel.com/pricing. |
| Anthropic (the AI reader) | Pay as you go, with prepaid credits | See the estimate below. |
| Reckon API access | Free | Becoming a Reckon Developer Partner is free, according to Reckon's own getting-started page. Reckon has not published a charge for using the API. Ask Reckon to confirm this when they approve the application. You keep paying for Reckon Accounts Hosted as now. |
| Email sender for the sign-in codes | A sending service such as Amazon SES, Postmark, Resend or SendGrid | Usually free or a few dollars a month at this volume (a few sign-ins a day). Check the chosen service's prices. |
| Domain name | You already own gtchickens.com | No extra cost for bills.gtchickens.com. |

### Anthropic: a rough estimate per invoice

**This is a rough estimate, not a quote.** It is worked out from the reader's settings in `src/lib/extract` and
Anthropic's published prices for Claude Opus 5.5: US$4 per million tokens read, US$20 per million tokens written,
and US$0.20 per million tokens for instructions it has seen in the last few minutes (a "cached" read). A token is
roughly four letters of text.

Each read sends:

- The reader's instructions and your supplier list: about 7,000 to 8,000 tokens with 150 suppliers. These are cached.
  The first invoice in a few minutes pays a little over full price for them (about 1.25 times), and the ones after
  that pay about a twentieth.
- The answer form the reader fills in: about 1,500 to 2,000 tokens.
- The document: roughly 1,500 to 3,000 tokens a page.
- The answer, including the reader's thinking: usually 2,000 to 8,000 tokens. The app caps it at 16,000.

| Kind of document | Rough cost |
| --- | --- |
| A typical one- or two-page invoice | about US$0.07 to US$0.25 |
| A long file with many pages, or one where the reader thinks hard | US$1 or more |
| **300 invoices a month** | **about US$25 to US$75 a month** |

Reading a document again costs again. If the reader declines a document, Anthropic may pass it to another Claude
model, which can cost a little more. The Anthropic Console shows the real spending under Usage and Cost: use that
after the first month instead of this table.

## Trying it on your own computer

This runs the whole app on your Mac with pretend versions of Supabase, the AI reader and Reckon. Nothing goes to
the real Reckon, nothing is charged, and no email is sent.

### On a Mac

**1. Install the tools (once).** This installs Node (which runs the app), PostgreSQL 16 (the database) and
PostgREST (which lets the app talk to the database).

```bash
brew install node postgresql@16 postgrest
```

It worked if Terminal ends without the word "Error". If `brew` is not found, install Homebrew first from brew.sh,
then run the line again.

**2. Get the app ready.** Do this once, and again whenever the code has changed.

If you do not have the gt-bills folder yet, get a copy from GitHub. On the repository's GitHub page, press the green
**Code** button and copy the address. Open Terminal (it starts in your home folder) and run this, with
`ADDRESS-FROM-GITHUB` replaced by that address:

```bash
git clone ADDRESS-FROM-GITHUB
```

It worked if there is now a gt-bills folder in your home folder (in Finder, **Go > Home**). If it asks you to sign in
to GitHub, or says the repository was not found, ask whoever looks after the code to give you access.

Open Terminal in the gt-bills folder: type `cd ` (with a space), drag the gt-bills folder from Finder into the
Terminal window, and press Return.

If you already had the folder from an earlier try, bring it up to date first:

```bash
git pull
```

It worked if it ends with "Already up to date." or a list of changed files. If it says your local changes would be
overwritten, stop and ask whoever looks after the code.

Then:

```bash
npm install
```

This takes a minute or two. It worked if one of the last lines says "added ... packages" (or "up to date"). It may
also print lines starting "npm warn deprecated", and a note about "vulnerabilities" telling you to run
`npm audit fix --force`. Ignore those, and **do not run `npm audit fix`**: it would swap parts of the app for versions
it does not work with.

```bash
cp .env.local.example .env.local
```

This makes your own settings file, `.env.local`, from the example. It holds only pretend values. If you already have
a `.env.local` from an earlier try, this replaces it. That is usually what you want, because the example may have
changed. If you put a real Anthropic key in it, copy the key into your password manager first.

**3. Start the pretend Supabase and the pretend reader.**

```bash
tools/dev-stack/start.sh
```

It worked if it ends by printing the sign-ins and the addresses. If it says it cannot find PostgreSQL or PostgREST,
go back to step 1. Running `start.sh` twice does no harm.

If it says a port is already in use by something else, another program has it. Quit that program, then run
`start.sh` again. If it is another project's Supabase (for example the PO tracker's), open Terminal in that project's
folder and run:

```bash
npx supabase stop
```

Or quit Docker Desktop, which stops it too.

**4. Start the pretend Reckon.** Open a second Terminal window (Shell > New Window), go to the gt-bills folder the
same way as in step 2, and run:

```bash
npm run mock:reckon
```

Leave it running. It prints some settings and the pretend company file details. The settings are already in your
`.env.local`, so you do not need to add them.

**5. Start the app.** Open a third Terminal window and go to the gt-bills folder the same way. First check that
Terminal is not holding an AI reader address of its own:

```bash
echo $ANTHROPIC_BASE_URL
```

If that prints an empty line, start the app:

```bash
npm run dev
```

If it printed anything, start the app with this line instead. It makes the app use the pretend reader whatever
Terminal holds. Without it, every sample would fail with "The AI reader is not connected".

```bash
ANTHROPIC_BASE_URL=http://127.0.0.1:54340 ANTHROPIC_API_KEY=dev npm run dev
```

Leave it running. When it says "Ready", open Safari at http://localhost:3000.

If the window shows a note that the installed Next.js (what the app is built on) has a security problem, with a choice
of **Upgrade now** or **Skip**, choose **Skip** (it skips by itself after ten seconds) and tell whoever looks after the
code. Do not choose Upgrade now: the update is theirs to make and check, like the `npm audit fix` above. Starting the
app also writes a small file called `AGENTS.md` into the folder, for the same reminders. Leave it there.

If it says "Port 3000 is in use" and gives another port, press Control-C. Stop the other program that is using port
3000 (for example the PO tracker's own app window), then start the app again. The pretend Reckon only works with
port 3000.

**6. Sign in.** Use one of these. No email is sent: the code is always `000000`.

| Sign-in | What it can do |
| --- | --- |
| `admin@gtbills.test` | Admin: everything, including Settings |
| `user@gtbills.test` | Ordinary staff: checking, approving and sending |

It worked if the Inbox opens with a yellow note saying the lists from Reckon have not been copied in yet. Step 7
deals with that.

**7. Connect the pretend Reckon.** As the admin, open **Settings**. On the **Reckon connection** tab, press
**Connect to Reckon**. The pretend Reckon signs you straight in. Then enter the pretend company file:

| Setting | Value |
| --- | --- |
| Company file location | `Q:\Mock Company.QBW` |
| Company-file user name | `GT Bills` |
| Password for that user | `mock-file-password` |

Press **Save**. (Until then, **Test the connection** stays greyed out.)

Then press **Test the connection**. It worked if it says "The connection works" and names Demo Poultry Processors.

Then press **Copy lists from Reckon**. It worked if the top of the tab says **Reckon is set up**, with a line starting
"Copied 14 suppliers".

**8. Add the sample invoices.** They are in `tools/dev-stack/fixtures` inside the gt-bills folder. To open that
folder in Finder, run:

```bash
open tools/dev-stack/fixtures
```

Drag any of the PDFs onto the Inbox page.

| File | What it shows |
| --- | --- |
| `simple-gst.pdf` | An ordinary invoice with GST |
| `mixed-gst.pdf` | An invoice with some lines with GST and some without |
| `credit-note.pdf` | A credit note, which goes to Reckon as a Bill Credit |
| `new-supplier.pdf` | A supplier Reckon does not have yet |
| `totals-mismatch.pdf` | An invoice whose totals do not add up |
| `two-invoices.pdf` | One file holding two invoices, which become two bills |
| `statement.pdf` | A statement, which is not an invoice, so no bill is made |

**The local reader is a pretend one.** It does not read the file at all. It hands back a canned answer kept next to
each PDF (`simple-gst.json` for `simple-gst.pdf`, and so on). Any other file gets the `simple-gst` answer. To see
how the app shows a failure, add a file called `busy.pdf`, `refusal.pdf` or `garbled.pdf`.

**9. Check, approve and send one.** Add `simple-gst.pdf` if you have not already.

1. Open the **To check** tab and click the bill from **Ironbark Packaging Supplies**.
2. Under **Must fix** it says the line has no account. In the line's account box (**Choose the account**), choose
   **5020 · Cost of Goods Sold:Packaging**. Typing "Packaging" in the box finds it.
3. Press **Approve and close**. (It reads **Approve and next** if another bill is waiting.)
4. Open the **Ready to send** tab and press **Send 1 to Reckon**. Press **Send 1 to Reckon** again in the box that
   asks you to confirm.

It worked if the bill shows in the **In Reckon** tab within a few seconds. It went to the pretend Reckon only.

**10. Stop it.** Press Control-C in the app's and the pretend Reckon's windows. Then:

```bash
tools/dev-stack/stop.sh
```

To see what is running and where its files are:

```bash
tools/dev-stack/status.sh
```

To wipe the pretend database and files and start again with a clean slate:

```bash
tools/dev-stack/reset.sh
```

After a reset, do step 7 again to connect the pretend Reckon.

More detail is in [tools/dev-stack/README.md](tools/dev-stack/README.md).

### Using the real AI reader on your computer

This makes the local app read your own invoices with the real Claude. Each read is charged to your Anthropic
account, as in the estimate above. Everything else stays pretend.

**First choice: sign in with `ant`.** This needs no key.

```bash
brew install anthropics/tap/ant
```

```bash
ant auth login
```

A Safari tab opens at the Anthropic Console. Sign in (or make an account), choose the organisation that has the
credits, and approve. Then check it:

```bash
ant models list
```

It worked if it lists Claude models. If it says the sign-in has run out, run `ant auth login` again.

A note if you also use Claude Code: if Claude Code warns that its own sign-in (`/login`) is running out or has
ended, run `/login` in Claude Code first. Otherwise Claude Code can switch to this `ant` sign-in without asking, and
its use is then billed to the Console organisation.

**Second choice: an API key.** Make a new key just for your Mac, named `gt-bills-local`, in the Anthropic Console at
https://platform.claude.com/keys/api-keys. Never use the live app's `gt-bills-production` key here. Put it in
`.env.local` (see below). Do not paste it into chat or email.

**Then change `.env.local`.** Open it in TextEdit:

```bash
open -e .env.local
```

Find these two lines and put `# ` at the start of each, so they look like this:

```text
# ANTHROPIC_BASE_URL=http://127.0.0.1:54340
# ANTHROPIC_API_KEY=dev
```

If you chose the API key, add a new line under them: `ANTHROPIC_API_KEY=` followed by your key. Save the file. Then
stop the app (Control-C in its window).

Before you start it again, check your Terminal is not holding an old setting:

```bash
echo $ANTHROPIC_BASE_URL
```

If that prints an empty line, start the app:

```bash
npm run dev
```

If it printed anything, start the app with this line instead. It makes the app ignore the address Terminal holds:

```bash
env -u ANTHROPIC_BASE_URL npm run dev
```

It worked if a document you add is read with your real invoice details, not the sample answer.

To go back to the pretend reader, take the `# ` off the two lines again (and remove any real key), then restart the
app as in step 5.

### On Linux

The same steps work on Linux, with these differences:

- Install Node 20.9 or later and PostgreSQL 16 with your system's package manager. On Ubuntu 24.04, PostgreSQL 16 is:

  ```bash
  sudo apt-get install postgresql-16
  ```

  Older systems need PostgreSQL's own package source (postgresql.org/download). Ubuntu 24.04's own Node is 18, which
  is too old for Next.js 16: take Node from nodejs.org/download instead.
- You do not install PostgREST. The first `start.sh` downloads the pinned version.
- Open http://localhost:3000 in Chrome, Edge or Firefox 111 or later (the oldest the app works in, as
  docs/SETUP.md part 8 says).
- To install `ant`, follow the Linux steps on Anthropic's CLI quickstart page (platform.claude.com/docs).

## Where things live

| Path | What is there |
| --- | --- |
| `src/app` | The pages and the server routes (everything under `src/app/api`) |
| `src/components` | The screens: Inbox, the bill review screen, Settings |
| `src/lib/extract` | The AI reader: its instructions, its answer form and its limits |
| `src/lib/bills` | Checking bills (the warnings) and sending them |
| `src/lib/reckon` | Talking to Reckon, and the pretend Reckon used for trials and tests |
| `src/lib/status.ts` | The status words staff see |
| `supabase/schema.sql` | The database. Run in Supabase when setting up, and after updates |
| `supabase/cron.sql` | The scheduled jobs. Run in Supabase once the app is live |
| `tools/dev-stack` | The local trial: start, stop, sample invoices, the pretend reader |
| `tests` | Automatic checks (`npm run check` runs them with lint and type checks) |
| `.env.example` | Every live setting, with where its value comes from |
| `.env.local.example` | The pretend settings for a local trial |
| `docs/SETUP.md` | Going live, day-to-day use and troubleshooting |
| `docs/reckon-api-application.md` | What to put on the Reckon API application |

## Further reading

- [docs/SETUP.md](docs/SETUP.md): going live, step by step, then day-to-day use, troubleshooting, updates and
  backups. Its section "If Reckon says no" covers what to do if Reckon will not give API access.
- [docs/reckon-api-application.md](docs/reckon-api-application.md): the Reckon API application.
- [tools/dev-stack/README.md](tools/dev-stack/README.md): more about the local trial.
