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

## The everyday flow in a real browser

`npm run e2e` (the same as `bash tools/e2e/run.sh`) drives the app in headless Chromium the way the office uses it: first run and connecting Reckon, adding every sample invoice (by Add invoices and by dragging), checking each one beside the original, keyboard use, the learning from approved bills, sending to the mock Reckon, looking back at bills in Reckon, the supplier screens, the poultry supplier's weekly invoice, and tabs pressed and searches sent the moment a screen appears, 50 times over (A10: one of these used to be lost now and then). Then the B scenarios take things going wrong and the admin side: Reckon turning a bill away (B1), the answer to a send lost (B2, B3), a bill already typed into Reckon (B4), sending paused after errors (B5), the Reckon sign-in running out (B6), two people on one bill and two sends at once (B7), the reader failing (B8), what ordinary staff, signed-out people and strangers can do (B9), discard and restore (B10), Settings and the Reckon log (B11), and a phone and the dark look (B12). Each scenario is a file in `tools/e2e/scenarios/` and each check prints one line, `PASS` or `FAIL` with the reason. It checks what is on the screen and also what the database and the mock company file hold (every Bill and Bill Credit, to the cent).

It needs Playwright and its Chromium where `require('playwright')` finds them, and it brings up everything else itself, on its own ports (`tools/e2e/e2e.env`: gateway 55321, Postgres 55322, PostgREST 55330, fake Anthropic 55340, mock Reckon 55010, app 55300), so it can run while your own stack is up. It does not touch your stack's data. What it does, in order: wipes its own data folder, writes the sample documents dated today, starts the stack and the mock Reckon, runs `next build` and `next start` with the right addresses (the fake reader's address is put on the command line, so an `ANTHROPIC_BASE_URL` in your shell does not matter), runs the scenarios, then stops everything it started, pass or fail. It exits 1 if any check failed. About six minutes: a minute for the build, a minute for A10's presses and searches, the rest the scenarios.

- `npm run e2e -- A5` runs A1 to A5 only (each scenario carries on from the ones before it). `npm run e2e -- --only A1 B3` runs just the ones named.
- `E2E_KEEP=1` leaves everything running at the end, and prints the line that runs scenarios again against it (`node tools/e2e/main.mjs --only B3`, say): for working on one scenario. A scenario that adds sample documents can do so once on a stack (the second time they are "Already added" and it fails there), so to run it again, start `run.sh` again. Stop `run.sh` (Ctrl-C, or kill its process) to stop it all.
- The pictures in `README.md` and `docs/SETUP.md` come from scenario G1, which runs only when named: `E2E_GUIDE_SHOTS=1 bash tools/e2e/run.sh --only A1 G1` writes them to `docs/screenshots/` (light look, 1440 x 900 at twice the pixels, packed harder than the browser packs them but with the same pixels). Not with `E2E_NEXT_DEV=1`. The browser is started with `LANG=en_AU.UTF-8` so that date boxes read 14/12/2026 as in the office: on Linux, Chromium's `--lang` and the window's locale do not change a date box.
- It builds into `.next`, as `npm run build` does: do not run it while `npm run dev` is running in this folder.
- Logs (the app, the stack, the build) and screenshots go to `/var/tmp/gt-bills-dev-e2e-out` when run as root, else `~/.local/state/gt-bills-dev-e2e-out`. Set `E2E_DATA` and `E2E_OUT` to move them. Each run deletes what the last run wrote there, and nothing else: `E2E_OUT` must be a new or empty folder outside the project, or one an earlier run made (it leaves a `.gt-bills-e2e-out` file there); a folder that holds anything else, such as your home folder or `/tmp`, is refused (`tools/e2e/out-folder.sh`).
- `E2E_SKIP_BUILD=1` uses the build already in `.next`: only when the last build was made by this script and nothing has changed since. `E2E_HEADED=1` shows the browser. `E2E_NEXT_DEV=1` runs `next dev` instead of a build, for React's full error messages; it leaves a development build in `.next`, so the next run must build.
- A scenario also fails when the page threw a script error while it ran. For a React hydration error (#418, the browser drew something different from what the server sent) the server's HTML and the browser's are saved beside the logs.
- To add a scenario: a file `tools/e2e/scenarios/<id>-<name>.mjs` exporting `id`, `title` and `async run(t)`. `t.page` is the admin's window, `t.state` carries things between scenarios, `t.check`, `t.equal`, `t.see` and `t.gone` record checks, `t.must` stops the scenario when a step fails, `t.shot` takes a screenshot. `tools/e2e/lib.mjs` has the helpers: `db(table, query)` reads the database, `reckonHolds()` returns what the mock company file holds, `reckonBehaves({...})` changes how the mock answers, and helpers for uploads, rows, bills and lines. Wait for something visible, never for a fixed time.

One thing this browser shows now and then, which a scenario must not hide with a retry: now and then a page of the inbox throws React's hydration error #418 and React draws the whole page again in the browser (nothing visible changes, nothing is lost). It comes with a slow connection: with 80 to 250 ms added to every request (Chrome's own network throttling, no Playwright routing) about one load of `/?tab=send` in 10 to 30 does it, and with `context.route()` on (which sends every request through Playwright) about one in 5; with neither, none in 70. A copy of React DOM that logs the mismatch shows React finishing `<main>` without taking up the finished loading boundary (`<!--$-->`, from `src/app/(app)/loading.tsx`) that the server put at its start: a race between Next 15.5 and React 19.1 over that boundary, not something the inbox draws differently. So scenarios that need the page's housekeeping held back use `holdHousekeeping()` (inside the page), not `context.route()`. A run that meets it fails on "no script errors in the page", with both copies of the page saved.

### Pieces the browser run uses that also work on their own

- A second copy of the stack: `DEV_STACK_ENV=/path/to/copy-of-dev.env DEV_STACK_DATA=/path/to/gt-bills-dev-other tools/dev-stack/start.sh` (and the same for `stop.sh`, `status.sh`, `reset.sh` and the Node tools). Give the copy its own ports.
- `node tools/dev-stack/make-fixtures.mjs --out DIR` writes the sample documents and readings to another folder; the fake reader reads them from there with `FAKE_ANTHROPIC_FIXTURES=DIR`.
- `GET /__mock/company` on the mock Reckon lists the bills, bill credits and suppliers the pretend company file holds. It keeps them in memory only, so restart the mock whenever you wipe the database. `POST /__mock/company` changes it behind the app's back, as someone in Reckon would: `{"setActive":{"list":"accounts","name":"Cost of Goods Sold:Packaging","active":false}}` (also `vendors`, `items`, `classes`, `taxCodes`), or `{"typeBill":{...}}` to type a bill in by hand (`tools/mock-reckon.ts`, `editCompany`).
- `POST /__mock/behaviour` (`reckonBehaves()` in the browser run) makes the mock misbehave: `dropNextAdd` (`"after"`: Reckon creates the next bill but the answer is lost; `"before"`: the request never arrives; `"late"`: it is created `lateWriteMs` later), `revokeTokens` (the sign-in is ended, as after 12 months), `blockAfterErrors` (Reckon's own block after so many failed sign-ins to the company file; `blocked:false` clears it), and `forceStatus` (the next answer's status, once).
- Samples for the B scenarios: `busy`, `refusal` and `garbled` (the fake reader is busy, declines, or answers garbage, every time), `busy-then-ironbark-20701` and `garbled-then-ironbark-20702` (the same, for the first read only), `basscoast-plant` (GST worked out per charge, so Reckon's own sum is a cent away), `ironbark-20611` to `ironbark-20690`, and `obrien-8915` and `mallee-31162` for the guide's pictures.
- Samples added for the browser run: `ironbark-next` (a second Ironbark invoice), `mallee-freight` (a supplier coded on its own screen), and `redgum-week-1` to `redgum-week-3` (a poultry grower: birds GST-free, cartons with GST, and a balance brought forward in week 3).

The same things as npm scripts, for when the paths are hard to remember:

| Script | What it runs |
| --- | --- |
| `npm run stack:start` / `stack:stop` / `stack:status` / `stack:reset` | `tools/dev-stack/start.sh`, `stop.sh`, `status.sh`, `reset.sh` |
| `npm run mock:reckon` | the pretend Reckon on port 4010 |
| `npm run check` | lint, type check and the unit tests, in that order |
| `npm run test:repo` | `tools/dev-stack/test-repo.sh` (the Repo contract against a real Postgres) |
| `npm run check:schema` | `tools/check-schema.sh` |
| `npm run check:app` | `app-check.mjs --full`; for another port, `npm run check:app -- --app http://localhost:3001` |
| `npm run e2e` | `tools/e2e/run.sh`, the everyday flow in a real browser, on a stack of its own |

## Good to know

- The two Supabase keys in `.env.local.example` (`NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY`) are tokens in the style of Supabase's legacy anon and service_role keys, because the gateway only understands those. The real project uses the new `sb_publishable_...` and `sb_secret_...` keys under the same names (see `.env.example`); the app takes either kind. An older `.env.local` with `NEXT_PUBLIC_SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY` still works.
- Ports: gateway 54321 (the "Supabase URL"), Postgres 54322 (user `postgres`, password `postgres`, database `gtbills`), PostgREST 54330, fake Anthropic 54340.
- The database, uploads and logs live outside the project (`~/.local/state/gt-bills-dev-stack`, or `/var/tmp/gt-bills-dev-stack` when run as root). Inside the project, every database write makes `npm run dev` rebuild and some requests fail. Set `DEV_STACK_DATA` to move it.
- To rehearse failures, upload a file named `busy.pdf` (Anthropic overloaded), `refusal.pdf` or `garbled.pdf`.
- The gateway behaves like a Supabase project with "Allow new users to sign up" off: a sign-in email or code is refused for an address with no confirmed sign-in, and a person switched off (banned) cannot finish signing in or renew a session. A stack made before this was so may have people whose sign-in was made unconfirmed at their first sign-in: Settings > Staff shows "Fix sign-in" on their row, which replaces it.
- `node tools/dev-stack/make-fixtures.mjs --date 2027-03-01` rewrites the fixtures with later dates when the sample invoices start to look overdue.
- Scheduled jobs (`supabase/cron.sql`) are not installed locally. Call `/api/cron` yourself with the header `Authorization: Bearer <CRON_SECRET from .env.local>`.
- Another PostgREST version: change `POSTGREST_VERSION` and its checksum in `dev.env`. To use one you already have, set `POSTGREST_BIN`.
