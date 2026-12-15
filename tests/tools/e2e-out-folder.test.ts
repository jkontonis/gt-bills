/**
 * tools/e2e/run.sh empties its output folder (E2E_OUT) at the start of every run. It used to `rm -rf` whatever folder
 * E2E_OUT named, checking only that it was outside the project, so E2E_OUT=$HOME, /tmp or the folder that holds the
 * project would have been deleted whole. tools/e2e/out-folder.sh now refuses a folder that holds anything an earlier
 * run did not write, and deletes only what a run writes. These tests run it in throwaway folders, never the real ones.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = join(__dirname, "..", "..", "tools", "e2e", "out-folder.sh");

let base: string;
let project: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "gt-bills-out-test-"));
  // a stand-in for the project, inside a folder that also holds a person's own files
  project = join(base, "home", "gt-bills");
  mkdirSync(join(project, "src"), { recursive: true });
  writeFileSync(join(project, "package.json"), "{}");
  writeFileSync(join(base, "home", "notes.txt"), "mine");
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

function prepare(out: string, from = base) {
  const r = spawnSync("bash", ["-c", `. "$1"; prepare_out "$2" "$3" "$4"`, "_", SCRIPT, out, project, from], { encoding: "utf8" });
  return { code: r.status, path: r.stdout.trim(), why: r.stderr.trim() };
}

describe("tools/e2e/out-folder.sh: what a browser run may empty", () => {
  it("refuses a folder that holds a person's files, and leaves every one of them", () => {
    const home = join(base, "home");
    const r = prepare(home);
    expect(r.code).toBe(2);
    expect(r.why).toMatch(/must not be a folder that holds the project|already holds files/);
    expect(readdirSync(home).sort()).toEqual(["gt-bills", "notes.txt"]);
    expect(existsSync(join(project, "package.json"))).toBe(true);

    const own = join(base, "mine");
    mkdirSync(own);
    writeFileSync(join(own, "tax.pdf"), "x");
    mkdirSync(join(own, "logs"));
    const r2 = prepare(own);
    expect(r2.code).toBe(2);
    expect(r2.why).toMatch(/already holds files that this script did not write/);
    expect(readdirSync(own).sort()).toEqual(["logs", "tax.pdf"]);
  });

  it("refuses the folder holding the project, the project and anything in it, however the path is written", () => {
    for (const out of [join(base, "home"), project, join(project, "out"), join(base, "home", "x", "..", "gt-bills", "tools"), "/"]) {
      const r = prepare(out);
      expect(r.code, out).toBe(2);
    }
    // a relative path is taken from where the script was started
    expect(prepare("out", project).code).toBe(2);
    expect(prepare("../gt-bills/out", project).code).toBe(2);
    expect(existsSync(join(project, "out"))).toBe(false);
    expect(readdirSync(project).sort()).toEqual(["package.json", "src"]);
  });

  it("refuses something that is not a folder", () => {
    const file = join(base, "a-file");
    writeFileSync(file, "x");
    const r = prepare(file);
    expect(r.code).toBe(2);
    expect(r.why).toMatch(/not a folder/);
  });

  it("takes a new or empty folder, marks it as a run's own, and makes shots/ and logs/", () => {
    for (const out of [join(base, "new", "deeper"), join(base, "empty")]) {
      if (out.endsWith("empty")) mkdirSync(out);
      const r = prepare(out);
      expect(r.code, r.why).toBe(0);
      expect(r.path).toBe(out);
      expect(readdirSync(out).sort()).toEqual([".gt-bills-e2e-out", "logs", "shots"]);
    }
    // a relative path, from where the script was started
    const r = prepare("rel-out", base);
    expect(r.code, r.why).toBe(0);
    expect(r.path).toBe(join(base, "rel-out"));
  });

  it("empties a folder an earlier run made of what that run wrote, and nothing else", () => {
    const out = join(base, "run-out");
    expect(prepare(out).code).toBe(0);
    for (const dir of ["shots", "logs", "fixtures", "photos"]) {
      mkdirSync(join(out, dir), { recursive: true });
      writeFileSync(join(out, dir, "old.txt"), "old");
    }
    writeFileSync(join(out, "hydration-1-server.html"), "<html>");
    writeFileSync(join(out, "hydration-1-browser.html"), "<html>");
    writeFileSync(join(out, "my-notes.txt"), "keep me");

    const r = prepare(out);
    expect(r.code, r.why).toBe(0);
    expect(readdirSync(out).sort()).toEqual([".gt-bills-e2e-out", "logs", "my-notes.txt", "shots"]);
    expect(readdirSync(join(out, "shots"))).toEqual([]);
    expect(readdirSync(join(out, "logs"))).toEqual([]);
  });

  it("takes a folder from a run before the marker file only when it holds nothing but a run's own output", () => {
    const old = join(base, "gt-bills-dev-e2e-out");
    mkdirSync(join(old, "logs"), { recursive: true });
    mkdirSync(join(old, "shots"));
    mkdirSync(join(old, "fixtures"));
    writeFileSync(join(old, "logs", "fixtures.log"), "x");
    writeFileSync(join(old, "shots", "A1-01.png"), "x");
    writeFileSync(join(old, "hydration-2-server.html"), "x");
    const r = prepare(old);
    expect(r.code, r.why).toBe(0);
    expect(readdirSync(old).sort()).toEqual([".gt-bills-e2e-out", "logs", "shots"]);

    // the same, with something else beside it: refused, and nothing deleted
    const other = join(base, "other-out");
    mkdirSync(join(other, "logs"), { recursive: true });
    writeFileSync(join(other, "logs", "fixtures.log"), "x");
    writeFileSync(join(other, ".bashrc"), "x");
    expect(prepare(other).code).toBe(2);
    expect(readdirSync(other).sort()).toEqual([".bashrc", "logs"]);

    // only a run's folder names, but not written by a run (no fixtures.log): refused
    const lookalike = join(base, "lookalike");
    mkdirSync(join(lookalike, "photos"), { recursive: true });
    writeFileSync(join(lookalike, "photos", "holiday.jpg"), "x");
    expect(prepare(lookalike).code).toBe(2);
    expect(existsSync(join(lookalike, "photos", "holiday.jpg"))).toBe(true);
  });

  it("does not follow a link inside the folder out of it", () => {
    const out = join(base, "linked-out");
    expect(prepare(out).code).toBe(0);
    const elsewhere = join(base, "elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, "keep.txt"), "x");
    rmSync(join(out, "shots"), { recursive: true });
    symlinkSync(elsewhere, join(out, "shots"));
    expect(prepare(out).code).toBe(0);
    expect(existsSync(join(elsewhere, "keep.txt"))).toBe(true);
  });
});
