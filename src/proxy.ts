import { createServerClient, type CookieOptions } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { isPublicPath } from "@/lib/publicPaths";
import { MAX_NEXT_LENGTH } from "@/lib/safeNext";
import { isPageVisit, SIGNED_OUT_MESSAGE } from "@/lib/signedOut";
import { publishableKey, supabaseUrl } from "@/lib/supabase/keys";

export async function proxy(request: NextRequest) {
  // What @supabase/ssr writes while it checks the session: a renewed session, or a cleared one when it could not be
  // renewed, and the headers it asks for alongside them (they keep such an answer out of any shared cache).
  const cookies: Array<{ name: string; value: string; options: CookieOptions }> = [];
  const headers: Record<string, string> = {};

  // Every answer goes back with what Supabase wrote, with the options it chose, whatever the answer is. A redirect or
  // a 401 that dropped a renewed session would leave the browser holding a refresh token Supabase has already spent,
  // and one that dropped a cleared session would leave it sending the dead one again.
  const answer = (response: NextResponse) => {
    cookies.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
    Object.entries(headers).forEach(([key, value]) => response.headers.set(key, value));
    return response;
  };

  const supabase = createServerClient(
    supabaseUrl(),
    publishableKey(),
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet, headersToSet) {
          // the page behind the proxy reads the new cookies in place of the old ones (NextResponse.next below)
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
          cookies.push(...cookiesToSet);
          Object.assign(headers, headersToSet);
        },
      },
    },
  );

  // Refreshes the session cookie when needed. Do not put logic between client creation and getUser().
  const { data: { user } } = await supabase.auth.getUser();

  const { pathname, search } = request.nextUrl;
  const isPublic = isPublicPath(pathname);

  if (!user && !isPublic) {
    // A screen's call to the API is told it is signed out (the same answer the route itself gives), not handed the
    // sign-in page's HTML; a visit to any address, an API one included, goes to the sign-in page.
    if (pathname.startsWith("/api/") && !isPageVisit(request.headers)) {
      return answer(NextResponse.json({ error: SIGNED_OUT_MESSAGE, code: "signed_out" }, { status: 401, headers: { "Cache-Control": "no-store" } }));
    }
    // The sign-in address carries only where to go afterwards: the page and its query ("/?tab=check"), so the person
    // lands back on the same view. (The part after "#" never reaches the server.) The sign-in page, the form and
    // /auth/callback each check it with safeNext, which turns anything unsafe or too long into "/". One too long is
    // left off, as /login alone also ends at "/": encoded, it would be up to three times longer, enough to make a
    // sign-in address the server refuses (431) out of one it took.
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    url.search = "";
    const back = `${pathname}${search}`;
    if (back.length <= MAX_NEXT_LENGTH) url.searchParams.set("next", back);
    return answer(NextResponse.redirect(url));
  }
  if (user && pathname === "/login") {
    const url = request.nextUrl.clone();
    url.pathname = "/";
    url.search = "";
    return answer(NextResponse.redirect(url));
  }
  return answer(NextResponse.next({ request }));
}

export const config = {
  // Runs for everything except Next's own assets and the files in /public, which all sit at the top level
  // ("/logo.png", "/manifest.webmanifest"). The picture rule is for a single top-level name only: an address with a
  // folder in it ("/api/bills/x.png", "/bills/x.png") is a page or a route however it ends, and is checked.
  matcher: ["/((?!_next/static|_next/image|[^/]+\\.(?:svg|png|jpg|jpeg|gif|webp|ico|webmanifest)$).*)"],
};
