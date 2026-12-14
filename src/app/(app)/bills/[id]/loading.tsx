import ReviewSkeleton from "@/components/review/ReviewSkeleton";

/** Shown inside the page frame while a bill is being fetched: the outline of the review screen, so nothing jumps. */
export default function Loading() {
  return <ReviewSkeleton />;
}
