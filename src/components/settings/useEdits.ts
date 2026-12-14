"use client";

import { useCallback, useMemo, useState } from "react";

/**
 * Form values that start from what the server has and remember only what the person changed.
 *
 *   const form = useEdits(settings, tidy);
 *   <input value={form.values.notes} onChange={(e) => form.set("notes", e.target.value)} />
 *   <button disabled={!form.dirty}>Save</button>
 *   ...
 *   const saved = await api<T>(url, { method: "PUT", body: form.patch });
 *   form.accept(saved);            // the form now shows what the server saved
 *   router.refresh();
 *
 * Why not copy the server's values into state: the page can be refreshed at any moment (the watcher in the layout
 * does it whenever something changes at Reckon). Fields the person has not touched follow the fresh values; fields
 * they have touched keep what was typed. Nothing typed is ever thrown away by a refresh.
 *
 * - `values`   what the boxes show: the server's values with the person's changes on top.
 * - `patch`    only the fields that differ from the server, after `tidy` (trimming and the like). This is the body
 *              to send.
 * - `dirty`    true when `patch` is not empty.
 * - `accept`   call with what the server answered after a save. The changes are dropped and the answer is shown
 *              until the refreshed page data arrives, so the boxes never flick back to the old values.
 * - `reset`    throw the person's changes away.
 */
export function useEdits<T extends object>(server: T, tidy: (values: T) => T = same) {
  const [edits, setEdits] = useState<Partial<T>>({});
  /** What the server answered to the last save, and the page data it was laid over. */
  const [saved, setSaved] = useState<{ value: T; over: T } | null>(null);

  const current = saved && saved.over === server ? saved.value : server;
  const values = useMemo(() => ({ ...current, ...edits }), [current, edits]);

  const patch = useMemo(() => {
    const out: Partial<T> = {};
    const base = tidy(current);
    const next = tidy(values);
    for (const key of Object.keys(next) as Array<keyof T>) {
      if (!Object.is(next[key], base[key])) out[key] = next[key];
    }
    return out;
  }, [current, values, tidy]);

  const set = useCallback(<K extends keyof T>(key: K, value: T[K]) => {
    setEdits((e) => ({ ...e, [key]: value }));
  }, []);

  const accept = useCallback((value: T) => {
    setSaved({ value, over: server });
    setEdits({});
  }, [server]);

  const reset = useCallback(() => setEdits({}), []);

  return { values, patch, dirty: Object.keys(patch).length > 0, set, accept, reset };
}

function same<T>(v: T): T {
  return v;
}
