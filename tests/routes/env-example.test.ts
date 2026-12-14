/**
 * D-7: .env.example is the list a person deploying the app works from, so it must name every setting the code reads
 * and nothing the code ignores. This reads the source itself, so a new setting (or a dropped one) fails here until
 * .env.example is brought into line.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..", "..");
const SRC = join(ROOT, "src");

/** Set by Next.js itself, never by whoever deploys the app. */
const SET_BY_NEXT = new Set(["NODE_ENV"]);
/** Read by the Anthropic SDK when the reader makes `new Anthropic()` without a key: required, and optional. */
const READ_BY_SDK_REQUIRED = ["ANTHROPIC_API_KEY"];
const READ_BY_SDK_OPTIONAL = ["ANTHROPIC_BASE_URL"];
/** Old names still read when the new ones are not set (D-2). .env.example mentions them in words, not as settings. */
const OLD_NAMES = ["NEXT_PUBLIC_SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY"];
/** Files that read settings by a name held in a variable; every setting-shaped string in them counts as read. */
const READS_BY_VARIABLE_NAME = ["src/lib/reckon/config.ts"];

const SETTING = String.raw`[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*`;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx|mts|js|mjs)$/.test(name) ? [path] : [];
  });
}

function withoutComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

function settingsReadBySource(): { names: Set<string>; byVariable: string[]; destructured: string[] } {
  const names = new Set<string>();
  const byVariable: string[] = [];
  const destructured: string[] = [];
  for (const file of sourceFiles(SRC)) {
    const rel = relative(ROOT, file).split("\\").join("/");
    const code = withoutComments(readFileSync(file, "utf8"));
    for (const m of code.matchAll(new RegExp(String.raw`\benv\s*\.\s*(${SETTING})\b`, "g"))) names.add(m[1]);
    for (const m of code.matchAll(new RegExp(String.raw`\benv\s*\[\s*["'\x60](${SETTING})["'\x60]\s*\]`, "g"))) names.add(m[1]);
    if (/\benv\s*\[\s*(?!["'`])/.test(code)) byVariable.push(rel);
    if (/\}\s*=\s*(?:process\.)?env\b/.test(code)) destructured.push(rel);
    if (READS_BY_VARIABLE_NAME.includes(rel)) {
      for (const m of code.matchAll(new RegExp(String.raw`["'\x60](${SETTING}_${SETTING})["'\x60]`, "g"))) names.add(m[1]);
    }
  }
  for (const name of SET_BY_NEXT) names.delete(name);
  return { names, byVariable, destructured };
}

/** Names given a value in an example file, whether the line is live or commented out ("# NAME=..."). */
function settingsIn(file: string): string[] {
  const text = readFileSync(join(ROOT, file), "utf8");
  return [...text.matchAll(new RegExp(String.raw`^#?[ \t]*(${SETTING})=`, "gm"))].map((m) => m[1]);
}

describe(".env.example", () => {
  const read = settingsReadBySource();
  const documented = settingsIn(".env.example");

  it("finds every setting the code reads (no reads it cannot follow)", () => {
    expect(read.byVariable.sort()).toEqual([...READS_BY_VARIABLE_NAME].sort());
    expect(read.destructured).toEqual([]);
    // The reader leans on the SDK to pick up the key, so it must keep making the client without one.
    expect(readFileSync(join(SRC, "lib/extract/reader.ts"), "utf8")).toMatch(/new Anthropic\(\)/);
    // A sanity floor: these are read in different ways (process.env, ctx.env, and by a name in a variable).
    for (const name of ["CRON_SECRET", "SECRETS_KEY", "BUSINESS_NAME", "RECKON_CLIENT_ID", "RECKON_SCOPE", "CLAUDE_FALLBACKS"]) {
      expect(read.names, name).toContain(name);
    }
  });

  it("names every setting the code reads", () => {
    const missing = [...read.names, ...READ_BY_SDK_REQUIRED].filter((name) => !OLD_NAMES.includes(name) && !documented.includes(name));
    expect(missing).toEqual([]);
  });

  it("names nothing the code does not read", () => {
    const allowed = new Set([...read.names, ...READ_BY_SDK_REQUIRED, ...READ_BY_SDK_OPTIONAL]);
    expect(documented.filter((name) => !allowed.has(name))).toEqual([]);
    expect(documented).not.toContain("NEXT_PUBLIC_SITE_URL");
  });

  it("says how many NEXT_PUBLIC_ values are built into the app, and that is how many it lists", () => {
    const text = readFileSync(join(ROOT, ".env.example"), "utf8");
    const said = /The (\w+) NEXT_PUBLIC_ values are built into the app/.exec(text)?.[1];
    const words = ["zero", "one", "two", "three", "four", "five", "six"];
    const listed = documented.filter((name) => name.startsWith("NEXT_PUBLIC_"));
    expect(said).toBeDefined();
    expect(listed).toEqual(["NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"]);
    expect(said).toBe(words[listed.length]);
  });

  it("lists each setting once", () => {
    expect(documented.filter((name, i) => documented.indexOf(name) !== i)).toEqual([]);
  });

  it("mentions the old Supabase setting names the code still falls back to", () => {
    const text = readFileSync(join(ROOT, ".env.example"), "utf8");
    for (const name of OLD_NAMES) {
      expect(read.names, `${name} is no longer read: take it out of OLD_NAMES and .env.example`).toContain(name);
      expect(text).toContain(name);
    }
  });
});

describe(".env.local.example", () => {
  it("sets nothing the code does not read", () => {
    const read = settingsReadBySource();
    const allowed = new Set([...read.names, ...READ_BY_SDK_REQUIRED, ...READ_BY_SDK_OPTIONAL]);
    expect(settingsIn(".env.local.example").filter((name) => !allowed.has(name))).toEqual([]);
  });
});
