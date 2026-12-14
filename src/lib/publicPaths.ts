/**
 * Everything is behind the sign-in except what signing in itself needs and the one route that has its own key:
 *   /login            the sign-in screen (the sign-in service itself turns away an address that is not on the
 *                     staff list, so the app has no public "is this email on the list?" question to answer)
 *   /auth/callback    where the sign-in link lands
 *   /auth/signout     signing out must work when the session has already run out
 *   /api/cron         the scheduled job, which carries CRON_SECRET and is checked by the route
 * Every page and API route checks who is asking for itself as well (currentStaff / requireStaff); this is the first
 * of the two locks, not the only one.
 */
export const PUBLIC_PATHS: readonly string[] = ["/login", "/auth/callback", "/auth/signout", "/api/cron"];

/** True for an address that may be opened without being signed in: one of PUBLIC_PATHS, or something under it. */
export function isPublicPath(pathname: string): boolean {
  return PUBLIC_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}
