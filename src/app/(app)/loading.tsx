/**
 * What shows inside the page frame while a screen's data is being fetched: a quiet outline of a title, a strip and a
 * list (components/shell/ScreenOutline), so the header stays put and nothing jumps when the real screen arrives. A
 * screen that knows its own shape can add its own loading.tsx beside its page.tsx; this one covers every screen that
 * does not.
 */
export { default } from "@/components/shell/ScreenOutline";
