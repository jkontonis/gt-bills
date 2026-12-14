/* eslint-disable @next/next/no-img-element */

/**
 * The G&T logo: all white on the dark surface, the red and blue original on the light one (both are drawn; the theme
 * shows one). `variant="mark"` is the rooster mark with the wordmark set in text (header); `variant="full"` is the
 * complete logo with the CHICKENS band (sign-in page). `size` is the rendered height.
 */
export default function Logo({ size = 36, variant = "mark", wordmark = true, subtitle, className = "" }: {
  size?: number; variant?: "mark" | "full"; wordmark?: boolean; subtitle?: string; className?: string;
}) {
  if (variant === "full") {
    return (
      <>
        <img src="/logo-white.png" alt="G&T Chickens" style={{ height: size, width: "auto" }} className={`only-dark ${className}`} />
        <img src="/logo.png" alt="G&T Chickens" style={{ height: size, width: "auto" }} className={`only-light ${className}`} />
      </>
    );
  }
  return (
    <span className={`inline-flex items-center gap-2.5 ${className}`}>
      <img src="/logo-mark-white.png" alt="G&T Chickens" width={size} height={size} style={{ height: size, width: size }} className="only-dark" />
      <img src="/logo-mark.png" alt="G&T Chickens" width={size} height={size} style={{ height: size, width: size }} className="only-light" />
      {wordmark && (
        <span className="leading-none">
          <span className="wordmark block text-ink" style={{ fontSize: size * 0.42 }}>G&amp;T CHICKENS</span>
          <span className="block text-muted uppercase tracking-[.18em]" style={{ fontSize: Math.max(9, size * 0.24), marginTop: size * 0.08 }}>{subtitle ?? "Bills"}</span>
        </span>
      )}
    </span>
  );
}
