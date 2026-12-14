import { Suspense } from "react";
import LoginForm from "./LoginForm";
import Logo from "@/components/shell/Logo";

export const metadata = { title: "Sign in" };

export default function LoginPage() {
  return (
    <main className="min-h-dvh flex items-center justify-center p-6">
      <div className="w-full max-w-md">
        <div className="mb-8 text-center">
          <div className="mx-auto mb-4 flex items-center justify-center"><Logo variant="full" size={190} /></div>
          <p className="text-muted mt-2 text-xs uppercase tracking-[.22em]">Bills · supplier invoices into Reckon</p>
        </div>
        <Suspense>
          <LoginForm />
        </Suspense>
      </div>
    </main>
  );
}
