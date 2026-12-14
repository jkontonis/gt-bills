/**
 * The headers next.config.ts sends with every page and answer: no other site may frame the app, the browser may not
 * guess file types, and addresses are not handed to other sites in full. The policy must stay clear of what would break
 * the app (Next's inline scripts, the theme script, pdf.js and its worker, the calls to Supabase), so it names no
 * script, style, connect, worker or default source.
 */
import { describe, expect, it } from "vitest";

async function headersFor(): Promise<Array<{ source: string; headers: Array<{ key: string; value: string }> }>> {
  const config = (await import("../../next.config")).default;
  expect(typeof config.headers).toBe("function");
  return config.headers!();
}

describe("the security headers", () => {
  it("go on every address", async () => {
    const rules = await headersFor();
    expect(rules).toHaveLength(1);
    expect(rules[0].source).toBe("/:path*");
  });

  it("stop framing, type guessing and full addresses going to other sites", async () => {
    const [{ headers }] = await headersFor();
    const value = (key: string) => headers.find((h) => h.key.toLowerCase() === key.toLowerCase())?.value;
    expect(value("X-Frame-Options")).toBe("DENY");
    expect(value("X-Content-Type-Options")).toBe("nosniff");
    expect(value("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
    const csp = (value("Content-Security-Policy") ?? "").split(";").map((d) => d.trim()).filter(Boolean);
    expect(csp).toEqual(expect.arrayContaining(["frame-ancestors 'none'", "base-uri 'self'", "object-src 'none'", "form-action 'self'"]));
  });

  it("leave scripts, styles, the PDF worker and the calls to Supabase alone", async () => {
    const [{ headers }] = await headersFor();
    const csp = headers.find((h) => h.key === "Content-Security-Policy")?.value ?? "";
    for (const directive of ["default-src", "script-src", "style-src", "connect-src", "worker-src", "img-src", "frame-src"]) {
      expect(csp, directive).not.toContain(directive);
    }
  });
});
