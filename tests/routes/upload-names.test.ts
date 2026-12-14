/**
 * Awkward file names, from the browser to the register route. The path is made by the browser's own helper
 * (lib/upload makeStoragePath, on a real File), the bytes are put in the bucket under it, and POST /api/documents is
 * sent what the uploader sends: that path, the name the person gave the file, the type and the size.
 *
 * The browser and the server share one rule for stored names (lib/storage storedFileName). These tests hold them to
 * it: whatever the person called the file, the path the browser makes is one the route accepts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  who: { staff: null, email: null } as { staff: unknown; email: string | null },
  world: null as unknown as import("../service/helpers").TestWorld,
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
vi.mock("@/lib/app/ctx", () => ({ serverCtx: () => h.world.ctx }));
vi.mock("@/lib/intake", async (original) => ({ ...(await original<typeof import("@/lib/intake")>()), supabaseDocStore: () => h.world.store }));

import { POST as registerRoute } from "@/app/api/documents/route";
import type { RegisterDocumentResponse } from "@/lib/api/types";
import { isUploadPath } from "@/lib/intake";
import { storagePathFor } from "@/lib/storage";
import { contentTypeFor, describeRejection, makeStoragePath, safeFileName } from "@/lib/upload";
import { bytes, world } from "../service/helpers";
import { read, request, signedInAs } from "./helpers";

const NOW = new Date("2026-12-14T02:00:00Z");
const PDF = "application/pdf";
let made = 0;

/** [what the person called the file, the type the browser reports, the name it is stored under] */
const AWKWARD: Array<[string, string, string]> = [
  ["Tax Invoice 1001.pdf", PDF, "Tax_Invoice_1001.pdf"],
  ["Invoice (copy) [2] {final}.pdf", PDF, "Invoice_copy_2_final.pdf"],
  ["Invoice #44 & #45.pdf", PDF, "Invoice_44_45.pdf"],
  ["50% deposit + freight @ $12.pdf", PDF, "50_deposit_freight_12.pdf"],
  ["%20%2F..%2F.pdf", PDF, "20_2F._2F.pdf"],
  ["Café Crème — facture nº 7.pdf", PDF, "Cafe_Creme_facture_no_7.pdf"],
  ["Café (already split accents).pdf", PDF, "Cafe_already_split_accents.pdf"],
  ["🐔 chicken invoice 🐔.pdf", PDF, "chicken_invoice.pdf"],
  ["🐔🐔.pdf", PDF, "document.pdf"],
  ["发票.pdf", PDF, "document.pdf"],
  ["ｆｕｌｌｗｉｄｔｈ.ｐｄｆ", PDF, "fullwidth.pdf"],
  [`${"a very long file name ".repeat(9)}x.pdf`, PDF, `${"a_very_long_file_name_".repeat(4).slice(0, 76)}.pdf`],
  [`${"x".repeat(200)}.pdf`, PDF, `${"x".repeat(76)}.pdf`],
  ["invoice", PDF, "invoice.pdf"],
  ["scan from the office printer", "image/jpeg", "scan_from_the_office_printer.jpg"],
  ["Scan 2026.12.03", PDF, "Scan_2026.12.03"],
  ["SCAN0001.PDF", PDF, "SCAN0001.pdf"],
  ["x.PdF", PDF, "x.pdf"],
  ["IMG_0001.JPG", "", "IMG_0001.jpg"],
  ["FW: Invoice.MSG", "", "FW_Invoice.msg"],
  ["RE: statement.eml", "", "RE_statement.eml"],
  ["a..b...pdf", PDF, "a.b.pdf"],
  [".pdf", PDF, "document.pdf"],
  ["-.pdf", PDF, "document.pdf"],
  ["  spaced out  .pdf ", PDF, "spaced_out.pdf"],
  ["name.with.many.dots.pdf", PDF, "name.with.many.dots.pdf"],
  ["tab\tand\nnewline.pdf", PDF, "tab_and_newline.pdf"],
  ["quote's \"name\".pdf", PDF, "quote_s_name.pdf"],
  ["<invoice> | copy * ? : ~ ` ^ = ; , ! .pdf", PDF, "invoice_copy.pdf"],
  ["null\u0000byte and ‮ override.pdf", PDF, "null_byte_and_override.pdf"],
  ["half a pair \ud83d.pdf", PDF, "half_a_pair.pdf"],
  ["photo.JPEG", "image/jpeg", "photo.jpeg"],
  ["picture.jpeg", "image/pjpeg", "picture.jpeg"],
];

beforeEach(async () => {
  h.world = await world();
  h.who = signedInAs(h.world.staff);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

/** What the uploader does with one file: check it, work out where it goes, store it, register it. */
async function add(name: string, type: string) {
  const content = bytes(`%PDF-1.4 awkward name ${++made}`);
  const file = new File([content], name, { type });
  expect(describeRejection(file)).toBeNull();
  const path = makeStoragePath(file, NOW);
  h.world.store.files.set(path, content);
  const body = { storage_path: path, file_name: file.name, content_type: contentTypeFor(file), size_bytes: file.size };
  return { file, path, body, content, response: await registerRoute(request("POST", "/api/documents", { body })) };
}

describe("the browser's own path for an awkward file name", () => {
  for (const [name, type, stored] of AWKWARD) {
    it(`is accepted by the register route: ${JSON.stringify(name.length > 50 ? `${name.slice(0, 47)}...` : name)}`, async () => {
      const { file, path, content, response } = await add(name, type);

      // where the browser put it
      expect(path).toMatch(new RegExp(`^2026/12/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-${stored.replace(/\./g, "\\.")}$`));
      expect(isUploadPath(path)).toBe(true);

      // and the route takes it, keeping what the person called the file for the screen
      expect(response.status).toBe(201);
      const { document } = await read<RegisterDocumentResponse>(response);
      expect(document.storage_path).toBe(path);
      expect(document.size_bytes).toBe(content.length);
      expect(document.status).toBe("uploaded");
      expect(document.content_type).toBe(contentTypeFor(file));
      expect(document.file_name.length).toBeGreaterThan(0);
      expect(document.file_name).not.toMatch(/[\u0000-\u001f\u007f]/);
      // the name on screen is the person's own, less what no database can hold (a NUL) and with tabs and the like as spaces
      const onScreen = file.name.replace(/\u0000/g, "").replace(/[\u0001-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 255);
      expect(document.file_name).toBe(onScreen);
      expect(await h.world.repo.getDocument(document.id)).toMatchObject({ storage_path: path, file_name: document.file_name });
    });
  }

  it("is the same name the server would have given the file", () => {
    for (const [name, type, stored] of AWKWARD) {
      const file = new File([bytes("x")], name, { type });
      const path = makeStoragePath(file, NOW);
      const id = path.slice("2026/12/".length, "2026/12/".length + 36);
      expect(safeFileName(file.name, contentTypeFor(file)), name).toBe(stored);
      // the server's own maker of paths, given the same name (with the extension the browser worked out from the type)
      const hasExtension = /\.[A-Za-z0-9]{1,10}$/.test(name.normalize("NFKD").trim());
      if (hasExtension) expect(storagePathFor(name, NOW, id), name).toBe(path);
      expect(path.length).toBeLessThanOrEqual(8 + 36 + 1 + 80);
    }
  });

  it("files that share a name never share a path", async () => {
    const first = await add("Invoice.pdf", PDF);
    const second = await add("Invoice.pdf", PDF);
    expect(first.path).not.toBe(second.path);
    expect(first.response.status).toBe(201);
    expect(second.response.status).toBe(201);
  });

  it("uses Melbourne's month for the folder, as the server does", () => {
    const file = new File([bytes("x")], "a.pdf", { type: PDF });
    expect(makeStoragePath(file, new Date("2026-11-30T12:59:00Z"))).toMatch(/^2026\/11\//);
    expect(makeStoragePath(file, new Date("2026-11-30T13:00:00Z"))).toMatch(/^2026\/12\//); // midnight in Melbourne
    expect(makeStoragePath(file, new Date("2026-12-31T13:00:00Z"))).toMatch(/^2027\/01\//);
  });
});
