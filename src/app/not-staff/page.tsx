import { currentStaff } from "@/lib/supabase/server";

export const metadata = { title: "Not on the staff list" };

export default async function NotStaffPage() {
  const { email } = await currentStaff();
  return (
    <main className="min-h-dvh flex items-center justify-center p-6">
      <div className="card p-6 max-w-md w-full text-center">
        <h1 className="text-xl font-bold mb-2">Not on the staff list</h1>
        <p className="text-sm text-ink-2 mb-4">
          {email ? <>You are signed in as <span className="text-ink">{email}</span>, but that address is not active on the G&amp;T staff list.</> : "You are not signed in."}
          {" "}Ask John to add you, then sign in again.
        </p>
        <form action="/auth/signout" method="post">
          <button className="btn w-full">Sign out</button>
        </form>
      </div>
    </main>
  );
}
