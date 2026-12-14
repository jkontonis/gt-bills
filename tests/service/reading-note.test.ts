/**
 * "Reading in progress since <time>." is a note the app keeps in a document's `error` field while the file is being
 * read. It is never a reason to show staff. Three things keep it off the screen:
 *
 *   1. every screen that says why a file could not be read asks documentProblem() (lib/status), which never answers
 *      with the note;
 *   2. every way a read can end replaces the note in the same step that changes the document's status, so there is no
 *      moment (and no failure in between) that leaves a finished document carrying it;
 *   3. no component reads a document's `error` for itself.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReaderError } from "@/lib/extract/types";
import { readDocumentIntoBills, registerDocument } from "@/lib/intake";
import { DOCUMENT_STATUS, documentProblem, readingNote, readingSince } from "@/lib/status";
import { READING_STUCK_MS, tick } from "@/lib/tick";
import type { DocumentRow, DocumentStatus } from "@/lib/types";
import { bytes, fakeReader, hazeldene, invoice, world, type TestWorld } from "./helpers";

const NOTE = "Reading in progress since 2026-12-14T02:00:00.000Z.";

let w: TestWorld;
let fileNumber = 0;

beforeEach(async () => {
  w = await world();
  vi.stubEnv("ANTHROPIC_BASE_URL", "http://127.0.0.1:9");
  vi.stubEnv("ANTHROPIC_API_KEY", "test");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function added(): Promise<DocumentRow> {
  const content = bytes(`%PDF-1.4 reading note ${++fileNumber}`);
  const name = `note-${fileNumber}.pdf`;
  const path = w.store.put(content, name);
  const outcome = await registerDocument(w.ctx, w.store, { storage_path: path, file_name: name, content_type: "application/pdf", size_bytes: content.length }, w.staff.id);
  if (!("document" in outcome)) throw new Error("expected the file to be registered");
  return outcome.document;
}

/** The database stops taking plain updates to documents (a dropped connection, say); everything else still works. */
function updatesStopWorking(): void {
  w.repo.updateDocument = async () => {
    throw new Error("the database did not answer");
  };
}

describe("the note itself", () => {
  it("is written and read back by the same pair of functions", () => {
    const at = new Date("2026-12-14T02:00:00.000Z");
    expect(readingNote(at)).toBe(NOTE);
    expect(readingSince(NOTE)).toBe("2026-12-14T02:00:00.000Z");
    expect(readingSince(` ${NOTE}\n`)).toBe("2026-12-14T02:00:00.000Z");
    for (const other of [null, undefined, "", "The file is damaged.", "Reading in progress since yesterday.", `${NOTE} And more.`]) expect(readingSince(other)).toBeNull();
  });
});

describe("what a screen says about a file that could not be read", () => {
  it("is the reason recorded when the read failed", () => {
    expect(documentProblem({ status: "failed", error: "  The file is password protected.  " })).toBe("The file is password protected.");
  });

  it("is never the reading note, whatever status the document is in", () => {
    expect(documentProblem({ status: "failed", error: NOTE })).toBe(DOCUMENT_STATUS.failed.explanation);
    expect(documentProblem({ status: "failed", error: `${NOTE}\n` })).toBe(DOCUMENT_STATUS.failed.explanation);
    for (const status of ["uploaded", "reading", "read", "no_bill"] as DocumentStatus[]) expect(documentProblem({ status, error: NOTE })).toBeNull();
  });

  it("is the standing explanation when no reason was recorded", () => {
    for (const error of [null, undefined, "", "   "]) expect(documentProblem({ status: "failed", error })).toBe(DOCUMENT_STATUS.failed.explanation);
    expect(documentProblem(null)).toBeNull();
  });

  it("is nothing for a file that has not failed, even when an old reason is still on it", () => {
    for (const status of ["uploaded", "reading", "read", "no_bill"] as DocumentStatus[]) expect(documentProblem({ status, error: "The file is damaged." })).toBeNull();
  });
});

describe("a read that ends never leaves the note behind", () => {
  it("a read left unfinished is marked failed with its reason in one step, even when nothing more can be written", async () => {
    const doc = await added();
    await w.repo.transitionDocument(doc.id, ["uploaded"], "reading");
    await tick(w.ctx); // first sighting: the note goes on
    expect(readingSince((await w.repo.getDocument(doc.id))!.error)).not.toBeNull();

    w.tick(READING_STUCK_MS + 1000);
    updatesStopWorking();
    expect((await tick(w.ctx)).changed).toBe(1);

    const after = (await w.repo.getDocument(doc.id))!;
    expect(after.status).toBe("failed");
    expect(after.error).toBe("Reading this file was interrupted before it finished. Try reading it again; if it keeps happening, let an admin know.");
    expect(documentProblem(after)).toBe(after.error);
  });

  it("a read that fails records the reader's reason in the same step as the failure", async () => {
    const doc = await added();
    const answer = await readDocumentIntoBills(w.ctx, w.store, doc.id, w.staff.id, {
      read: async () => {
        await tick(w.ctx); // the tick sees the read while it is under way, and notes when
        expect(readingSince((await w.repo.getDocument(doc.id))!.error)).not.toBeNull();
        updatesStopWorking();
        throw new ReaderError("This file is password protected, so it could not be read. Remove the password and add it again.");
      },
    });
    expect(answer.document).toMatchObject({ status: "failed", error: "This file is password protected, so it could not be read. Remove the password and add it again." });
    expect(await w.repo.getDocument(doc.id)).toMatchObject({ status: "failed", error: answer.document.error });
  });

  it("a file with no bill in it is finished clean in one step", async () => {
    const doc = await added();
    const answer = await readDocumentIntoBills(w.ctx, w.store, doc.id, w.staff.id, {
      read: fakeReader(async () => {
        await tick(w.ctx);
        updatesStopWorking();
        return [invoice({ kind: "statement", kind_note: "Supplier statement for November", invoice_number: null })];
      }).read,
    });
    expect(answer.document).toMatchObject({ status: "no_bill", error: null, kind_note: "Supplier statement for November" });
    expect(answer.document.read_at).not.toBeNull();
  });

  it("a file that became a bill does not carry the note from the moment it counts as read", async () => {
    const doc = await added();
    const seen: Array<string | null> = [];
    const createBill = w.repo.createBill.bind(w.repo);
    w.repo.createBill = async (bill, lines) => {
      seen.push((await w.repo.getDocument(doc.id))!.error); // what any screen loading at this instant would be given
      return createBill(bill, lines);
    };
    const answer = await readDocumentIntoBills(w.ctx, w.store, doc.id, w.staff.id, {
      read: fakeReader(async () => {
        await tick(w.ctx);
        return [hazeldene()];
      }).read,
    });
    expect(answer.bill_ids).toHaveLength(1);
    expect(seen).toEqual([null]);
    expect(answer.document).toMatchObject({ status: "read", error: null });
  });
});

describe("no screen reads a document's error for itself", () => {
  const ROOT = join(__dirname, "..", "..", "src");
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return files(path);
      return /\.tsx?$/.test(name) ? [path] : [];
    });
  /** `doc.error`, `document?.error`, `answer.document.error` and the like. */
  const DIRECT = /\b(?:doc|docs|document|documents|file|d)\b(?:\[[^\]]*\])?\??\.error\b/;

  it("in src/components and the pages", () => {
    const offenders = [...files(join(ROOT, "components")), ...files(join(ROOT, "app"))]
      .filter((path) => !path.includes(`${join("app", "api")}`))
      .flatMap((path) =>
        readFileSync(path, "utf8")
          .split("\n")
          .map((text, i) => ({ where: `${path.slice(ROOT.length + 1)}:${i + 1}`, text }))
          .filter((l) => DIRECT.test(l.text)),
      );
    expect(offenders).toEqual([]);
  });

  it("and the two places that say why a file failed ask documentProblem", () => {
    for (const path of ["components/inbox/AttentionFiles.tsx", "components/inbox/uploadStore.ts"]) expect(readFileSync(join(ROOT, path), "utf8")).toMatch(/documentProblem\(/);
  });
});
