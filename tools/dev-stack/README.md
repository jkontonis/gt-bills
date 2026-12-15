# Local stack

Runs the app on your own machine with stand-ins for Supabase, Anthropic and Reckon. No Docker, no accounts, no real keys.

1. Once: install PostgreSQL 16, PostgREST and Node 20 or later, run `npm install`, then `cp .env.local.example .env.local`. On a Mac: `brew install node postgresql@16 postgrest` (the PostgREST download from its releases page does not start on a Mac, so Homebrew's is used). On Linux: PostgreSQL 16 from your package manager (`apt-get install postgresql-16` on Debian or Ubuntu); PostgREST is downloaded by `start.sh`.
2. `tools/dev-stack/start.sh` starts Postgres with the app's schema, PostgREST, the Supabase gateway and the fake Anthropic API. On Linux the first run downloads PostgREST (pinned in `dev.env`; on x86-64 its checksum is checked too).
3. `npm run mock:reckon` in a second terminal starts the pretend Reckon on port 4010.
4. `npm run dev` in a third terminal, then open http://localhost:3000.
5. Sign in as `admin@gtbills.test` (admin) or `user@gtbills.test` (ordinary user). No email is sent: the code is always `000000`. As on the real project, signing in never makes a sign-in: someone you add in Settings > Staff can sign in straight away, because adding them makes it.
6. In Settings, connect Reckon (the mock signs you straight in), then use company file `Q:\Mock Company.QBW`, username `GT Bills`, password `mock-file-password`, and copy the lists.
7. Upload any PDF from `tools/dev-stack/fixtures/`. The fake reader answers with the reading of the same name; any other file gets the `simple-gst` reading.
8. `tools/dev-stack/status.sh` says what is running and where the data and logs are; `stop.sh` stops it all; `reset.sh` wipes the database and stored files and starts again.
9. If `echo $ANTHROPIC_BASE_URL` prints anything, start the app as `ANTHROPIC_BASE_URL=http://127.0.0.1:54340 ANTHROPIC_API_KEY=dev npm run dev`. Next.js will not let `.env.local` replace a variable your shell already has.
10. After changing `supabase/schema.sql`, run `start.sh` again: it applies the schema again every time.

## Checks

- `node tools/dev-stack/smoke.mjs` checks the stack on its own: sign-in cookie, sign-in link, who can read and write what, file upload, signed links, and sign-ins made the way Settings > Staff makes them (blocked, unblocked, deleted, and never made by asking for an email).
- `tools/dev-stack/test-repo.sh` runs `tests/repo/supabase.test.ts` against a throwaway second database (`gtbills_test`, PostgREST on 54331) and drops it afterwards.
- `node tools/dev-stack/app-check.mjs --full` drives the running app end to end: sign in, connect Reckon, read every fixture, approve one bill and send it to the mock. Add `--app http://localhost:3001` if the app is on another port.
- `node tools/dev-stack/mint-session.mjs [email]` prints a signed-in cookie for scripts and curl.

The same things as npm scripts, for when the paths are hard to remember:

| Script | What it runs |
| --- | --- |
| `npm run stack:start` / `stack:stop` / `stack:status` / `stack:reset` | `tools/dev-stack/start.sh`, `stop.sh`, `status.sh`, `reset.sh` |
| `npm run mock:reckon` | the pretend Reckon on port 4010 |
| `npm run check` | lint, type check and the unit tests, in that order |
| `npm run test:repo` | `tools/dev-stack/test-repo.sh` (the Repo contract against a real Postgres) |
| `npm run check:schema` | `tools/check-schema.sh` |
| `npm run check:app` | `app-check.mjs --full`; for another port, `npm run check:app -- --app http://localhost:3001` |

## Good to know

- The two Supabase keys in `.env.local.example` (`NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY`) are tokens in the style of Supabase's legacy anon and service_role keys, because the gateway only understands those. The real project uses the new `sb_publishable_...` and `sb_secret_...` keys under the same names (see `.env.example`); the app takes either kind. An older `.env.local` with `NEXT_PUBLIC_SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY` still works.
- Ports: gateway 54321 (the "Supabase URL"), Postgres 54322 (user `postgres`, password `postgres`, database `gtbills`), PostgREST 54330, fake Anthropic 54340.
- The database, uploads and logs live outside the project (`~/.local/state/gt-bills-dev-stack`, or `/var/tmp/gt-bills-dev-stack` when run as root). Inside the project, every database write makes `npm run dev` rebuild and some requests fail. Set `DEV_STACK_DATA` to move it.
- To rehearse failures, upload a file named `busy.pdf` (Anthropic overloaded), `refusal.pdf` or `garbled.pdf`.
- The gateway behaves like a Supabase project with "Allow new users to sign up" off: a sign-in email or code is refused for an address with no confirmed sign-in, and a person switched off (banned) cannot finish signing in or renew a session. A stack made before this was so may have people whose sign-in was made unconfirmed at their first sign-in: Settings > Staff shows "Fix sign-in" on their row, which replaces it.
- `node tools/dev-stack/make-fixtures.mjs --date 2027-03-01` rewrites the fixtures with later dates when the sample invoices start to look overdue.
- Scheduled jobs (`supabase/cron.sql`) are not installed locally. Call `/api/cron` yourself with the header `Authorization: Bearer <CRON_SECRET from .env.local>`.
- Another PostgREST version: change `POSTGREST_VERSION` and its checksum in `dev.env`. To use one you already have, set `POSTGREST_BIN`.
