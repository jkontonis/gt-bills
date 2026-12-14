import LoginForm from "./LoginForm";
import Logo from "@/components/shell/Logo";
import { safeNext } from "@/lib/safeNext";
import { signInProblemText } from "@/lib/signInMessages";

export const metadata = { title: "Sign in" };

type Search = Record<string, string | string[] | undefined>;

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * The sign-in screen. What it takes from its own address is checked here, before the form ever sees it: `next` must
 * be a page on this site (safeNext), and `error` is only ever a code that is looked up in the screen's own sentences
 * (anything else shows a plain fallback), so a link someone sends cannot put their own words on this page.
 */
export default async function LoginPage({ searchParams }: { searchParams: Promise<Search> }) {
  const params = await searchParams;
  return (
    <main className="min-h-dvh flex items-center justify-center p-6">
      <div className="w-full max-w-md">
        <div className="mb-8 text-center">
          <div className="mx-auto mb-4 flex items-center justify-center"><Logo variant="full" size={190} /></div>
          <p className="text-muted mt-2 text-xs uppercase tracking-[.22em]">Bills · supplier invoices into Reckon</p>
        </div>
        <LoginForm next={safeNext(first(params.next))} urlError={signInProblemText(first(params.error))} />
      </div>
    </main>
  );
}
