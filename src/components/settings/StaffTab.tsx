"use client";

import { useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Save, Trash2, UserPlus } from "lucide-react";
import { useStaff } from "@/components/shell/StaffProvider";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import Spinner from "@/components/ui/Spinner";
import { useToast } from "@/components/ui/Toast";
import { supabaseBrowser } from "@/lib/supabase/client";
import type { Staff } from "@/lib/types";

type Role = Staff["role"];
type Draft = Partial<Pick<Staff, "full_name" | "email" | "role" | "active">>;

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const tidyName = (s: string) => s.replace(/\s+/g, " ").trim();
const tidyEmail = (s: string) => s.trim().toLowerCase();

/** The database's own wording is for developers; these are the cases staff can do something about. */
function friendly(message: string | null | undefined, doing: "add" | "save" | "remove"): string {
  const m = message ?? "";
  if (/duplicate key|already exists|unique/i.test(m)) return "That email address is already on the list.";
  if (/foreign key|violates/i.test(m) && doing === "remove") return "This person has handled bills, so they cannot be removed. Untick Active to stop them signing in.";
  if (/row-level security|permission denied|not authori[sz]ed/i.test(m)) return "Only an admin can change the staff list.";
  if (/failed to fetch|network|load failed/i.test(m)) return "Could not reach the server. Check the internet connection and try again.";
  if (/jwt|token|session/i.test(m)) return "Your sign-in has run out. Sign in again, then try that once more.";
  return doing === "add" ? "The person was not added. Try again." : doing === "remove" ? "The person was not removed. Try again." : "The change was not saved. Try again.";
}

/**
 * Settings, "Staff": the sign-in allow-list. Only people on it can sign in; admins also see Settings.
 *
 * Unlike everything else in the app, this list is written straight to the database from the browser
 * (supabaseBrowser()): the database lets admins, and only admins, add, change and remove staff rows.
 *
 * - Add a person: name, email, role. They can sign in straight away.
 * - Each row: change the name, the role, or untick Active to stop the person signing in (their name stays on the
 *   bills they handled). The email can be corrected until the person has signed in for the first time. Press the
 *   save button on the row.
 * - An admin cannot take away their own admin role or switch themselves off, so there is always someone who can open
 *   Settings.
 * - A person who has never signed in can be removed (a mistyped address); anyone else is switched off instead.
 */
export default function StaffTab({ rows }: { rows: Staff[] }) {
  const uid = useId();
  const me = useStaff();
  const router = useRouter();
  const { toast } = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const busyRef = useRef(false);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [removing, setRemoving] = useState<Staff | null>(null);

  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("user");
  const [tried, setTried] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);

  /** Runs one write, says how it went, and refreshes the list. Only one write runs at a time. */
  async function run(key: string, doing: "add" | "save" | "remove", okText: string, write: () => PromiseLike<{ error: { message: string } | null }>): Promise<boolean> {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(key);
    try {
      const { error } = await write();
      if (error) {
        console.error("[gt-bills] staff list:", error.message);
        toast({ kind: "error", text: friendly(error.message, doing) });
        return false;
      }
      toast({ kind: "ok", text: okText });
      router.refresh();
      return true;
    } catch (e) {
      console.error("[gt-bills] staff list:", e);
      toast({ kind: "error", text: friendly(e instanceof Error ? e.message : "", doing) });
      return false;
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  }

  // --- add a person ---------------------------------------------------------------------------------------------------
  const newName = tidyName(name);
  const newEmail = tidyEmail(email);
  const nameProblem = !newName ? "Enter the person's name." : null;
  const emailProblem = !newEmail ? "Enter the person's email address."
    : !EMAIL.test(newEmail) ? "That does not look like an email address."
    : rows.some((r) => tidyEmail(r.email) === newEmail) ? "That email address is already on the list."
    : null;

  async function add(e: React.FormEvent) {
    e.preventDefault();
    setTried(true);
    if (nameProblem || emailProblem) return;
    const ok = await run("add", "add", `${newName} was added. They can sign in now.`, () =>
      supabaseBrowser().from("staff").insert({ email: newEmail, full_name: newName, role }),
    );
    if (ok) {
      setName("");
      setEmail("");
      setRole("user");
      setTried(false);
      nameRef.current?.focus();
    }
  }

  // --- change a row -----------------------------------------------------------------------------------------------------
  const shown = (s: Staff) => ({ ...s, ...(drafts[s.id] ?? {}) });
  const edit = (id: string, patch: Draft) => setDrafts((d) => ({ ...d, [id]: { ...(d[id] ?? {}), ...patch } }));
  const clear = (id: string) => setDrafts((d) => { const next = { ...d }; delete next[id]; return next; });

  /** The fields of a row that really differ from what is stored, ready to save; null when nothing does. */
  function changes(s0: Staff): Draft | null {
    const s = shown(s0);
    const out: Draft = {};
    if (tidyName(s.full_name) !== s0.full_name) out.full_name = tidyName(s.full_name);
    if (tidyEmail(s.email) !== s0.email) out.email = tidyEmail(s.email);
    if (s.role !== s0.role) out.role = s.role;
    if (s.active !== s0.active) out.active = s.active;
    return Object.keys(out).length ? out : null;
  }

  function rowProblem(s0: Staff): string | null {
    const s = shown(s0);
    if (!tidyName(s.full_name)) return "Enter a name.";
    const address = tidyEmail(s.email);
    if (!EMAIL.test(address)) return "That does not look like an email address.";
    if (rows.some((r) => r.id !== s0.id && tidyEmail(r.email) === address)) return "Someone else on the list has that email address.";
    return null;
  }

  async function saveRow(s0: Staff) {
    const patch = changes(s0);
    if (!patch || rowProblem(s0)) return;
    const s = shown(s0);
    const what = patch.active === false ? `${tidyName(s.full_name)} can no longer sign in.`
      : patch.active === true ? `${tidyName(s.full_name)} can sign in again.`
      : patch.role ? `${tidyName(s.full_name)} is now ${patch.role === "admin" ? "an admin" : "staff"}.`
      : "Saved.";
    const ok = await run(s0.id, "save", what, () => supabaseBrowser().from("staff").update(patch).eq("id", s0.id));
    if (ok) clear(s0.id);
  }

  async function remove(s0: Staff) {
    const ok = await run(`remove-${s0.id}`, "remove", `${s0.full_name} was removed from the list.`, () => supabaseBrowser().from("staff").delete().eq("id", s0.id));
    if (ok) {
      clear(s0.id);
      setRemoving(null);
    }
  }

  const sorted = [...rows].sort((a, b) => Number(b.active) - Number(a.active) || a.full_name.localeCompare(b.full_name, "en-AU", { sensitivity: "base" }));
  const working = busy !== null;

  return (
    <div className="space-y-3">
      <form className="card p-3 sm:p-4" onSubmit={(e) => void add(e)} noValidate aria-labelledby={`${uid}-add-title`}>
        <h2 id={`${uid}-add-title`} className="font-semibold text-sm mb-2.5">Add a person</h2>
        <div className="flex flex-wrap items-start gap-x-2 gap-y-3">
          <div className="flex-1 min-w-[11rem]">
            <label className="label" htmlFor={`${uid}-name`}>Name</label>
            <input ref={nameRef} id={`${uid}-name`} className={`field ${tried && nameProblem ? "field-invalid" : ""}`} value={name} onChange={(e) => setName(e.target.value)} disabled={working} placeholder="Full name" autoComplete="off" aria-invalid={(tried && !!nameProblem) || undefined} />
            {tried && nameProblem && <p className="text-xs text-danger mt-1">{nameProblem}</p>}
          </div>
          <div className="flex-1 min-w-[13rem]">
            <label className="label" htmlFor={`${uid}-email`}>Email</label>
            <input id={`${uid}-email`} type="email" inputMode="email" className={`field ${tried && emailProblem ? "field-invalid" : ""}`} value={email} onChange={(e) => setEmail(e.target.value)} disabled={working} placeholder="name@gtchickens.com" autoComplete="off" autoCapitalize="off" spellCheck={false} aria-invalid={(tried && !!emailProblem) || undefined} />
            {tried && emailProblem && <p className="text-xs text-danger mt-1">{emailProblem}</p>}
          </div>
          <div>
            <label className="label" htmlFor={`${uid}-role`}>Role</label>
            <select id={`${uid}-role`} className="field w-auto" value={role} onChange={(e) => setRole(e.target.value as Role)} disabled={working}>
              <option value="user">Staff</option>
              <option value="admin">Admin</option>
            </select>
          </div>
          <div>
            {/* keeps the button level with the boxes */}
            <span className="label invisible max-sm:hidden" aria-hidden="true">Add</span>
            <button type="submit" className="btn btn-primary" disabled={working} aria-busy={busy === "add" || undefined}>
              {busy === "add" ? <Spinner size={15} /> : <UserPlus size={15} aria-hidden="true" />} Add person
            </button>
          </div>
        </div>
      </form>

      <p className="text-xs text-muted max-w-4xl">
        Only people on this list can sign in. Admins can also open Settings: connect Reckon, change how bills are sent and manage this list.
        Change a name or role, or untick Active to stop someone signing in, then press the save button on that row. Their name stays on the bills they handled.
        An email address can be corrected until the person has signed in for the first time.
      </p>

      <div className="card overflow-auto">
        <table className="table min-w-[46rem]">
          <caption className="sr-only">People who can sign in</caption>
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Email</th>
              <th scope="col">Role</th>
              <th scope="col">Signed in</th>
              <th scope="col">Active</th>
              <th scope="col"><span className="sr-only">Save or remove</span></th>
            </tr>
          </thead>
          <tbody>
            {sorted.map((s0) => {
              const s = shown(s0);
              const mine = s0.id === me.id;
              const linked = !!s0.user_id;
              const dirty = changes(s0) !== null;
              const trouble = dirty ? rowProblem(s0) : null;
              const saving = busy === s0.id;
              return (
                <tr key={s0.id} className={s0.active ? "" : "opacity-70"}>
                  <td className="min-w-[11rem]">
                    <input className="field field-sm" value={s.full_name} onChange={(e) => edit(s0.id, { full_name: e.target.value })} disabled={working} aria-label={`Name of ${s0.full_name}`} />
                    {mine && <div className="text-xs text-muted mt-1">This is you</div>}
                  </td>
                  <td className="min-w-[14rem]">
                    {linked
                      ? <span className="text-ink-2 break-all" title="The address cannot be changed once the person has signed in. Add them again under the new address and untick Active here.">{s0.email}</span>
                      : <input className="field field-sm" type="email" inputMode="email" value={s.email} onChange={(e) => edit(s0.id, { email: e.target.value })} disabled={working} autoCapitalize="off" spellCheck={false} aria-label={`Email address of ${s0.full_name}`} />}
                    {trouble && <div className="text-xs text-danger mt-1" role="alert">{trouble}</div>}
                  </td>
                  <td>
                    <select
                      className="field field-sm w-auto"
                      value={s.role}
                      onChange={(e) => edit(s0.id, { role: e.target.value as Role })}
                      disabled={working || (mine && s0.role === "admin")}
                      title={mine && s0.role === "admin" ? "You cannot take away your own admin role. Another admin can." : undefined}
                      aria-label={`Role of ${s0.full_name}`}
                    >
                      <option value="user">Staff</option>
                      <option value="admin">Admin</option>
                    </select>
                  </td>
                  <td className="text-sm text-muted whitespace-nowrap">{linked ? "Yes" : "Not yet"}</td>
                  <td>
                    <input
                      type="checkbox"
                      checked={s.active}
                      onChange={(e) => edit(s0.id, { active: e.target.checked })}
                      disabled={working || mine}
                      title={mine ? "You cannot switch yourself off. Another admin can." : s.active ? "Untick to stop this person signing in" : "Tick to let this person sign in again"}
                      aria-label={`${s0.full_name} can sign in`}
                    />
                  </td>
                  <td className="whitespace-nowrap text-right">
                    <span className="inline-flex items-center gap-1">
                      <button type="button" className="btn btn-sm btn-primary" disabled={!dirty || !!trouble || working} onClick={() => void saveRow(s0)} title="Save the changes to this row" aria-label={`Save the changes to ${s0.full_name}`} aria-busy={saving || undefined}>
                        {saving ? <Spinner size={14} /> : <Save size={14} aria-hidden="true" />}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost text-muted hover:text-danger"
                        disabled={linked || mine || working}
                        onClick={() => setRemoving(s0)}
                        title={mine ? "You cannot remove yourself" : linked ? "Has signed in: untick Active instead" : "Remove from the list"}
                        aria-label={`Remove ${s0.full_name} from the list`}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                      </button>
                    </span>
                  </td>
                </tr>
              );
            })}
            {sorted.length === 0 && (
              <tr><td colSpan={6} className="text-center text-muted py-6">Nobody is on the list yet.</td></tr>
            )}
          </tbody>
        </table>
      </div>

      <ConfirmDialog
        open={removing !== null}
        onClose={() => setRemoving(null)}
        onConfirm={async () => { if (removing) await remove(removing); }}
        title={removing ? `Remove ${removing.full_name}?` : "Remove this person?"}
        body={removing ? `${removing.email} comes off the list and will not be able to sign in. They can be added again later.` : undefined}
        confirmLabel="Remove"
        danger
      />
    </div>
  );
}
