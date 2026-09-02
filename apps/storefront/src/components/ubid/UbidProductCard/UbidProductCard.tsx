import Image from "next/image"

import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"
import { convertToLocale } from "@/lib/helpers/money"

/**
 * The single uBid product card — retail density.
 *
 * Chrome is deliberately minimal: the merchandise carries the card, not a
 * border. Price sits above the title because a shopper scans price first.
 * Sized for roughly six across a 1440 rail.
 *
 * Rule unchanged from V1: nothing renders unless the data behind it is real.
 * No placeholder ratings, no invented "was" price, no urgency copy.
 */
export interface UbidProductCardProps {
  handle: string
  title: string
  thumbnail?: string | null
  price?: number | null
  currencyCode?: string | null
  originalPrice?: number | null
  sellerCount?: number | null
  sellerName?: string | null
  maxSaving?: number | null
  ratingCount?: number | null
  rating?: number | null
  priority?: boolean
  sizes?: string
  /** Show the explicit compare affordance (used on the competition rail). */
  showCompare?: boolean
}

export const UbidProductCard = ({
  handle,
  title,
  thumbnail,
  price,
  currencyCode,
  originalPrice,
  sellerCount,
  sellerName,
  maxSaving,
  ratingCount,
  rating,
  priority = false,
  showCompare = false,
  sizes = "(min-width:1280px) 208px, (min-width:768px) 25vw, 45vw",
}: UbidProductCardProps) => {
  const money = (amount: number) =>
    convertToLocale({
      amount,
      currency_code: currencyCode ?? "",
      maximumFractionDigits: 0,
    })

  const hasRealOriginal =
    typeof originalPrice === "number" &&
    typeof price === "number" &&
    originalPrice > price
  const hasRating = typeof rating === "number" && (ratingCount ?? 0) > 0
  const competing = (sellerCount ?? 0) > 1

  return (
    <LocalizedClientLink
      href={`/products/${handle}`}
      className="group flex h-full flex-col rounded-md p-2 transition-colors hover:bg-secondary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-action"
      aria-label={title}
      data-testid="ubid-product-card"
    >
      <div className="relative mb-2 aspect-square w-full overflow-hidden rounded-md bg-component">
        {thumbnail ? (
          <Image
            src={thumbnail}
            alt={title}
            fill
            sizes={sizes}
            priority={priority}
            loading={priority ? undefined : "lazy"}
            className="object-cover"
          />
        ) : (
          <div className="flex h-full items-center justify-center text-xs text-secondary">
            No image
          </div>
        )}
      </div>

      {typeof price === "number" ? (
        <p className="flex items-baseline gap-1.5 leading-tight" data-testid="ubid-card-price">
          {competing ? (
            <span className="text-xs text-secondary">from</span>
          ) : null}
          <span className="text-lg font-bold tracking-tight text-primary">
            {money(price)}
          </span>
          {hasRealOriginal ? (
            <span className="text-xs text-secondary line-through">
              {money(originalPrice!)}
            </span>
          ) : null}
        </p>
      ) : null}

      <h3 className="mt-1 line-clamp-2 text-sm leading-snug text-primary">{title}</h3>

      {competing ? (
        <p className="mt-1 text-xs text-secondary" data-testid="ubid-card-seller-count">
          {sellerCount} sellers
          {typeof maxSaving === "number" && maxSaving > 0 ? (
            <span className="text-accent" data-testid="ubid-card-saving">
              {" "}&middot; save up to {money(maxSaving)}
            </span>
          ) : null}
        </p>
      ) : sellerName ? (
        <p className="mt-1 truncate text-xs text-secondary">{sellerName}</p>
      ) : null}

      {hasRating ? (
        <p className="mt-0.5 text-xs text-secondary">
          {rating!.toFixed(1)} ({ratingCount})
        </p>
      ) : null}

      {showCompare && competing ? (
        <span className="mt-1.5 inline-flex w-fit rounded-full border border-accent px-2.5 py-1 text-[11px] font-semibold text-accent">
          Compare sellers
        </span>
      ) : null}
    </LocalizedClientLink>
  )
}
