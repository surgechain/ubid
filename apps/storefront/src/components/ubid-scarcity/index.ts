/**
 * Real scarcity and real deal countdowns, for the storefront.
 *
 * ⛔ The one rule every export here obeys: `null` renders NOTHING. Nothing in
 * this folder pads a count, invents a discount, synthesises urgency copy or
 * restarts a timer. The server decides what may be said; these components say
 * only that, and otherwise say nothing at all.
 *
 * NOTE: this barrel re-exports server components and server-side readers
 * alongside the client `DealCountdown`. A CLIENT component must import the
 * countdown by its own path — `@/components/ubid-scarcity/DealCountdown/DealCountdown`
 * — so the server readers never follow it into the browser bundle.
 */
export {
  asCount,
  badgesOf,
  getDealCountdown,
  getDealsEndingSoon,
  getScarcityByOffer,
  getScarcityForProduct,
  isSilent,
  majorUnits,
  MAX_OFFERS,
  NO_BADGES,
} from "./api"
export type {
  CountdownResponse,
  DealCountdownPayload,
  EndingSoonEntry,
  EndingSoonResponse,
  OfferScarcityBadges,
  ScarcityBadges,
  ScarcityResponse,
} from "./api"

export { ScarcityLabels } from "./ScarcityLabels/ScarcityLabels"
export type { ScarcityLabelsProps } from "./ScarcityLabels/ScarcityLabels"

export { OfferScarcity } from "./OfferScarcity/OfferScarcity"
export type { OfferScarcityProps } from "./OfferScarcity/OfferScarcity"

export { DealCountdown, formatRemaining, serverRemainingMs } from "./DealCountdown/DealCountdown"
export type { DealCountdownProps } from "./DealCountdown/DealCountdown"

export { LiveDealCountdown } from "./LiveDealCountdown/LiveDealCountdown"
export type { LiveDealCountdownProps } from "./LiveDealCountdown/LiveDealCountdown"

export { DealsEndingSoonShelf } from "./DealsEndingSoonShelf/DealsEndingSoonShelf"
export type { DealsEndingSoonShelfProps } from "./DealsEndingSoonShelf/DealsEndingSoonShelf"
