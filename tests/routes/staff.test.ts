/**
 * S-2: the staff list and the sign-ins that go with it. Adding a person makes their sign-in on the server (confirmed,
 * no password, linked by id); switching them off blocks it; removing them deletes it; nobody can make one for
 * themselves. Called the way Next calls the routes, on stand-ins for the staff table and Supabase Auth's admin side
 * that behave as the real ones do (the stand-in for Supabase Auth refuses a sign-in for an address that is not active
 * on the list, and links a confirmed one, as the schema's triggers do).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Staff } from "@/lib/types";

const h = vi.hoisted(() => ({
  who: { staff: null, email: null } as { staff: unknown; email: string | null },
  deps: null as unknown as import("@/lib/staff/service").StaffDeps,
}));

vi.mock("@/lib/supabase/server", () => ({
  currentStaff: async () => h.who,
  supabaseAdmin: () => {
    throw new Error("there is no database in this test");
  },
  supabaseServer: async () => {
    throw new Error("there is no database in this test");
  },
}));
vi.mock("@/lib/staff/supabase", async (original) => ({
  ...(await original<typeof import("@/lib/staff/supabase")>()),
  supabaseStaffDeps: () => h.deps,
}));

import { POST as addRoute } from "@/app/api/staff/route";
import { DELETE as removeRoute, PATCH as saveRoute } from "@/app/api/staff/[id]/route";
import { POST as signInRoute } from "@/app/api/staff/[id]/sign-in/route";
import SettingsPage from "@/app/(app)/settings/page";
import { SignInServiceError, STAFF_SENTENCES, listStaff, type SignInAccount, type SignIns, type StaffPatch, type StaffRows } from "@/lib/staff/service";
import { BLOCK_FOR_GOOD, accountFromUser, alreadyRegistered, supabaseSignIns } from "@/lib/staff/supabase";
import { signInAction, signInLabel, type StaffChangeResult, type StaffList, type StaffMember } from "@/lib/staff/types";
import { params, read, refused, request, signedInAs, signedOut, stranger } from "./helpers";

// ---------------------------------------------------------------------------------------------------------------------
// Stand-ins
// ---------------------------------------------------------------------------------------------------------------------
let nextId = 1;
const newId = () => `00000000-0000-4000-8000-${String(nextId++).padStart(12, "0")}`;

class FakeRows implements StaffRows {
  rows = new Map<string, Staff>();
  /** Staff ids that other records point at (bills they handled). */
  inUse = new Set<string>();
  auth: FakeAuth | null = null;

  put(row: Partial<Staff> & Pick<Staff, "email" | "full_name">): Staff {
    const full: Staff = { id: newId(), role: "user", active: true, user_id: null, created_at: "2026-12-01T00:00:00Z", ...row, email: row.email.trim().toLowerCase() };
    this.rows.set(full.id, full);
    return { ...full };
  }
  activeEmail(email: string) {
    return [...this.rows.values()].some((r) => r.email === email.toLowerCase() && r.active);
  }
  async list() {
    return [...this.rows.values()].map((r) => ({ ...r }));
  }
  async get(id: string) {
    const r = this.rows.get(id);
    return r ? { ...r } : null;
  }
  async insert(row: { email: string; full_name: string; role: Staff["role"] }) {
    if ([...this.rows.values()].some((r) => r.email === row.email.toLowerCase())) return "duplicate" as const;
    // the schema's staff_link_existing_user: a confirmed sign-in under this address is linked straight away
    const existing = this.auth?.byEmail(row.email);
    return this.put({ ...row, user_id: existing?.confirmed ? existing.id : null });
  }
  async update(id: string, patch: StaffPatch) {
    const r = this.rows.get(id);
    if (!r) return null;
    if (patch.email && [...this.rows.values()].some((o) => o.id !== id && o.email === patch.email)) return "duplicate" as const;
    if (patch.user_id && [...this.rows.values()].some((o) => o.id !== id && o.user_id === patch.user_id)) return "duplicate" as const;
    Object.assign(r, patch);
    return { ...r };
  }
  async remove(id: string) {
    if (!this.rows.has(id)) return "missing" as const;
    if (this.inUse.has(id)) return "in_use" as const;
    this.rows.delete(id);
    return "removed" as const;
  }
}

interface FakeUser extends SignInAccount {
  password: string | null;
}

class FakeAuth implements SignIns {
  users = new Map<string, FakeUser>();
  calls: string[] = [];
  /** Every call fails, as when Supabase Auth cannot be reached. */
  down = false;
  /** Only these calls fail. */
  failing = new Set<string>();
  open = false;
  constructor(private readonly rows: FakeRows) {
    rows.auth = this;
  }
  private step(name: string, detail = "") {
    this.calls.push(detail ? `${name} ${detail}` : name);
    if (this.down || this.failing.has(name)) throw new SignInServiceError(`${name}: 503 the service is not answering`);
  }
  byEmail(email: string) {
    return [...this.users.values()].find((u) => u.email === email.toLowerCase()) ?? null;
  }
  /** A sign-in made some other way (the dashboard, a sign-up from outside); runs the schema's triggers. */
  make(email: string, opts: { confirmed?: boolean; lastSignInAt?: string | null; blocked?: boolean; password?: string | null } = {}): FakeUser {
    if (!this.rows.activeEmail(email)) throw new Error("This email address is not on the G&T staff list.");
    const user: FakeUser = { id: newId(), email: email.toLowerCase(), confirmed: opts.confirmed ?? true, lastSignInAt: opts.lastSignInAt ?? null, blocked: opts.blocked ?? false, password: opts.password ?? null };
    this.users.set(user.id, user);
    if (user.confirmed) {
      for (const r of this.rows.rows.values()) if (r.email === user.email && r.user_id === null) r.user_id = user.id;
    }
    return { ...user };
  }
  async list() {
    this.step("list");
    return [...this.users.values()].map(({ password: _p, ...a }) => ({ ...a }));
  }
  async create(email: string) {
    this.step("create", email);
    if (this.byEmail(email)) return null;
    try {
      const { password: _p, ...made } = this.make(email, { confirmed: true });
      return made;
    } catch (e) {
      throw new SignInServiceError("Database error creating new user", e);
    }
  }
  async setEmail(id: string, email: string) {
    this.step("setEmail", email);
    const u = this.users.get(id);
    if (!u) throw new SignInServiceError("user_not_found");
    u.email = email;
    const { password: _p, ...a } = u;
    return { ...a };
  }
  async setBlocked(id: string, blocked: boolean) {
    this.step("setBlocked", `${blocked}`);
    const u = this.users.get(id);
    if (!u) throw new SignInServiceError("user_not_found");
    u.blocked = blocked;
  }
  async remove(id: string) {
    this.step("remove");
    this.users.delete(id);
    for (const r of this.rows.rows.values()) if (r.user_id === id) r.user_id = null;
  }
  async signUpsOpen() {
    this.step("signUpsOpen");
    return this.open;
  }
}

let rows: FakeRows;
let auth: FakeAuth;
let admin: Staff;

beforeEach(() => {
  rows = new FakeRows();
  auth = new FakeAuth(rows);
  h.deps = { rows, signIns: auth };
  admin = rows.put({ email: "owner@gt.test", full_name: "Olive Owner", role: "admin" });
  auth.make("owner@gt.test", { lastSignInAt: "2026-12-01T09:00:00Z" });
  admin = rows.rows.get(admin.id)!;
  h.who = signedInAs({ ...admin });
  auth.calls = [];
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const add = (body: unknown, origin?: string | null) => addRoute(request("POST", "/api/staff", { body, origin }));
const save = (id: string, body: unknown) => saveRoute(request("PATCH", `/api/staff/${id}`, { body }), params({ id }));
const remove = (id: string) => removeRoute(request("DELETE", `/api/staff/${id}`), params({ id }));
const setUp = (id: string) => signInRoute(request("POST", `/api/staff/${id}/sign-in`), params({ id }));
const accountOf = (email: string) => auth.byEmail(email);
const rowOf = (email: string) => [...rows.rows.values()].find((r) => r.email === email) ?? null;

async function added(email: string, full_name = "Nina Newhire"): Promise<StaffChangeResult> {
  const answer = await add({ email, full_name, role: "user" });
  expect(answer.status).toBe(200);
  return read<StaffChangeResult>(answer);
}

// ---------------------------------------------------------------------------------------------------------------------
describe("who may change the staff list", () => {
  it("is admins only, and only from the app's own pages", async () => {
    const target = rows.put({ email: "pat@gt.test", full_name: "Pat Packer" });
    const calls: Array<[string, () => Promise<Response>]> = [
      ["POST /api/staff", () => add({ email: "x@gt.test", full_name: "X" })],
      ["PATCH /api/staff/[id]", () => save(target.id, { full_name: "Pat" })],
      ["DELETE /api/staff/[id]", () => remove(target.id)],
      ["POST /api/staff/[id]/sign-in", () => setUp(target.id)],
    ];
    const user = rows.put({ email: "user@gt.test", full_name: "Una User" });
    for (const [name, call] of calls) {
      h.who = signedOut;
      expect((await refused(await call(), 401)).code, name).toBe("signed_out");
      h.who = stranger;
      expect((await refused(await call(), 403)).code, name).toBe("not_staff");
      h.who = signedInAs(user);
      expect((await refused(await call(), 403)).code, name).toBe("admin_only");
      h.who = signedInAs({ ...admin, active: false });
      expect((await refused(await call(), 403)).code, name).toBe("not_staff");
    }
    h.who = signedInAs(admin);
    expect((await refused(await add({ email: "x@gt.test", full_name: "X" }, "https://evil.example"), 403)).code).toBe("bad_origin");
    expect(auth.calls).toEqual([]);
    expect(rowOf("x@gt.test")).toBeNull();
    expect(rowOf("pat@gt.test")?.full_name).toBe("Pat Packer");
  });
});

describe("adding a person", () => {
  it("puts them on the list and makes their sign-in: confirmed, no password, linked by its id", async () => {
    const { member, warning } = await added(" Nina@GT.test ");
    expect(warning).toBeNull();
    const account = accountOf("nina@gt.test");
    expect(account).toMatchObject({ confirmed: true, password: null, blocked: false, lastSignInAt: null });
    expect(member).toMatchObject({ email: "nina@gt.test", full_name: "Nina Newhire", role: "user", active: true, user_id: account!.id, signed_in: false, sign_in: "ready" });
    expect(rowOf("nina@gt.test")?.user_id).toBe(account!.id);
    expect(auth.calls).toEqual(["list", "create nina@gt.test"]);
  });

  it("refuses an address already on the list, and makes no sign-in", async () => {
    const body = await refused(await add({ email: "OWNER@gt.test", full_name: "Another Owner" }), 409);
    expect(body).toMatchObject({ error: STAFF_SENTENCES.duplicate, code: "duplicate" });
    expect(auth.calls).toEqual([]);
  });

  it("refuses what is not an email address or has no name, in a sentence", async () => {
    expect((await refused(await add({ email: "nina at gt", full_name: "Nina" }), 400)).error).toBe(STAFF_SENTENCES.badEmail);
    expect((await refused(await add({ email: "nina@gt.test", full_name: "   " }), 400)).error).toBe(STAFF_SENTENCES.noName);
    expect((await refused(await add({ email: "nina@gt.test", full_name: "Nina", role: "owner" }), 400)).code).toBe("invalid");
    expect(rows.rows.size).toBe(1);
  });

  it("links a sign-in the owner made in the Supabase dashboard rather than making a second one", async () => {
    // (the dashboard's "Create new user" with Auto Confirm, before the person was on the list, is refused by the
    // trigger; here the row went in by SQL first, then the dashboard user)
    const row = rows.put({ email: "boss@gt.test", full_name: "Boss" });
    const made = auth.make("boss@gt.test");
    expect(rowOf("boss@gt.test")?.user_id).toBe(made.id);
    rows.rows.delete(row.id);
    const { member } = await added("boss@gt.test", "Boss");
    expect(member).toMatchObject({ user_id: made.id, sign_in: "ready" });
    expect(auth.users.size).toBe(2);
  });

  it("never links an unconfirmed sign-up from outside: it is deleted and a proper sign-in made", async () => {
    const row = rows.put({ email: "newhire@gt.test", full_name: "Nina Newhire" });
    const intruder = auth.make("newhire@gt.test", { confirmed: false, password: "chosen-by-someone-else" });
    expect(rowOf("newhire@gt.test")?.user_id).toBeNull();
    rows.rows.delete(row.id);

    const { member, warning } = await added("newhire@gt.test");
    expect(warning).toBeNull();
    expect(auth.users.has(intruder.id)).toBe(false);
    const account = accountOf("newhire@gt.test")!;
    expect(account).toMatchObject({ confirmed: true, password: null });
    expect(member.user_id).toBe(account.id);
    expect(member.user_id).not.toBe(intruder.id);
  });

  it("keeps the row and says what to do when the sign-in service does not answer; Set up sign-in then finishes it", async () => {
    auth.failing.add("create");
    const { member, warning } = await added("nina@gt.test");
    expect(warning).toMatch(/Nina Newhire was added, but their sign-in could not be set up just now\. Press "Set up sign-in"/);
    expect(member).toMatchObject({ user_id: null, sign_in: "not_set_up" });
    expect(signInAction(member)).toBe("Set up sign-in");
    expect(accountOf("nina@gt.test")).toBeNull();

    auth.failing.clear();
    const fixed = await read<StaffChangeResult>(await setUp(member.id));
    expect(fixed.member).toMatchObject({ sign_in: "ready", user_id: accountOf("nina@gt.test")!.id });
  });

  it("with Supabase Auth unreachable altogether, still adds the row and says so", async () => {
    auth.down = true;
    const { member, warning } = await added("nina@gt.test");
    expect(warning).toMatch(/could not be set up just now/);
    expect(member.sign_in).toBe("unknown");
    expect(rowOf("nina@gt.test")).not.toBeNull();
  });
});

describe("switching a person off and on", () => {
  it("blocks their sign-in when they are switched off, and lifts the block when they are switched back on", async () => {
    const { member } = await added("pat@gt.test", "Pat Packer");
    const off = await read<StaffChangeResult>(await save(member.id, { active: false }));
    expect(off.warning).toBeNull();
    expect(off.member).toMatchObject({ active: false, sign_in: "ready" });
    expect(accountOf("pat@gt.test")?.blocked).toBe(true);
    expect(auth.calls).toContain("setBlocked true");

    const on = await read<StaffChangeResult>(await save(member.id, { active: true }));
    expect(on.member).toMatchObject({ active: true, sign_in: "ready" });
    expect(accountOf("pat@gt.test")?.blocked).toBe(false);
  });

  it("switches the row off even when the block cannot be made, says so, and Fix sign-in blocks it later", async () => {
    const { member } = await added("pat@gt.test", "Pat Packer");
    auth.failing.add("setBlocked");
    const off = await read<StaffChangeResult>(await save(member.id, { active: false }));
    expect(rowOf("pat@gt.test")?.active).toBe(false);
    expect(off.warning).toMatch(/The change was saved, but Pat Packer's sign-in could not be updated just now\. Press "Fix sign-in"/);
    expect(off.member.sign_in).toBe("out_of_step");
    expect(signInLabel(off.member)).toBe("Still able to sign in");
    expect(signInAction(off.member)).toBe("Fix sign-in");

    auth.failing.clear();
    const fixed = await read<StaffChangeResult>(await setUp(member.id));
    expect(fixed.member.sign_in).toBe("ready");
    expect(accountOf("pat@gt.test")?.blocked).toBe(true);
  });

  it("makes a sign-in for someone switched back on who never had one", async () => {
    const row = rows.put({ email: "lee@gt.test", full_name: "Lee Left", active: false });
    const on = await read<StaffChangeResult>(await save(row.id, { active: true }));
    expect(on.member).toMatchObject({ active: true, sign_in: "ready" });
    expect(accountOf("lee@gt.test")).toMatchObject({ confirmed: true, blocked: false });
  });

  it("will not let an admin demote or switch off themselves, or remove themselves", async () => {
    expect(await refused(await save(admin.id, { role: "user" }), 409)).toMatchObject({ error: STAFF_SENTENCES.selfRole, code: "self" });
    expect(await refused(await save(admin.id, { active: false }), 409)).toMatchObject({ error: STAFF_SENTENCES.selfOff, code: "self" });
    expect(await refused(await remove(admin.id), 409)).toMatchObject({ error: STAFF_SENTENCES.selfRemove, code: "self" });
    expect(rowOf("owner@gt.test")).toMatchObject({ role: "admin", active: true });
    expect(accountOf("owner@gt.test")?.blocked).toBe(false);
  });

  it("lets another admin change an admin", async () => {
    const { member } = await added("second@gt.test", "Second Admin");
    await save(member.id, { role: "admin" });
    h.who = signedInAs(rows.rows.get(member.id)!);
    const answer = await read<StaffChangeResult>(await save(admin.id, { role: "user", active: false }));
    expect(answer.member).toMatchObject({ role: "user", active: false });
    expect(accountOf("owner@gt.test")?.blocked).toBe(true);
  });

  it("changes a name without touching the sign-in service's answer when it cannot be asked", async () => {
    const { member } = await added("pat@gt.test", "Pat Packer");
    auth.down = true;
    const answer = await read<StaffChangeResult>(await save(member.id, { full_name: "  Patricia   Packer " }));
    expect(answer.warning).toBeNull();
    expect(answer.member).toMatchObject({ full_name: "Patricia Packer", sign_in: "unknown" });
  });
});

describe("correcting an email address", () => {
  it("changes the row and the sign-in together until the person has signed in", async () => {
    const { member } = await added("nian@gt.test");
    const answer = await read<StaffChangeResult>(await save(member.id, { email: "Nina@GT.test" }));
    expect(answer.warning).toBeNull();
    expect(answer.member).toMatchObject({ email: "nina@gt.test", sign_in: "ready" });
    expect(accountOf("nina@gt.test")?.id).toBe(member.user_id);
    expect(accountOf("nian@gt.test")).toBeNull();
  });

  it("refuses once the person has signed in, and changes nothing", async () => {
    const { member } = await added("pat@gt.test", "Pat Packer");
    auth.users.get(member.user_id!)!.lastSignInAt = "2026-12-02T08:00:00Z";
    const body = await refused(await save(member.id, { email: "patricia@gt.test", full_name: "Patricia" }), 409);
    expect(body).toMatchObject({ error: STAFF_SENTENCES.emailLocked, code: "email_locked" });
    expect(rowOf("pat@gt.test")?.full_name).toBe("Pat Packer");
    expect(accountOf("pat@gt.test")).not.toBeNull();
  });

  it("refuses when the sign-in service cannot say whether they have signed in", async () => {
    const { member } = await added("pat@gt.test", "Pat Packer");
    auth.down = true;
    expect(await refused(await save(member.id, { email: "patricia@gt.test" }), 503)).toMatchObject({ error: STAFF_SENTENCES.serviceDown });
    expect(rowOf("pat@gt.test")).not.toBeNull();
  });

  it("refuses an address someone else on the list has", async () => {
    const { member } = await added("pat@gt.test", "Pat Packer");
    expect((await refused(await save(member.id, { email: "owner@gt.test" }), 409)).error).toBe(STAFF_SENTENCES.duplicate);
  });

  it("answers 404 for someone no longer on the list, and for an id that cannot exist", async () => {
    expect((await refused(await save("7b0c5a3e-52d1-4d0e-9a36-0c7f1e2d3a4b", { full_name: "X" }), 404)).error).toBe(STAFF_SENTENCES.notFound);
    expect((await refused(await save("not-an-id", { full_name: "X" }), 404)).error).toBe(STAFF_SENTENCES.notFound);
    expect((await refused(await remove("7b0c5a3e-52d1-4d0e-9a36-0c7f1e2d3a4b"), 404)).error).toBe(STAFF_SENTENCES.notFound);
  });
});

describe("removing a person", () => {
  it("takes someone who never signed in off the list and deletes their sign-in", async () => {
    const { member } = await added("typo@gt.test", "Typo");
    const account = accountOf("typo@gt.test")!;
    const answer = await remove(member.id);
    expect(answer.status).toBe(200);
    expect(await read(answer)).toEqual({ warning: null });
    expect(rowOf("typo@gt.test")).toBeNull();
    expect(auth.users.has(account.id)).toBe(false);
  });

  it("refuses someone who has signed in, or who handled bills, and changes nothing", async () => {
    const { member } = await added("pat@gt.test", "Pat Packer");
    auth.users.get(member.user_id!)!.lastSignInAt = "2026-12-02T08:00:00Z";
    expect(await refused(await remove(member.id), 409)).toMatchObject({ error: STAFF_SENTENCES.hasSignedIn, code: "has_signed_in" });

    const other = (await added("sam@gt.test", "Sam")).member;
    rows.inUse.add(other.id);
    expect(await refused(await remove(other.id), 409)).toMatchObject({ error: STAFF_SENTENCES.inUse, code: "in_use" });
    expect(rowOf("pat@gt.test")).not.toBeNull();
    expect(accountOf("sam@gt.test")).not.toBeNull();
  });

  it("refuses when the sign-in service cannot say whether they have signed in", async () => {
    const { member } = await added("typo@gt.test", "Typo");
    auth.down = true;
    expect((await refused(await remove(member.id), 503)).error).toBe(STAFF_SENTENCES.serviceDown);
    expect(rowOf("typo@gt.test")).not.toBeNull();
  });

  it("blocks the sign-in, and says so, when it cannot be deleted", async () => {
    const { member } = await added("typo@gt.test", "Typo");
    auth.failing.add("remove");
    const body = await read<{ warning: string }>(await remove(member.id));
    expect(body.warning).toMatch(/Typo was taken off the list, but their sign-in could not be deleted just now/);
    expect(accountOf("typo@gt.test")?.blocked).toBe(true);
  });
});

describe("Set up sign-in for rows put on the list with SQL", () => {
  it("makes and links the sign-in, and refuses (changing nothing) when the service is down", async () => {
    const row = rows.put({ email: "sql@gt.test", full_name: "Put In By SQL" });
    auth.down = true;
    expect((await refused(await setUp(row.id), 503)).error).toBe(STAFF_SENTENCES.serviceDown);
    auth.down = false;
    const done = await read<StaffChangeResult>(await setUp(row.id));
    expect(done).toMatchObject({ warning: null, member: { sign_in: "ready", user_id: accountOf("sql@gt.test")!.id } });
    // pressing it again changes nothing
    auth.calls = [];
    await setUp(row.id);
    expect(auth.calls).toEqual(["list"]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("the list in Settings > Staff", () => {
  it("shows who has signed in and whose sign-in needs setting up or fixing", async () => {
    const ready = (await added("ready@gt.test", "Ready")).member;
    rows.put({ email: "none@gt.test", full_name: "No Sign-in" });
    const off = (await added("off@gt.test", "Switched Off")).member;
    rows.rows.get(off.id)!.active = false; // switched off behind the app's back: the sign-in still works
    auth.users.get(ready.user_id!)!.lastSignInAt = "2026-12-03T08:00:00Z";
    auth.open = true;

    const list = await listStaff(h.deps);
    const by = (email: string) => list.members.find((m) => m.email === email)!;
    expect(list).toMatchObject({ sign_ins_checked: true, sign_ups_open: true });
    expect(by("ready@gt.test")).toMatchObject({ signed_in: true, sign_in: "ready" });
    expect(by("none@gt.test")).toMatchObject({ signed_in: false, sign_in: "not_set_up" });
    expect(by("off@gt.test")).toMatchObject({ sign_in: "out_of_step" });
    expect(list.members.at(-1)?.email).toBe("off@gt.test");
    expect(signInLabel(by("ready@gt.test"))).toBe("Yes");
    expect(signInLabel(by("none@gt.test"))).toBe("No sign-in yet");
  });

  it("still shows the list when Supabase Auth cannot be asked", async () => {
    auth.down = true;
    const list = await listStaff(h.deps);
    expect(list).toMatchObject({ sign_ins_checked: false, sign_ups_open: null });
    expect(list.members.map((m) => [m.email, m.signed_in, m.sign_in])).toEqual([["owner@gt.test", null, "unknown"]]);
    expect(signInLabel(list.members[0])).toBe("Could not check");
  });

  it("is what the Settings page hands the Staff tab", async () => {
    auth.open = true;
    const page = await SettingsPage({ searchParams: Promise.resolve({ tab: "staff" }) });
    const staff = (page as { props: { staff: StaffList } }).props.staff;
    expect(staff.sign_ups_open).toBe(true);
    expect(staff.members.map((m: StaffMember) => [m.email, m.signed_in])).toEqual([["owner@gt.test", true]]);
  });
});

describe("the Staff tab", () => {
  it("changes the list only through /api/staff, never straight from the browser", () => {
    const source = readFileSync(join(__dirname, "..", "..", "src", "components", "settings", "StaffTab.tsx"), "utf8");
    expect(source).not.toMatch(/supabaseBrowser|@\/lib\/supabase\/client|\.from\(\s*["']staff["']\s*\)/);
    for (const call of ['"/api/staff"', "`/api/staff/${s0.id}`", "`/api/staff/${s0.id}/sign-in`"]) expect(source).toContain(call);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("the calls made to Supabase Auth", () => {
  function fakeClient() {
    const calls: Array<[string, ...unknown[]]> = [];
    const answers: Record<string, unknown> = {};
    const user = (over: Record<string, unknown> = {}) => ({ id: "11111111-1111-4111-8111-111111111111", email: "Nina@GT.test", email_confirmed_at: "2026-12-01T00:00:00Z", ...over });
    const client = {
      auth: {
        admin: {
          createUser: async (attrs: unknown) => (calls.push(["createUser", attrs]), answers.createUser ?? { data: { user: user() }, error: null }),
          updateUserById: async (id: string, attrs: unknown) => (calls.push(["updateUserById", id, attrs]), { data: { user: user() }, error: null }),
          deleteUser: async (id: string) => (calls.push(["deleteUser", id]), answers.deleteUser ?? { data: { user: null }, error: null }),
          listUsers: async (p: { page: number; perPage: number }) => {
            calls.push(["listUsers", p]);
            const users = p.page === 1 ? Array.from({ length: 1000 }, (_, i) => user({ id: `id-${i}` })) : [user({ id: "last" })];
            return { data: { users }, error: null };
          },
        },
      },
    };
    return { client: client as never, calls, answers };
  }

  it("makes a sign-in already confirmed and with no password", async () => {
    const { client, calls } = fakeClient();
    const made = await supabaseSignIns(client).create("nina@gt.test");
    expect(calls).toEqual([["createUser", { email: "nina@gt.test", email_confirm: true }]]);
    expect(made).toMatchObject({ email: "nina@gt.test", confirmed: true, blocked: false, lastSignInAt: null });
  });

  it("reads 'already registered' as 'there is one', and anything else as the service failing", async () => {
    const { client, answers } = fakeClient();
    answers.createUser = { data: { user: null }, error: { code: "email_exists", status: 422, message: "A user with this email address has already been registered" } };
    expect(await supabaseSignIns(client).create("nina@gt.test")).toBeNull();
    answers.createUser = { data: { user: null }, error: { code: "unexpected_failure", status: 500, message: "Database error creating new user" } };
    await expect(supabaseSignIns(client).create("nina@gt.test")).rejects.toBeInstanceOf(SignInServiceError);
    expect(alreadyRegistered({ status: 422, message: "User already registered" })).toBe(true);
    expect(alreadyRegistered({ status: 500, message: "already registered" })).toBe(false);
  });

  it("blocks for good with a ban, lifts it with 'none', and follows the pages of the user list", async () => {
    const { client, calls } = fakeClient();
    const signIns = supabaseSignIns(client);
    await signIns.setBlocked("11111111-1111-4111-8111-111111111111", true);
    await signIns.setBlocked("11111111-1111-4111-8111-111111111111", false);
    expect(calls).toEqual([
      ["updateUserById", "11111111-1111-4111-8111-111111111111", { ban_duration: BLOCK_FOR_GOOD }],
      ["updateUserById", "11111111-1111-4111-8111-111111111111", { ban_duration: "none" }],
    ]);
    expect(BLOCK_FOR_GOOD).toBe("876000h");
    expect((await signIns.list()).length).toBe(1001);
  });

  it("treats a ban as a block only while it lasts", () => {
    const now = Date.parse("2026-12-14T00:00:00Z");
    const base = { id: "u", email: "A@B.test", app_metadata: {}, user_metadata: {}, aud: "authenticated", created_at: "" };
    expect(accountFromUser({ ...base, banned_until: "2126-12-14T00:00:00Z" }, now).blocked).toBe(true);
    expect(accountFromUser({ ...base, banned_until: "2026-12-13T00:00:00Z" }, now).blocked).toBe(false);
    expect(accountFromUser({ ...base, banned_until: "none" } as never, now).blocked).toBe(false);
    expect(accountFromUser(base, now)).toMatchObject({ email: "a@b.test", confirmed: false, lastSignInAt: null });
  });

  it("asks Supabase Auth's public settings whether sign-ups are open", async () => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://project.supabase.test/");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "sb_publishable_staff-test");
    const seen: Array<[string, Record<string, string>]> = [];
    const answer = (body: unknown) => (async (url: string, init: { headers: Record<string, string> }) => {
      seen.push([url, init.headers]);
      return new Response(JSON.stringify(body), { status: 200 });
    }) as unknown as typeof fetch;
    const { client } = fakeClient();
    expect(await supabaseSignIns(client, answer({ disable_signup: false })).signUpsOpen()).toBe(true);
    expect(await supabaseSignIns(client, answer({ disable_signup: true })).signUpsOpen()).toBe(false);
    await expect(supabaseSignIns(client, answer({})).signUpsOpen()).rejects.toBeInstanceOf(SignInServiceError);
    expect(seen[0]).toEqual(["https://project.supabase.test/auth/v1/settings", { apikey: "sb_publishable_staff-test" }]);
  });
});
