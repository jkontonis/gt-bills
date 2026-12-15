/**
 * A quiet outline of a screen (a title, a strip and a list) shown inside the page frame while a screen's data is being
 * fetched, so the header stays put and nothing jumps when the real screen arrives. It is what src/app/(app)/loading.tsx
 * shows, and what ScreenBoundary shows when a screen is changed for another.
 */
export default function ScreenOutline() {
  return (
    <div className="space-y-4" role="status" aria-live="polite" aria-busy="true">
      <span className="sr-only">Loading…</span>
      <div className="flex items-center gap-3">
        <div className="skeleton h-6 w-40" />
        <div className="skeleton h-6 w-24 ml-auto" />
      </div>
      <div className="skeleton h-10 w-full max-w-xl" />
      <div className="card p-4 space-y-3" aria-hidden="true">
        {["w-11/12", "w-10/12", "w-full", "w-9/12", "w-11/12", "w-8/12"].map((w, i) => (
          <div key={i} className="flex items-center gap-4">
            <div className="skeleton h-4 w-20 shrink-0" />
            <div className={`skeleton h-4 ${w}`} />
            <div className="skeleton h-4 w-16 shrink-0 hidden sm:block" />
          </div>
        ))}
      </div>
    </div>
  );
}
