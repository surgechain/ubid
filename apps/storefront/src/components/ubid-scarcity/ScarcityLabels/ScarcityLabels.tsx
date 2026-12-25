import { asCount, type ScarcityBadges } from "@/components/ubid-scarcity/api"

/**
 * The scarcity labels: "Only N left", "N sold in the last 24h", "N people have
 * this in their cart".
 *
 * Presentational and pure — it renders the server's numbers and holds no policy
 * of its own. The thresholds, the minimums and the decision about what may be
 * said all live in the API; by the time a count reaches this component it has
 * already been allowed.
 *
 * ⛔ THE RULE: `null` renders NOTHING. Not "0", not "—", not "out of stock", not
 * "almost gone". A null is the server saying it does not know how much stock
 * there is, and inventing a display for it is the exact fault this engine was
 * built to avoid. Three nulls render no element at all, not an empty row.
 *
 * There is deliberately nothing here that could be padded: no viewer count, no
 * "selling fast", no rounding up, no copy that fires when a number is absent.
 */
export interface ScarcityLabelsProps {
  badges?: ScarcityBadges | null
  /** `card` is one dense line under a product card; `detail` a stacked block. */
  variant?: "card" | "detail"
  className?: string
}

const cartCopy = (n: number) =>
  n === 1 ? "1 person has this in their cart" : `${n} people have this in their cart`

export const ScarcityLabels = ({
  badges,
  variant = "card",
  className = "",
}: ScarcityLabelsProps) => {
  // Re-gated here as well as in the reader, so a hand-assembled prop cannot
  // smuggle a 0 or a NaN onto a card.
  const lowStock = asCount(badges?.low_stock)
  const sold = asCount(badges?.sold_24h)
  const carts = asCount(badges?.carts_now)

  // 🔑 Nothing known, nothing rendered. No wrapper, no spacing, no placeholder.
  if (lowStock === null && sold === null && carts === null) return null

  if (variant === "detail") {
    return (
      <ul
        className={`flex flex-col gap-1 ${className}`}
        data-testid="ubid-scarcity-labels"
      >
        {lowStock !== null ? (
          <li className="text-sm font-semibold text-warning" data-testid="ubid-low-stock">
            Only {lowStock} left
          </li>
        ) : null}
        {sold !== null ? (
          <li className="text-sm text-secondary" data-testid="ubid-sold-24h">
            {sold} sold in the last 24h
          </li>
        ) : null}
        {carts !== null ? (
          <li className="text-sm text-secondary" data-testid="ubid-carts-now">
            {cartCopy(carts)}
          </li>
        ) : null}
      </ul>
    )
  }

  const secondary = [
    sold !== null
      ? { key: "sold", testid: "ubid-sold-24h", text: `${sold} sold in the last 24h` }
      : null,
    carts !== null
      ? { key: "carts", testid: "ubid-carts-now", text: cartCopy(carts) }
      : null,
  ].filter((s): s is NonNullable<typeof s> => s !== null)

  return (
    <p
      className={`flex flex-wrap items-baseline gap-x-1.5 text-xs leading-snug ${className}`}
      data-testid="ubid-scarcity-labels"
    >
      {lowStock !== null ? (
        <span className="font-semibold text-warning" data-testid="ubid-low-stock">
          Only {lowStock} left
        </span>
      ) : null}
      {secondary.map((s, i) => (
        <span key={s.key} className="text-secondary" data-testid={s.testid}>
          {i > 0 || lowStock !== null ? (
            <span aria-hidden="true" className="mr-1.5">
              &middot;
            </span>
          ) : null}
          {s.text}
        </span>
      ))}
    </p>
  )
}
