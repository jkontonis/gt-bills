#!/usr/bin/env node
/**
 * Runs the scenarios in tools/e2e/scenarios against an app that is already up (tools/e2e/run.sh starts everything and
 * calls this). Scenario files run in name order (a1-..., a2-..., then whatever is added after them), sharing one
 * signed-in browser and one `t.state`, because each picks up where the one before left off: A3 checks a bill A2 added.
 *
 *   node tools/e2e/main.mjs            every scenario
 *   node tools/e2e/main.mjs A4         the scenarios up to and including A4 (the ones before it are what it stands on)
 *   node tools/e2e/main.mjs --only B3  B3 alone, against an app the earlier ones have already been through (run.sh
 *                                      with E2E_KEEP=1 leaves one running): for working on one scenario. The B
 *                                      scenarios make their own bills, but from sample documents of their own that
 *                                      a stack takes once (a second copy is "Already added"), so each runs once on
 *                                      a stack; to run one again, start the stack again (A10 alone can repeat).
 *   node tools/e2e/main.mjs --only A1 G1  several, in name order. G1 (the guide's pictures) is marked onRequest: it
 *                                      runs only when named like this, on a fresh stack (see the file).
 *
 * Prints one line per check, PASS or FAIL with the reason, and a summary; exits 1 when anything failed.
 * Needs E2E_APP_URL, E2E_RECKON_URL, E2E_FIXTURES and E2E_OUT, which run.sh sets.
 */
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ADMIN, APP, E2E_DIR, OUT, Run, Stop, newWindow, pageErrors, signIn } from "./lib.mjs";

const require = createRequire(import.meta.url);
let playwright;
try {
  playwright = require("playwright");
} catch {
  console.error("Playwright is not installed where Node can find it (require('playwright') failed). This run does not install it.");
  process.exit(2);
}

const SCENARIOS = join(E2E_DIR, "scenarios");
const files = readdirSync(SCENARIOS).filter((f) => /^[a-z]\d+.*\.mjs$/i.test(f)).sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
const only = process.argv[2] === "--only";
const wanted = process.argv.slice(only ? 3 : 2).map((a) => a.toUpperCase());

const scenarios = [];
for (const file of files) {
  const mod = await import(pathToFileURL(join(SCENARIOS, file)).href);
  scenarios.push({ file, id: String(mod.id), title: String(mod.title ?? file), run: mod.run, onRequest: mod.onRequest === true });
}
// a scenario marked onRequest (the guide's pictures) runs only when it is named after --only
if (!only) scenarios.splice(0, scenarios.length, ...scenarios.filter((s) => !s.onRequest));
let upTo = scenarios.length;
if (only) {
  const picked = scenarios.filter((s) => wanted.includes(s.id.toUpperCase()));
  if (picked.length === 0) {
    console.error(`No scenario called ${wanted.join(" or ") || "(none given)"}. There are: ${scenarios.map((s) => s.id).join(", ")}`);
    process.exit(2);
  }
  scenarios.splice(0, scenarios.length, ...picked);
  upTo = picked.length;
} else if (wanted.length > 0) {
  const last = Math.max(...wanted.map((w) => scenarios.findIndex((s) => s.id.toUpperCase() === w)));
  if (last < 0) {
    console.error(`No scenario called ${wanted.join(" or ")}. There are: ${scenarios.map((s) => s.id).join(", ")}`);
    process.exit(2);
  }
  upTo = last + 1;
}

const started = Date.now();
// LANG: the browser's own parts in Australian English, as the office has them, so a date box shows 14/12/2026 and
// not 12/14/2026. On Linux, Chromium takes this from LANG; --lang and the window's locale do not change a date box.
const browser = await playwright.chromium.launch({
  headless: process.env.E2E_HEADED !== "1",
  env: { ...process.env, LANG: "en_AU.UTF-8", LANGUAGE: "en_AU:en" },
});
const t = new Run(browser);
try {
  t.page = await newWindow(browser);
  await signIn(t.page, ADMIN);
  t.check(pageErrors.length === 0, "no script errors in the page while signing in", pageErrors.join(" | "));
} catch (e) {
  t.scenario = "--";
  t.line(false, `the admin signs in at ${APP}`, e instanceof Error ? e.message.split("\n")[0] : String(e));
}

for (const s of scenarios.slice(0, upTo)) {
  t.scenario = s.id;
  t.shotNo = 0;
  console.log(`\n${s.id}  ${s.title}`);
  const begun = Date.now();
  const errorsBefore = pageErrors.length;
  try {
    if (!t.page) throw new Stop("nobody is signed in");
    await s.run(t);
  } catch (e) {
    if (!(e instanceof Stop)) t.line(false, "the scenario ran to the end", e instanceof Error ? (e.stack ?? e.message).split("\n").slice(0, 3).join(" | ") : String(e));
    else t.line(false, "the scenario ran to the end", e.message);
    if (t.page) await t.shot(t.page, "stopped-here");
  }
  const thrown = pageErrors.slice(errorsBefore);
  t.check(thrown.length === 0, "no script errors in the page", thrown.join(" | "));
  console.log(`    (${((Date.now() - begun) / 1000).toFixed(1)} s)`);
}

await browser.close();
console.log(`\n${t.passed} passed, ${t.failed} failed, in ${((Date.now() - started) / 1000).toFixed(0)} s. Screenshots: ${join(OUT, "shots")}`);
if (t.failed > 0) {
  console.log("\nFailed:");
  for (const f of t.failures) console.log(`  ${f}`);
}
process.exit(t.failed > 0 ? 1 : 0);
