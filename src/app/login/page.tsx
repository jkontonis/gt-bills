import LoginForm from "./LoginForm";
import Logo from "@/components/shell/Logo";

export const metadata = { title: "Sign in" };

type Search = Record<string, string | string[] | undefined>;

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export default async function LoginPage({ searchParams }: { searchParams: Promise<Search> }) {
  const params = await searchParams;
  return (
    <main className="min-h-dvh flex items-center justify-center p-6">
      <div className="w-full max-w-md">
        <div className="mb-8 text-center">
          <div className="mx-auto mb-4 flex items-center justify-center"><Logo variant="full" size={190} /></div>
          <p className="text-muted mt-2 text-xs uppercase tracking-[.22em]">Bills · supplier invoices into Reckon</p>
        </div>
        <LoginForm next={first(params.next) || "/"} urlError={first(params.error) ?? null} />
      </div>
    </main>
  );
}
