/**
 * The review screen's frame, shared by the screen itself and by the outline shown while it loads, so the two line up
 * exactly and nothing moves when the bill arrives.
 *
 * From 1280 pixels wide: two panes, the document on the left (it stays put while the bill scrolls) and the bill on the
 * right. Narrower: one column, with the document folded away behind a button above the bill.
 */
export const PANES = "grid grid-cols-1 xl:grid-cols-[minmax(0,46fr)_minmax(0,54fr)] gap-4 items-start";

/** The document pane. The page header is 3.75rem tall and sticks to the top; the pane sits just under it. */
export const DOCUMENT_PANE = "min-w-0 h-[70dvh] xl:h-[calc(100dvh-5.5rem)] xl:sticky xl:top-[4.5rem]";

export const BILL_PANE = "min-w-0 space-y-4";

/** The strip above the panes: back, title, status. A fixed height, so the panes start at the same place every time. */
export const HEADER_STRIP = "flex flex-wrap items-center gap-x-3 gap-y-1.5 min-h-9 mb-3";
