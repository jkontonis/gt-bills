/**
 * What the route tests share: Request objects that look like the browser's, the `params` Next hands a route, and a
 * stand-in for the service-role database client that works on the in-memory Repo. Not a test file itself.
 *
 * Each test file mocks three things with vi.mock, because the route handlers reach for them directly:
 *   @/lib/supabase/server   currentStaff() answers with whoever the test says is signed in
 *   @/lib/app/ctx           serverCtx() answers with the test's Ctx on the in-memory Repo
 *   @/lib/intake            supabaseDocStore() answers with the test's in-memory bucket
 */
import type { MemoryRepo } from "@/lib/repo/memory";
import type { Staff } from "@/lib/types";

export const SITE = "https://bills.test";

export interface Who {
  staff: Staff | null;
  email: string | null;
}

export const signedOut: Who = { staff: null, email: null };
/** Signed in with an email address that is not on the staff list. */
export const stranger: Who = { staff: null, email: "someone@elsewhere.test" };
export const signedInAs = (staff: Staff): Who => ({ staff, email: staff.email });

export interface RequestOptions {
  body?: unknown;
  /** Sent as the body exactly as given (for bodies that are not JSON). */
  raw?: string;
  /** The Origin header. The app's own address unless given; null leaves it out, as a scheduled job would. */
  origin?: string | null;
  headers?: Record<string, string>;
}

/** A request as the app's own pages make it: same origin, JSON body. */
export function request(method: string, path: string, opts: RequestOptions = {}): Request {
  const headers = new Headers({ accept: "application/json", ...opts.headers });
  const changing = method !== "GET" && method !== "HEAD";
  const origin = opts.origin === undefined ? (changing ? SITE : null) : opts.origin;
  if (origin !== null) headers.set("origin", origin);
  let payload: string | undefined;
  if (opts.raw !== undefined) payload = opts.raw;
  else if (opts.body !== undefined) payload = JSON.stringify(opts.body);
  if (payload !== undefined) headers.set("content-type", "application/json");
  return new Request(`${SITE}${path}`, { method, headers, ...(payload !== undefined ? { body: payload } : {}) });
}

/** The second argument Next gives a route with a dynamic segment. */
export const params = <P>(p: P): { params: Promise<P> } => ({ params: Promise.resolve(p) });

/** The JSON body of an answer. */
export async function read<T = Record<string, unknown>>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

/** Fails unless the answer is the planned "no" with this status; returns its body. */
export async function refused(response: Response, status: number): Promise<{ error: string; code?: string } & Record<string, unknown>> {
  const body = await read<{ error: string; code?: string } & Record<string, unknown>>(response);
  if (response.status !== status) throw new Error(`expected ${status}, got ${response.status}: ${JSON.stringify(body)}`);
  // a sentence for staff: it ends like one, and carries no status code or stack trace (it may open with a file name)
  if (typeof body.error !== "string" || !/^\S[\s\S]*[.!?]$/.test(body.error) || /\b(HTTP|status) ?\d{3}\b|\bat .+:\d+:\d+/.test(body.error)) {
    throw new Error(`expected a complete sentence for staff, got: ${JSON.stringify(body.error)}`);
  }
  return body;
}

/**
 * The few calls DELETE /api/documents/[id] makes on the service-role client, carried out on the in-memory Repo's
 * state: counting the bills made from a document, deleting its history entries and deleting its row.
 */
export function fakeAdminDb(repo: MemoryRepo, opts: { failCount?: boolean } = {}) {
  const calls: string[] = [];
  return {
    calls,
    from(table: string) {
      return {
        select(_columns: string, _how: { count: "exact"; head: true }) {
          return {
            async eq(column: string, value: string) {
              calls.push(`count ${table} where ${column}`);
              if (opts.failCount) return { count: null, error: { message: "the database is down" } };
              if (table !== "bills" || column !== "document_id") throw new Error(`unexpected count on ${table}.${column}`);
              return { count: [...repo._state.bills.values()].filter((b) => b.document_id === value).length, error: null };
            },
          };
        },
        delete() {
          return {
            eq(column: string, value: string) {
              const run = async (onlyDocumentEvents: boolean) => {
                calls.push(`delete ${table} where ${column}`);
                if (table === "bill_events" && column === "document_id") {
                  if (!onlyDocumentEvents) throw new Error("the document's history must be deleted only where bill_id is null");
                  repo._state.events = repo._state.events.filter((e) => !(e.document_id === value && e.bill_id === null));
                } else if (table === "documents" && column === "id") {
                  if (repo._state.events.some((e) => e.document_id === value)) return { error: { message: "violates foreign key constraint bill_events_document_id_fkey" } };
                  repo._state.documents.delete(value);
                } else {
                  throw new Error(`unexpected delete on ${table}.${column}`);
                }
                return { error: null };
              };
              return {
                is: (nullColumn: string, nothing: null) => run(nullColumn === "bill_id" && nothing === null),
                then: (resolve: (v: { error: { message: string } | null }) => unknown, reject: (e: unknown) => unknown) => run(false).then(resolve, reject),
              };
            },
          };
        },
      };
    },
  };
}
