import { BILL_PANE, DOCUMENT_PANE, HEADER_STRIP, PANES } from "./layout";

/**
 * The outline of the review screen, shown while the bill is being fetched: the same strip, the same two panes, the
 * same cards, so nothing jumps when the real screen takes its place. Used by the route's loading.tsx and by
 * BillReview itself. Works in server and client components.
 */
export default function ReviewSkeleton() {
  return (
    <div role="status" aria-live="polite" aria-busy="true">
      <span className="sr-only">Loading the bill…</span>
      <div className={HEADER_STRIP} aria-hidden="true">
        <div className="skeleton h-8 w-20" />
        <div className="skeleton h-6 w-72 max-w-[55%]" />
        <div className="skeleton h-5 w-24" />
      </div>
      <div className={PANES} aria-hidden="true">
        <div className={`${DOCUMENT_PANE} hidden xl:flex card flex-col overflow-hidden`}>
          <div className="h-11 shrink-0 border-b border-line flex items-center gap-2 px-3">
            <div className="skeleton h-4 w-48" />
            <div className="skeleton h-6 w-28 ml-auto" />
          </div>
          <div className="flex-1 bg-bg-2 p-3">
            <div className="skeleton h-full w-full" />
          </div>
        </div>
        <div className={BILL_PANE}>
          <div className="skeleton h-9 w-44 xl:hidden" />
          <div className="card p-4 space-y-4">
            <div className="skeleton h-10 w-64 max-w-full" />
            <div className="space-y-1.5">
              <div className="skeleton h-3.5 w-20" />
              <div className="skeleton h-10 w-full" />
              <div className="skeleton h-3.5 w-2/3" />
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              {[0, 1, 2, 3, 4, 5].map((i) => (
                <div key={i} className="space-y-1.5">
                  <div className="skeleton h-3.5 w-24" />
                  <div className="skeleton h-10 w-full" />
                </div>
              ))}
            </div>
          </div>
          <div className="card p-4 space-y-3">
            <div className="skeleton h-10 w-56 max-w-full" />
            {[0, 1].map((i) => (
              <div key={i} className="space-y-2">
                <div className="skeleton h-9 w-full" />
                <div className="skeleton h-9 w-4/5" />
              </div>
            ))}
            <div className="skeleton h-8 w-72 max-w-full ml-auto" />
          </div>
          <div className="card p-4 space-y-2.5">
            <div className="skeleton h-5 w-28" />
            <div className="skeleton h-4 w-11/12" />
            <div className="skeleton h-4 w-3/4" />
          </div>
          <div className="skeleton h-14 w-full" />
        </div>
      </div>
    </div>
  );
}
