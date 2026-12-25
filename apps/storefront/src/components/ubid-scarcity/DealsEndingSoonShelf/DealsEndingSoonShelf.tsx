import { Rail } from "@/components/ubid/Rail/Rail"
import { UbidProductCard } from "@/components/ubid/UbidProductCard/UbidProductCard"
import {
  getDealsEndingSoon,
  getScarcityByOffer,
  isSilent,
  majorUnits,
} from "@/components/ubid-scarcity/api"
import { DealCountdown } from "@/components/ubid-scarcity/DealCountdown/DealCountdown"
import { ScarcityLabels } from "@/components/ubid-scarcity/ScarcityLabels/ScarcityLabels"
import { retrieveOffer } from "@/lib/data/offers"

/**
 * "Deals ending soon" — a self-contained shelf for the home page.
 *
 * Every entry is a real deal the public price reader actually honours, ending
 * inside the window the server configured, soonest first. The shelf states the
 * window it was given rather than describing the deals as urgent.
 *
 * ⛔ WHAT IT WILL NOT DO:
 *  • Render when the `deals_ending_shelf` flag is off (`enabled: false`), when
 *    the API cannot be reached, or when there are no deals. All three render
 *    nothing — no heading, no empty state, no skeleton — and none of them
 *    throws, so a page that places this component is safe either way.
 *  • Name a deal it cannot identify. An entry whose offer will not resolve to a
 *    real product is dropped rather than shown as an anonymous price.
 *  • Show a percentage or a crossed-out price the API did not send. The engine
 *    does not send `was_minor`/`discount_pct` today, so the price stands alone.
 *  • Invent scarcity. The per-card labels are the same server badges used
 *    everywhere else, and a card whose counts are all null carries none.
 *
 * Placement note: the countdown data is read uncached so each timer starts from
 * the real `server_now`, which makes this section dynamic. Place it inside a
 * `<Suspense>` boundary if the host page is otherwise static.
 */
export interface DealsEndingSoonShelfProps {
  /** Required by the API — a shelf that quotes a price may not guess its currency. */
  currencyCode?: string
  /** Country/locale, so offers resolve in the right region. */
  locale?: string
  title?: string
  /** Optional "view all" target. Omitted by default: the host page decides. */
  href?: string
  hrefLabel?: string
  emphasis?: boolean
}

interface ResolvedProduct {
  title: string
  handle: string
  thumbnail: string | null
}

/** Only what the offers reader can actually prove about the product. */
const productOf = (offer: unknown): ResolvedProduct | null => {
  const product = (offer as { product?: Record<string, unknown> } | null)?.product
  const title = typeof product?.title === "string" ? product.title : ""
  const handle = typeof product?.handle === "string" ? product.handle : ""
  if (!title || !handle) return null
  return {
    title,
    handle,
    thumbnail: typeof product?.thumbnail === "string" ? product.thumbnail : null,
  }
}

/** A percentage is rendered only if the API stated one. Never computed here. */
const statedDiscount = (pct: unknown): number | null => {
  if (typeof pct !== "number" || !Number.isFinite(pct)) return null
  const rounded = Math.round(pct)
  return rounded > 0 && rounded < 100 ? rounded : null
}

export const DealsEndingSoonShelf = async ({
  currencyCode = "php",
  locale,
  title = "Deals ending soon",
  href,
  hrefLabel,
  emphasis = false,
}: DealsEndingSoonShelfProps) => {
  const shelf = await getDealsEndingSoon(currencyCode)
  // Flag off, read failed, or simply no deals: the section does not exist.
  if (!shelf.enabled || !shelf.deals?.length) return null

  const entries = shelf.deals.filter((d) => d?.offer_id && d.ends_at)
  if (!entries.length) return null

  const [products, badges] = await Promise.all([
    Promise.all(
      entries.map((d) =>
        retrieveOffer(d.offer_id, locale ? { countryCode: locale } : {})
          .then(productOf)
          .catch(() => null)
      )
    ),
    // One batched read for the whole shelf, not one per card. It fails closed
    // internally, so it is not wrapped again here — a wrapper would also
    // swallow Next's static-render bailout.
    getScarcityByOffer(entries.map((d) => d.offer_id)),
  ])

  const cards = entries
    .map((deal, i) => ({ deal, product: products[i] }))
    .filter((row): row is { deal: (typeof entries)[number]; product: ResolvedProduct } =>
      row.product !== null
    )

  // Every entry anonymous means there is nothing honest to put on a shelf.
  if (!cards.length) return null

  const windowHours = Number.isFinite(shelf.window_hours) ? shelf.window_hours : 0
  const subtitle =
    windowHours > 0
      ? `Seller deals ending within ${windowHours} hours, soonest first`
      : "Seller deals, soonest to end first"

  return (
    <div data-testid="ubid-deals-ending-soon">
      <Rail
        title={title}
        subtitle={subtitle}
        emphasis={emphasis}
        {...(href ? { href } : {})}
        {...(hrefLabel ? { hrefLabel } : {})}
      >
        {cards.map(({ deal, product }, i) => {
          const price = majorUnits(deal.amount_minor)
          const wasMinor =
            typeof deal.was_minor === "number" && deal.was_minor > deal.amount_minor
              ? deal.was_minor
              : null
          const pct = statedDiscount(deal.discount_pct)
          const offerBadges = badges.get(deal.offer_id) ?? null

          return (
            <div
              key={`${deal.price_list_id}-${deal.offer_id}`}
              className="w-[46vw] flex-none snap-start sm:w-[30%] lg:w-[208px]"
            >
              <UbidProductCard
                handle={product.handle}
                title={product.title}
                thumbnail={product.thumbnail}
                price={price}
                currencyCode={deal.currency_code || shelf.currency_code}
                originalPrice={wasMinor !== null ? majorUnits(wasMinor) : null}
                priority={i < 4}
              />
              <div className="flex flex-col gap-1 px-2 pb-2">
                <span className="flex flex-wrap items-center gap-1.5">
                  <DealCountdown
                    endsAt={deal.ends_at}
                    serverNow={shelf.server_now}
                    ended={deal.ended}
                    remainingMs={deal.remaining_ms}
                    variant="card"
                  />
                  {pct !== null ? (
                    <span className="text-[11px] font-semibold text-accent">
                      &minus;{pct}%
                    </span>
                  ) : null}
                </span>
                {offerBadges && !isSilent(offerBadges) ? (
                  <ScarcityLabels badges={offerBadges} variant="card" />
                ) : null}
              </div>
            </div>
          )
        })}
      </Rail>
    </div>
  )
}
