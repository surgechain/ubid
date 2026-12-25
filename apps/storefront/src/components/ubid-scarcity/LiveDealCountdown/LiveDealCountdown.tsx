import { getDealCountdown } from "@/components/ubid-scarcity/api"
import { DealCountdown } from "@/components/ubid-scarcity/DealCountdown/DealCountdown"

/**
 * One deal's countdown, fetched on the server by `price_list.id`.
 *
 * For a product page or a deal page, where the surface knows which deal it is
 * showing. The fetch is uncached: `server_now` is the instant the remaining
 * time is measured against, and a cached instant is a countdown that finishes
 * late.
 *
 * Nothing renders when the countdown flag is off, when the price list has no
 * public countdown (draft, buyer-scoped, not started, no end time) or when the
 * API cannot be reached. An ENDED deal still renders — as "Deal ended", which
 * is the whole point: the alternative is a storefront papering over an expired
 * deal with a fresh timer.
 */
export interface LiveDealCountdownProps {
  priceListId?: string | null
  variant?: "card" | "page"
  label?: string
  className?: string
}

export const LiveDealCountdown = async ({
  priceListId,
  variant = "page",
  label,
  className,
}: LiveDealCountdownProps) => {
  if (!priceListId) return null

  const res = await getDealCountdown(priceListId)
  if (!res?.countdown) return null

  const { ends_at, ended, remaining_ms } = res.countdown
  return (
    <DealCountdown
      endsAt={ends_at}
      serverNow={res.server_now}
      ended={ended}
      remainingMs={remaining_ms}
      variant={variant}
      {...(label ? { label } : {})}
      {...(className ? { className } : {})}
    />
  )
}
