import Image from "next/image"

import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"

/**
 * Mixed-size promotional block, placed mid-page as a break between product
 * rails: one tall tile at 40%, two stacked at 30%, one tall at 30%. Deliberately
 * not another six-card row.
 *
 * Every tile points at something that exists today. Category promos such as
 * "Electronics deals" or "Beauty picks" are held back until uBid actually has
 * that inventory — a promo tile is a promise, and an empty category page is a
 * broken one.
 */
type Tile = {
  href: string
  image: string
  title: string
  body: string
  cta?: string
  soon?: boolean
}

const LEFT: Tile = {
  href: "/best-deals",
  image: "/images/ubid/promo-compete.png",
  title: "Compare sellers on one product",
  body: "The same item, listed by several stores. Pick the price you like.",
  cta: "Compare now",
}

const CENTRE: Tile[] = [
  {
    href: "/make-an-offer",
    image: "/images/ubid/promo-offer.png",
    title: "Make an offer",
    body: "Name your price on eligible items.",
    soon: true,
  },
  {
    href: "/wanted",
    image: "/images/ubid/promo-deals.png",
    title: "Wanted",
    body: "Tell sellers what you are looking for.",
    soon: true,
  },
]

const RIGHT: Tile = {
  href: "/start-selling",
  image: "/images/ubid/promo-sell-tall.png",
  title: "Turn your inventory into a store",
  body: "Open a uBid store and reach buyers already searching.",
  cta: "Start selling",
}

const Soon = () => (
  <span className="mt-2 w-fit rounded-full bg-accent-secondary px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-accent">
    Coming soon
  </span>
)

const TileBody = ({ t, big, anchor = "centre" }: { t: Tile; big?: boolean; anchor?: "centre" | "top" }) => (
  <div
    className={`relative z-10 flex flex-col ${
      anchor === "top" ? "max-w-full justify-start" : "max-w-[62%] justify-center"
    } ${big ? "p-6 lg:p-7" : "p-5"}`}
  >
    <h3 className={`font-bold leading-tight tracking-tight text-primary ${big ? "text-xl lg:text-2xl" : "text-base lg:text-lg"}`}>
      {t.title}
    </h3>
    <p className="mt-1.5 text-sm text-secondary">{t.body}</p>
    {t.soon ? <Soon /> : t.cta ? (
      <span className="mt-3 w-fit text-sm font-semibold text-action underline underline-offset-2">{t.cta}</span>
    ) : null}
  </div>
)

export const PromoMosaic = () => (
  <section
    className="mx-auto w-full max-w-[1440px] px-4 py-6 lg:px-6"
    aria-label="Promotions"
    data-testid="promo-mosaic"
  >
    <div className="grid gap-3 lg:grid-cols-[40fr_30fr_30fr]">
      <LocalizedClientLink
        href={LEFT.href}
        className="group relative flex min-h-[220px] overflow-hidden rounded-xl border border-primary bg-component lg:min-h-[340px]"
      >
        <Image src={LEFT.image} alt="" fill sizes="(min-width:1024px) 40vw, 100vw" className="object-cover object-right" />
        <TileBody t={LEFT} big />
      </LocalizedClientLink>

      <div className="grid gap-3 lg:grid-rows-2">
        {CENTRE.map((t) => (
          <LocalizedClientLink
            key={t.href}
            href={t.href}
            className="group relative flex min-h-[150px] overflow-hidden rounded-xl border border-primary bg-component"
          >
            <Image src={t.image} alt="" fill sizes="(min-width:1024px) 30vw, 100vw" className="object-cover object-right" />
            <TileBody t={t} />
          </LocalizedClientLink>
        ))}
      </div>

      <LocalizedClientLink
        href={RIGHT.href}
        className="group relative flex min-h-[220px] overflow-hidden rounded-xl border border-accent bg-accent-secondary lg:min-h-[340px]"
      >
        <Image src={RIGHT.image} alt="" fill sizes="(min-width:1024px) 30vw, 100vw" className="object-cover object-bottom" />
        <TileBody t={RIGHT} big anchor="top" />
      </LocalizedClientLink>
    </div>
  </section>
)
