"use client";

import { useId, useRef, useState } from "react";
import { Eye, EyeOff, FolderSearch, Save } from "lucide-react";
import Spinner from "@/components/ui/Spinner";
import { useToast } from "@/components/ui/Toast";
import { api, apiErrorMessage } from "@/lib/api/client";
import type { CompanyFilesResponse, ReckonStatusResponse, SaveConnectionBody } from "@/lib/api/types";
import type { CompanyFile } from "@/lib/reckon/types";

/** Reckon's limit for a company-file user name and for its password. */
const MAX_LENGTH = 20;

/**
 * Step 3 of the Reckon set-up: which company file the bills go into, and the company-file user the app signs in as.
 *
 * - "Find my company files" asks Reckon for the files this login can see (GET /api/reckon/files) and offers them in a
 *   list; the location can also be typed by hand.
 * - The password box never shows the stored password. When one is saved the box is replaced by the word "Saved" and a
 *   Replace button; leaving it alone keeps the stored one (the body is sent without `file_password`).
 * - Save sends PUT /api/reckon/connection and then tells the tab (`onSaved`), which fetches the status again.
 *
 * What is typed stays in the boxes while the status is fetched again in the background: the boxes only take the
 * stored values when the form is first shown and after a save.
 */
export default function CompanyFileStep({ status, disabled, onSaved }: {
  status: ReckonStatusResponse;
  /** True while an earlier step is not done: the boxes are shown but switched off. */
  disabled: boolean;
  onSaved: () => void | Promise<void>;
}) {
  const uid = useId();
  const { toast } = useToast();

  /** What the server has stored, as this form last knew it. */
  const [stored, setStored] = useState({ path: status.file_path ?? "", username: status.file_username ?? "", hasPassword: status.has_file_password });
  const [path, setPath] = useState(stored.path);
  const [username, setUsername] = useState(stored.username);
  const [password, setPassword] = useState("");
  const [replacing, setReplacing] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [tried, setTried] = useState(false);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const savingRef = useRef(false);

  const [files, setFiles] = useState<CompanyFile[] | null>(null);
  const [finding, setFinding] = useState(false);
  const [findProblem, setFindProblem] = useState<string | null>(null);
  const findingRef = useRef(false);

  // The stored details changed underneath (another admin saved, or the app was disconnected, which forgets the
  // password). Follow them, but only in the boxes where nothing has been typed here. `seen` is the last status this
  // form looked at, so its own save (which moves `stored` before the status is fetched again) is not mistaken for one.
  const fromServer = { path: status.file_path ?? "", username: status.file_username ?? "", hasPassword: status.has_file_password };
  const [seen, setSeen] = useState(fromServer);
  if (fromServer.path !== seen.path || fromServer.username !== seen.username || fromServer.hasPassword !== seen.hasPassword) {
    setSeen(fromServer);
    if (path === stored.path) setPath(fromServer.path);
    if (username === stored.username) setUsername(fromServer.username);
    if (!fromServer.hasPassword) setReplacing(false);
    setStored(fromServer);
  }

  const cleanPath = path.trim();
  const cleanUser = username.trim();
  const passwordNeeded = !stored.hasPassword || replacing;
  const pathProblem = !cleanPath ? "Enter where the company file is, or press Find my company files." : null;
  const userProblem = !cleanUser ? "Enter the company-file user name." : cleanUser.length > MAX_LENGTH ? `Reckon takes ${MAX_LENGTH} characters at most. This is ${cleanUser.length}.` : null;
  const passwordProblem = !passwordNeeded ? null
    : !password ? (stored.hasPassword ? "Enter the new password, or press Keep the saved one." : "Enter the password for that user.")
    : password.length > MAX_LENGTH ? `Reckon takes ${MAX_LENGTH} characters at most. This is ${password.length}.`
    : null;
  const oddEnding = cleanPath !== "" && !/\.qbw$/i.test(cleanPath);
  const dirty = cleanPath !== stored.path.trim() || cleanUser !== stored.username.trim() || (passwordNeeded && password !== "");
  const valid = !pathProblem && !userProblem && !passwordProblem;
  const locked = disabled || saving;

  async function findFiles() {
    if (findingRef.current || locked) return;
    findingRef.current = true;
    setFinding(true);
    setFindProblem(null);
    try {
      const res = await api<CompanyFilesResponse>("/api/reckon/files");
      const found = Array.isArray(res.files) ? res.files.filter((f) => f && typeof f.path === "string" && f.path.trim()) : [];
      setFiles(found);
      // one file and nothing typed yet: that is the one
      if (found.length === 1 && !path.trim()) setPath(found[0].path);
    } catch (e) {
      setFindProblem(apiErrorMessage(e, "Reckon did not list the company files. Type the location by hand, or try again in a minute."));
    } finally {
      findingRef.current = false;
      setFinding(false);
    }
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setTried(true);
    if (savingRef.current || disabled || !valid || !dirty) return;
    savingRef.current = true;
    setSaving(true);
    setProblem(null);
    try {
      const body: SaveConnectionBody = { file_path: cleanPath, file_username: cleanUser };
      if (passwordNeeded && password) body.file_password = password;
      await api<unknown>("/api/reckon/connection", { method: "PUT", body });
      setStored({ path: cleanPath, username: cleanUser, hasPassword: true });
      setPath(cleanPath);
      setUsername(cleanUser);
      setPassword("");
      setReplacing(false);
      setShowPassword(false);
      setTried(false);
      toast({ kind: "ok", text: "Company file details saved. Test the connection next." });
      await onSaved();
    } catch (err) {
      setProblem(apiErrorMessage(err, "The details were not saved. Try again."));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  const foundValue = files?.some((f) => f.path === path) ? path : "";

  return (
    <form onSubmit={(e) => void save(e)} noValidate className="space-y-4">
      <div>
        <div className="flex flex-wrap items-end justify-between gap-x-3 gap-y-1.5 mb-1.5">
          <label className="label mb-0" htmlFor={`${uid}-path`}>Company file location</label>
          <button type="button" className="btn btn-sm" onClick={() => void findFiles()} disabled={locked || finding} aria-busy={finding || undefined}>
            {finding ? <Spinner size={14} /> : <FolderSearch size={14} aria-hidden="true" />}
            Find my company files
          </button>
        </div>
        {files !== null && files.length > 0 && (
          <div className="mb-2">
            <label className="sr-only" htmlFor={`${uid}-found`}>Company files Reckon found</label>
            <select id={`${uid}-found`} className="field" value={foundValue} disabled={locked} onChange={(e) => { if (e.target.value) setPath(e.target.value); }}>
              <option value="">{files.length === 1 ? "Reckon found 1 company file: choose it" : `Reckon found ${files.length} company files: choose one`}</option>
              {files.map((f) => (
                <option key={f.path} value={f.path}>{f.name && f.name !== f.path ? `${f.name}  (${f.path})` : f.path}</option>
              ))}
            </select>
          </div>
        )}
        <input
          id={`${uid}-path`}
          className={`field ${tried && pathProblem ? "field-invalid" : ""}`}
          value={path}
          onChange={(e) => setPath(e.target.value)}
          disabled={locked}
          placeholder="For example Q:\Company.QBW"
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          aria-invalid={(tried && !!pathProblem) || undefined}
          aria-describedby={`${uid}-path-help`}
        />
        <div id={`${uid}-path-help`} className="mt-1 space-y-0.5">
          {tried && pathProblem && <p className="text-xs text-danger">{pathProblem}</p>}
          {files !== null && files.length === 0 && !findProblem && (
            <p className="text-xs text-warn">Reckon did not list any company files for this login. Type the location by hand.</p>
          )}
          {findProblem && <p className="text-xs text-danger" role="alert">{findProblem}</p>}
          {oddEnding && <p className="text-xs text-warn">Company files normally end in .QBW. Check the location before saving.</p>}
          <p className="text-xs text-muted">
            To see it, open the company file in Reckon and press <kbd className="font-mono">Ctrl+1</kbd>. It looks like <span className="font-mono">Q:\Company.QBW</span>.
          </p>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-3 gap-y-4">
        <div>
          <div className="flex items-baseline justify-between gap-2">
            <label className="label" htmlFor={`${uid}-user`}>Company-file user name</label>
            {cleanUser.length > MAX_LENGTH - 5 && <span className={`text-xs num ${cleanUser.length > MAX_LENGTH ? "text-danger font-semibold" : "text-muted"}`}>{cleanUser.length}/{MAX_LENGTH}</span>}
          </div>
          <input
            id={`${uid}-user`}
            className={`field ${(tried && userProblem) || cleanUser.length > MAX_LENGTH ? "field-invalid" : ""}`}
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            disabled={locked}
            placeholder="For example GT Bills API"
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            aria-invalid={(tried && !!userProblem) || undefined}
          />
          {(tried || cleanUser.length > MAX_LENGTH) && userProblem && <p className="text-xs text-danger mt-1">{userProblem}</p>}
        </div>

        <div>
          <div className="flex items-baseline justify-between gap-2">
            {passwordNeeded
              ? <label className="label" htmlFor={`${uid}-password`}>Password for that user</label>
              : <span className="label" id={`${uid}-password-label`}>Password for that user</span>}
            {passwordNeeded && password.length > MAX_LENGTH - 5 && <span className={`text-xs num ${password.length > MAX_LENGTH ? "text-danger font-semibold" : "text-muted"}`}>{password.length}/{MAX_LENGTH}</span>}
          </div>
          {passwordNeeded ? (
            <>
              <div className="relative">
                <input
                  id={`${uid}-password`}
                  type={showPassword ? "text" : "password"}
                  className={`field pr-11 ${(tried && passwordProblem) || password.length > MAX_LENGTH ? "field-invalid" : ""}`}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  disabled={locked}
                  autoComplete="new-password"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  autoFocus={replacing}
                  aria-invalid={(tried && !!passwordProblem) || undefined}
                />
                <button
                  type="button"
                  className="absolute right-1 top-1/2 -translate-y-1/2 btn btn-ghost btn-sm px-2"
                  onClick={() => setShowPassword((v) => !v)}
                  disabled={locked}
                  aria-pressed={showPassword}
                  aria-label={showPassword ? "Hide the password" : "Show the password"}
                  title={showPassword ? "Hide the password" : "Show the password"}
                >
                  {showPassword ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />}
                </button>
              </div>
              {(tried || password.length > MAX_LENGTH) && passwordProblem && <p className="text-xs text-danger mt-1">{passwordProblem}</p>}
              {stored.hasPassword && (
                <button type="button" className="link mt-1" disabled={locked} onClick={() => { setReplacing(false); setPassword(""); setShowPassword(false); }}>
                  {/* the size sits on the span: a <button> takes its font from the page */}
                  <span className="text-xs">Keep the saved one</span>
                </button>
              )}
            </>
          ) : (
            <div className="flex items-center gap-2 min-h-[2.4rem]" role="group" aria-labelledby={`${uid}-password-label`}>
              <span className="pill" style={{ "--pc": "var(--ok)" } as React.CSSProperties}>Saved</span>
              <span className="text-xs text-muted flex-1">It is kept encrypted and never shown.</span>
              <button type="button" className="btn btn-sm" disabled={locked} onClick={() => setReplacing(true)}>Replace</button>
            </div>
          )}
        </div>
      </div>

      <ul className="text-xs text-muted list-disc pl-5 space-y-0.5">
        <li>This is a user inside the company file, created just for this app (in Reckon: Company, Users, Set Up Users and Roles), with the <span className="text-ink-2 font-semibold">Full Access</span> role and a password.</li>
        <li>Nobody logs in to Reckon as that user. If a person is logged in with it, Reckon turns the app away.</li>
        <li>The name and the password are case-sensitive, and each is {MAX_LENGTH} characters at most.</li>
      </ul>

      {problem && <p className="text-sm text-danger" role="alert">{problem}</p>}

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <button type="submit" className="btn btn-primary min-w-28" disabled={locked || !dirty} aria-busy={saving || undefined}>
          {saving ? <Spinner size={15} /> : <Save size={15} aria-hidden="true" />}
          Save
        </button>
        {dirty && !saving && <span className="text-xs text-muted">Not saved yet.</span>}
        {dirty && !saving && (stored.path || stored.username) && (
          <button
            type="button"
            className="link"
            onClick={() => { setPath(stored.path); setUsername(stored.username); setPassword(""); setReplacing(false); setShowPassword(false); setTried(false); setProblem(null); }}
          >
            <span className="text-xs">Undo changes</span>
          </button>
        )}
      </div>
    </form>
  );
}
