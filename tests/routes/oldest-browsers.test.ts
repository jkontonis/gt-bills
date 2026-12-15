/**
 * The oldest browsers the app works in, and what the guide says about them.
 *
 * Next 16 builds the browser's code for Chrome, Edge and Firefox 111 and Safari 16.4 unless the project names browsers
 * of its own (a browserslist in package.json, or a .browserslistrc), and the code it ships with every page, the sign-in
 * page included, uses what those versions added: a class with a static block, which Safari before 16.4 cannot read.
 * There the page may show, but nothing on it works. Next 15.5 went back to Safari 12, so phones that used to work
 * stopped (an iPhone 6s, 7 or first SE stays on iOS 15). Staff add invoices from their phones (docs/SETUP.md 9.1), so
 * the guide says which phones and computers are new enough (part 8). This keeps it in step when Next moves again.
 */
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..", "..");
const read = (file: string) => readFileSync(join(ROOT, file), "utf8");
/** The text with its line breaks and runs of spaces made single spaces, as it reads. */
const flat = (text: string) => text.replace(/\s+/g, " ");

const require = createRequire(import.meta.url);
/** What Next builds for when the project names nothing: ["chrome 111", "edge 111", "firefox 111", "safari 16.4"]. */
const NEXT_TARGET: string[] = require("next/dist/shared/lib/modern-browserslist-target");

function version(browser: string): string {
  const entry = NEXT_TARGET.find((t) => t.startsWith(`${browser} `));
  expect(entry, `Next names a version of ${browser}`).toBeTruthy();
  return entry!.slice(browser.length + 1);
}

describe("the oldest browsers the app works in", () => {
  it("are Next's own, because the project names none", () => {
    const pkg = JSON.parse(read("package.json"));
    expect(pkg.browserslist, "package.json names browsers: say which in docs/SETUP.md part 8 and change this test").toBeUndefined();
    for (const file of [".browserslistrc", "browserslist"]) expect(existsSync(join(ROOT, file)), file).toBe(false);
  });

  it("are the ones docs/SETUP.md names for staff phones and computers", () => {
    const safari = version("safari");
    const chrome = version("chrome");
    // the guide gives Chrome, Edge and Firefox one number
    expect(version("edge")).toBe(chrome);
    expect(version("firefox")).toBe(chrome);

    const setup = flat(read("docs/SETUP.md"));
    const part8 = setup.slice(setup.indexOf("## 8. Staff"), setup.indexOf("## 9. Day to day"));
    expect(part8).toContain(`**Phones and computers.** The app needs a browser from 2023 or later: on an iPhone or iPad, iOS ${safari} or later`);
    expect(part8).toContain(`Safari ${safari}, or Chrome, Edge or Firefox ${chrome}, or later`);
    expect(part8).toMatch(/On an older browser the page may show, but nothing on it works/);
    // where phones come up in day-to-day use, it points back there
    const adding = setup.slice(setup.indexOf("### 9.1 Adding invoices"), setup.indexOf("### 9.2"));
    expect(adding).toContain(`(an iPhone needs iOS ${safari} or later: see part 8)`);
    // and the local set-up on Linux, where any browser might be to hand
    expect(flat(read("README.md"))).toContain(`Open http://localhost:3000 in Chrome, Edge or Firefox ${chrome} or later`);
  });
});
