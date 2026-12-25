import {
  getScarcityByOffer,
  getScarcityForProduct,
  isSilent,
  type ScarcityBadges,
} from "@/components/ubid-scarcity/api"
import { ScarcityLabels } from "@/components/ubid-scarcity/ScarcityLabels/ScarcityLabels"

/**
 * Scarcity labels for ONE offer, fetched on the server.
 *
 * A server component so the counts are read on uBid's side of the wire and the
 * browser is handed only what it may say. Drop it beside a product card or into
 * a product page; it renders a short line, or nothing at all.
 *
 * TWO DOORS, matching the API's own:
 *
 *  • `offerId` — the offer the surface is actually speaking about. Preferred
 *    everywhere, and the only honest door on a product page with a buybox: the
 *    badge belongs to the seller whose price is on screen.
 *
 *  • `productId` — the fan-out, for a card that knows a product and not an
 *    offer. 🔑 It renders ONLY when the product has exactly one visible offer.
 *    "Only 2 left" across three competing sellers is not a fact about any of
 *    them, and summing or picking the smallest would be inventing a number the
 *    server never asserted. More than one offer, so nothing is rendered.
 *
 * Nothing renders when the flags are off, when the read fails, or when every
 * count came back null — all four are the same answer, and none of them breaks.
 */
export interface OfferScarcityProps {
  offerId?: string | null
  productId?: string | null
  variant?: "card" | "detail"
  className?: string
}

export const OfferScarcity = async ({
  offerId,
  productId,
  variant = "card",
  className,
}: OfferScarcityProps) => {
  let badges: ScarcityBadges | null = null

  if (offerId) {
    badges = (await getScarcityByOffer([offerId])).get(offerId) ?? null
  } else if (productId) {
    const rows = await getScarcityForProduct(productId)
    // Exactly one visible offer, or the label cannot be attributed to anyone.
    badges = rows.length === 1 ? rows[0] : null
  }

  if (!badges || isSilent(badges)) return null

  return <ScarcityLabels badges={badges} variant={variant} className={className} />
}
