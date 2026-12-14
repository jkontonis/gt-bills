"use client";

import { useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, KeyRound, Save, Trash2, UserPlus } from "lucide-react";
import { useStaff } from "@/components/shell/StaffProvider";
import ConfirmDialog from "@/components/ui/ConfirmDialog";
import Spinner from "@/components/ui/Spinner";
import { useToast } from "@/components/ui/Toast";
import { api, apiErrorMessage } from "@/lib/api/client";
import {
  STAFF_EMAIL,
  signInAction,
  signInLabel,
  tidyStaffEmail as tidyEmail,
  tidyStaffName as tidyName,
  type AddStaffBody,
  type SaveStaffBody,
  type StaffChangeResult,
  type StaffList,
  type StaffMember,
  type StaffRemoveResult,
  type StaffRole as Role,
} from "@/lib/staff/types";

type Draft = Partial<Pick<StaffMember, "full_name" | "email" | "role" | "active">>;

/**
 * Settings, "Staff": who can sign in. Only people on this list can sign in, with a code emailed to them (there are no
 * passwords); admins also see Settings.
 *
 * Every change goes through the server (/api/staff, lib/staff/service), which keeps each person's sign-in in step with
 * their row: adding someone makes their sign-in, unticking Active blocks it, removing someone deletes it. The rules
 * are the server's; this screen only explains them and keeps people from asking for what it would refuse.
 *
 * - Add a person: name, email, role. They can sign in straight away.
 * - Each row: change the name, the role, or untick Active to stop the person signing in (their name stays on the
 *   bills they handled). The email can be corrected until the person has signed in for the first time. Press the
 *   save button on the row.
 * - "Set up sign-in" / "Fix sign-in" shows on a row whose sign-in does not match it (a row put in with SQL, or a change
 *   whose sign-in step did not go through).
 * - An admin cannot take away their own admin role or switch themselves off, so there is always someone who can open
 *   Settings.
 * - A person who has never signed in can be removed (a mistyped address); anyone else is switched off instead.
 */
export default function StaffTab({ list }: { list: StaffList }) {
  const rows = list.members;
  const uid = useId();
  const me = useStaff();
  const router = useRouter();
  const { toast } = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const busyRef = useRef(false);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [removing, setRemoving] = useState<StaffMember | null>(null);

  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("user");
  const [tried, setTried] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);

  /** Runs one change, says how it went, and refreshes the list. Only one change runs at a time. */
  async function run(key: string, okText: string, call: () => Promise<{ warning: string | null }>): Promise<boolean> {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(key);
    try {
      const { warning } = await call();
      toast(warning ? { kind: "error", text: warning } : { kind: "ok", text: okText });
      router.refresh();
      return true;
    } catch (e) {
      toast({ kind: "error", text: apiErrorMessage(e) });
      router.refresh();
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
    : !STAFF_EMAIL.test(newEmail) ? "That does not look like an email address."
    : rows.some((r) => tidyEmail(r.email) === newEmail) ? "That email address is already on the list."
    : null;

  async function add(e: React.FormEvent) {
    e.preventDefault();
    setTried(true);
    if (nameProblem || emailProblem) return;
    const ok = await run("add", `${newName} was added. They can sign in now.`, () =>
      api<StaffChangeResult>("/api/staff", { method: "POST", body: { email: newEmail, full_name: newName, role } satisfies AddStaffBody }),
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
  const shown = (s: StaffMember) => ({ ...s, ...(drafts[s.id] ?? {}) });
  const edit = (id: string, patch: Draft) => setDrafts((d) => ({ ...d, [id]: { ...(d[id] ?? {}), ...patch } }));
  const clear = (id: string) => setDrafts((d) => { const next = { ...d }; delete next[id]; return next; });

  /** The fields of a row that really differ from what is stored, ready to save; null when nothing does. */
  function changes(s0: StaffMember): SaveStaffBody | null {
    const s = shown(s0);
    const out: SaveStaffBody = {};
    if (tidyName(s.full_name) !== s0.full_name) out.full_name = tidyName(s.full_name);
    if (tidyEmail(s.email) !== s0.email) out.email = tidyEmail(s.email);
    if (s.role !== s0.role) out.role = s.role;
    if (s.active !== s0.active) out.active = s.active;
    return Object.keys(out).length ? out : null;
  }

  function rowProblem(s0: StaffMember): string | null {
    const s = shown(s0);
    if (!tidyName(s.full_name)) return "Enter a name.";
    const address = tidyEmail(s.email);
    if (!STAFF_EMAIL.test(address)) return "That does not look like an email address.";
    if (rows.some((r) => r.id !== s0.id && tidyEmail(r.email) === address)) return "Someone else on the list has that email address.";
    return null;
  }

  async function saveRow(s0: StaffMember) {
    const patch = changes(s0);
    if (!patch || rowProblem(s0)) return;
    const s = shown(s0);
    const what = patch.active === false ? `${tidyName(s.full_name)} can no longer sign in.`
      : patch.active === true ? `${tidyName(s.full_name)} can sign in again.`
      : patch.role ? `${tidyName(s.full_name)} is now ${patch.role === "admin" ? "an admin" : "staff"}.`
      : "Saved.";
    const ok = await run(s0.id, what, () => api<StaffChangeResult>(`/api/staff/${s0.id}`, { method: "PATCH", body: patch }));
    if (ok) clear(s0.id);
  }

  async function fixSignIn(s0: StaffMember) {
    const what = s0.active ? `${s0.full_name} can sign in now.` : `${s0.full_name} can no longer sign in.`;
    await run(`sign-in-${s0.id}`, what, () => api<StaffChangeResult>(`/api/staff/${s0.id}/sign-in`, { method: "POST" }));
  }

  async function remove(s0: StaffMember) {
    const ok = await run(`remove-${s0.id}`, `${s0.full_name} was removed from the list.`, () =>
      api<StaffRemoveResult>(`/api/staff/${s0.id}`, { method: "DELETE" }),
    );
    if (ok) {
      clear(s0.id);
      setRemoving(null);
    }
  }

  const working = busy !== null;

  return (
    <div className="space-y-3">
      {list.sign_ups_open === true && (
        <div className="card p-3 sm:p-4 flex gap-2.5 items-start" role="alert">
          <AlertTriangle size={18} className="text-warn shrink-0 mt-0.5" aria-hidden="true" />
          <p className="text-sm">
            <strong>Supabase still lets anyone make a sign-in for themselves.</strong> In the Supabase dashboard, open
            Authentication, then Sign In / Providers, and switch off &ldquo;Allow new users to sign up&rdquo;. People on this list
            keep signing in as before.
          </p>
        </div>
      )}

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
        Only people on this list can sign in. They sign in with a code emailed to them: there are no passwords. Admins can also open Settings: connect Reckon, change how bills are sent and manage this list.
        Change a name or role, or untick Active to stop someone signing in, then press the save button on that row. Their name stays on the bills they handled.
        An email address can be corrected until the person has signed in for the first time.
        {!list.sign_ins_checked && " The sign-in service could not be checked just now, so who has signed in is not shown. Refresh the page in a minute."}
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
            {rows.map((s0) => {
              const s = shown(s0);
              const mine = s0.id === me.id;
              // not known (the sign-in service did not answer) counts as signed in: the server would refuse anyway
              const signedIn = s0.signed_in !== false;
              const dirty = changes(s0) !== null;
              const trouble = dirty ? rowProblem(s0) : null;
              const saving = busy === s0.id;
              const action = signInAction(s0);
              return (
                <tr key={s0.id} className={s0.active ? "" : "opacity-70"}>
                  <td className="min-w-[11rem]">
                    <input className="field field-sm" value={s.full_name} onChange={(e) => edit(s0.id, { full_name: e.target.value })} disabled={working} aria-label={`Name of ${s0.full_name}`} />
                    {mine && <div className="text-xs text-muted mt-1">This is you</div>}
                  </td>
                  <td className="min-w-[14rem]">
                    {signedIn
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
                  <td className="text-sm text-muted whitespace-nowrap">
                    <span className={s0.sign_in === "not_set_up" || s0.sign_in === "out_of_step" ? "text-warn" : undefined}>{signInLabel(s0)}</span>
                    {action && (
                      <div className="mt-1">
                        <button type="button" className="btn btn-sm" disabled={working} onClick={() => void fixSignIn(s0)} aria-busy={busy === `sign-in-${s0.id}` || undefined} aria-label={`${action} for ${s0.full_name}`}>
                          {busy === `sign-in-${s0.id}` ? <Spinner size={14} /> : <KeyRound size={14} aria-hidden="true" />} {action}
                        </button>
                      </div>
                    )}
                  </td>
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
                        disabled={signedIn || mine || working}
                        onClick={() => setRemoving(s0)}
                        title={mine ? "You cannot remove yourself" : signedIn ? "Has signed in: untick Active instead" : "Remove from the list"}
                        aria-label={`Remove ${s0.full_name} from the list`}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                      </button>
                    </span>
                  </td>
                </tr>
              );
            })}
            {rows.length === 0 && (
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
        body={removing ? `${removing.email} comes off the list and their sign-in is deleted, so they cannot sign in. They can be added again later.` : undefined}
        confirmLabel="Remove"
        danger
      />
    </div>
  );
}
