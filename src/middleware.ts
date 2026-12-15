import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { isPublicPath } from "@/lib/publicPaths";
import { isPageVisit, SIGNED_OUT_MESSAGE } from "@/lib/signedOut";
import { publishableKey, supabaseUrl } from "@/lib/supabase/keys";

export async function middleware(request: NextRequest) {
  let response = NextResponse.next({ request });

  const supabase = createServerClient(
    supabaseUrl(),
    publishableKey(),
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
          response = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
        },
      },
    },
  );

  // Refreshes the session cookie when needed. Do not put logic between client creation and getUser().
  const { data: { user } } = await supabase.auth.getUser();

  const { pathname } = request.nextUrl;
  const isPublic = isPublicPath(pathname);

  if (!user && !isPublic) {
    // A screen's call to the API is told it is signed out (the same answer the route itself gives), not handed the
    // sign-in page's HTML; a visit to any address, an API one included, goes to the sign-in page.
    if (pathname.startsWith("/api/") && !isPageVisit(request.headers)) {
      return NextResponse.json({ error: SIGNED_OUT_MESSAGE, code: "signed_out" }, { status: 401, headers: { "Cache-Control": "no-store" } });
    }
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    url.searchParams.set("next", pathname);
    return NextResponse.redirect(url);
  }
  if (user && pathname === "/login") {
    const url = request.nextUrl.clone();
    url.pathname = "/";
    url.search = "";
    return NextResponse.redirect(url);
  }
  return response;
}

export const config = {
  // Runs for everything except Next's own assets and the files in /public, which all sit at the top level
  // ("/logo.png", "/manifest.webmanifest"). The picture rule is for a single top-level name only: an address with a
  // folder in it ("/api/bills/x.png", "/bills/x.png") is a page or a route however it ends, and is checked.
  matcher: ["/((?!_next/static|_next/image|[^/]+\\.(?:svg|png|jpg|jpeg|gif|webp|ico|webmanifest)$).*)"],
};
