/**
 * Temporary uBid wordmark. Set as type rather than an image so it stays crisp
 * at any size and inherits the shell colour; swap for supplied brand assets
 * when they arrive — every usage goes through this component.
 */
export const UbidLogo = ({
  className = "",
  tone = "shell",
}: {
  className?: string
  tone?: "shell" | "ink"
}) => (
  <span
    className={`inline-flex items-baseline font-bold tracking-tight leading-none select-none ${
      tone === "shell" ? "text-on-shell" : "text-primary"
    } ${className}`}
    data-testid="ubid-logo"
    aria-label="uBid"
  >
    <span className="font-normal">u</span>
    <span>BID</span>
  </span>
)
