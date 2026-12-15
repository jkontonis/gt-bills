import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyNoticeWords, refDataIsEmpty } from "@/components/shell/emptyNotice";
import DateField, { dateInWords } from "@/components/ui/DateField";
import Dialog from "@/components/ui/Dialog";
import { noneTickedWords } from "@/components/inbox/format";
import { postedFacts } from "@/components/review/format";

// Dialog draws itself into <body> through a portal; here it is drawn in place, so the markup can be read
vi.mock("react-dom", async (original) => ({ ...(await original<typeof import("react-dom")>()), createPortal: (node: unknown) => node }));

/**
 * Words found wanting when the app was first worked through in a browser as office staff would (tools/e2e).
 */

describe("the strip shown while nothing has been copied from Reckon", () => {
  it("says Reckon is not connected when it is not, and sends an admin to Settings to connect it", () => {
    const admin = emptyNoticeWords({ admin: true, reckonConnected: false });
    expect(admin.title).toBe("Reckon is not connected yet");
    expect(admin.body).toMatch(/Open Settings to connect it\.$/);
    const user = emptyNoticeWords({ admin: false, reckonConnected: false });
    expect(user.title).toBe("Reckon is not connected yet");
    expect(user.body).toMatch(/Ask an admin to connect Reckon in Settings\.$/);
  });

  it("says only the lists are missing once Reckon is connected", () => {
    const admin = emptyNoticeWords({ admin: true, reckonConnected: true });
    expect(admin.title).toBe("The lists from Reckon have not been copied in yet");
    expect(admin.body).toMatch(/^Reckon is connected/);
    expect(emptyNoticeWords({ admin: false, reckonConnected: true }).body).toMatch(/Ask an admin to copy the lists from Reckon in Settings\.$/);
  });

  it("keeps the words that cover both when the connection could not be looked up", () => {
    expect(emptyNoticeWords({ admin: true, reckonConnected: null })).toEqual({
      title: "The lists from Reckon have not been copied in yet",
      body: "Invoices can be added and read, but they cannot be coded or sent until Reckon is connected and its suppliers, accounts and tax codes are copied in.",
    });
  });

  it("counts the lists as empty only when suppliers, accounts and tax codes are all empty", () => {
    expect(refDataIsEmpty({ suppliers: [], accounts: [], taxCodes: [] })).toBe(true);
    expect(refDataIsEmpty({ suppliers: [], accounts: [], taxCodes: [{} as never] })).toBe(false);
  });
});

describe("a date box writes the date out, whatever language the browser uses", () => {
  it("writes a complete date day first with the month in words", () => {
    expect(dateInWords("2026-12-06")).toBe("6 Dec 2026");
    expect(dateInWords("2027-01-05")).toBe("5 Jan 2027");
    expect(dateInWords(null)).toBe("");
    expect(dateInWords("2026-12")).toBe("");
    expect(dateInWords("2026-02-30")).toBe("");
  });

  it("shows the words under a full-size box, and not under a small one unless asked", () => {
    const noop = () => {};
    const full = renderToStaticMarkup(createElement(DateField, { id: "d", value: "2026-12-06", onChange: noop }));
    expect(full).toContain('value="2026-12-06"');
    expect(full).toContain(">6 Dec 2026</p>");
    const small = renderToStaticMarkup(createElement(DateField, { id: "d", value: "2026-12-06", onChange: noop, size: "sm" }));
    expect(small).not.toContain("6 Dec 2026");
    const asked = renderToStaticMarkup(createElement(DateField, { id: "d", value: "2026-12-06", onChange: noop, size: "sm", inWords: true }));
    expect(asked).toContain(">6 Dec 2026</p>");
    // no date: the line is still there (so nothing jumps), with nothing in it
    expect(renderToStaticMarkup(createElement(DateField, { id: "d", value: null, onChange: noop }))).toMatch(/<p class="[^"]*min-h-\[1rem\][^"]*"><\/p>/);
  });
});

describe("a dialog", () => {
  afterEach(() => { delete (globalThis as { document?: unknown }).document; });

  it("is named by its title, so a screen reader says what it is for", () => {
    // Dialog draws nothing without a document (on the server); this one is never touched
    (globalThis as { document?: unknown }).document = {};
    const html = renderToStaticMarkup(createElement(Dialog, { open: true, onClose: () => {}, title: "Add a supplier to Reckon" } as ComponentProps<typeof Dialog>, "the form"));
    const named = html.match(/role="dialog"[^>]*aria-labelledby="([^"]+)"/);
    expect(named).not.toBeNull();
    expect(html).toContain(`<h2 id="${named?.[1]}" class="font-semibold text-base flex-1 truncate">Add a supplier to Reckon</h2>`);
  });
});

describe("Ready to send with nothing ticked", () => {
  it("says so in plain words, for one bill as for several", () => {
    expect(noneTickedWords(1)).toBe("The bill is not ticked.");
    expect(noneTickedWords(3)).toBe("None of the 3 bills are ticked.");
  });
});

describe("a bill in Reckon", () => {
  it("says when it went in, the transaction ID Reckon gave it, and who approved and sent it", () => {
    const now = new Date("2026-12-15T05:00:00Z");
    expect(postedFacts({ postedAt: "2026-12-15T03:47:00Z", txnId: "1F4-1734245678", approver: "Sam Lee", sender: "Jo Park" }, now))
      .toBe("Created in Reckon on 15 Dec, 2:47 pm, as transaction 1F4-1734245678. Approved by Sam Lee. Sent by Jo Park.");
    // an older bill whose history is incomplete still reads as sentences
    expect(postedFacts({ postedAt: null, txnId: null, approver: null, sender: null }, now)).toBe("Created in Reckon.");
    expect(postedFacts({ postedAt: "2025-01-02T00:00:00Z", txnId: " ", approver: "Sam Lee", sender: null }, now)).toBe("Created in Reckon on 2 Jan 2025, 11:00 am. Approved by Sam Lee.");
  });
});
