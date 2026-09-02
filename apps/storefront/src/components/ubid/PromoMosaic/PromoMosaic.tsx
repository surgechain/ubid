import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"

import { CategoryArt, type Motif } from "@/components/ubid/CategoryArt/CategoryArt"

/**
 * The large promotional block: one tall tile left, two stacked in the middle,
 * one tall right. Mixed sizes are the point — a grid of equal tiles reads as a
 * list, and this is the page's visual breath between product rails.
 *
 * Department tiles link to selling rather than to an empty results page,
 * because uBid has no sellers in those departments yet. The one tile backed by
 * real marketplace data says so plainly and links to the real page.
 */
type Tile = {
  eyebrow: string
  title: string
  cta: string
  href: string
  motif: Motif
  note?: string
}

const LEFT: Tile = {
  eyebrow: "Home & furniture",
  title: "Furnish the whole room",
  cta: "Sell furniture on uBid",
  href: "/start-selling",
  motif: "furniture",
  note: "No sellers yet",
}

const CENTRE: Tile[] = [
  {
    eyebrow: "Real marketplace data",
    title: "Where sellers compete on one product",
    cta: "See best deals",
    href: "/best-deals",
    motif: "electronics",
  },
  {
    eyebrow: "Beauty & personal care",
    title: "Everyday essentials, delivered",
    cta: "Sell beauty on uBid",
    href: "/start-selling",
    motif: "beauty",
    note: "No sellers yet",
  },
]

const RIGHT: Tile = {
  eyebrow: "Toys, auto & more",
  title: "Bring your whole catalogue over",
  cta: "Import your inventory",
  href: "/start-selling",
  motif: "toys",
}

const Note = ({ children }: { children: string }) => (
  <span className="rounded-full bg-primary px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-secondary">
    {children}
  </span>
)

const TileBody = ({ t, big }: { t: Tile; big?: boolean }) => (
  <LocalizedClientLink
    href={t.href}
    className="group relative flex h-full w-full overflow-hidden rounded-xl border border-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-action"
  >
    <CategoryArt
      motif={t.motif}
      bleed
      className="absolute inset-0 h-full w-full transition-transform duration-300 group-hover:scale-[1.03]"
    />
    <div
      className={`relative z-10 flex h-full flex-col justify-end gap-1.5 ${
        big ? "max-w-[70%] p-6 lg:p-7" : "max-w-[78%] p-5"
      }`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-accent">{t.eyebrow}</span>
        {t.note ? <Note>{t.note}</Note> : null}
      </div>
      <p className={`font-bold leading-tight tracking-tight text-primary ${big ? "text-2xl lg:text-[1.9rem]" : "text-lg"}`}>
        {t.title}
      </p>
      <span className="mt-1 w-fit rounded-full bg-action px-4 py-2 text-xs font-semibold text-action-on-primary transition-opacity group-hover:opacity-90">
        {t.cta}
      </span>
    </div>
  </LocalizedClientLink>
)

export const PromoMosaic = () => (
  <section className="w-full py-7" aria-label="Featured departments">
    <div className="mx-auto w-full max-w-[1400px] px-4 lg:px-8">
      <div className="grid gap-3 lg:grid-cols-[1.25fr_1fr_0.85fr] lg:grid-rows-2">
        <div className="min-h-[260px] lg:row-span-2">
          <TileBody t={LEFT} big />
        </div>
        {CENTRE.map((t) => (
          <div key={t.title} className="min-h-[168px]">
            <TileBody t={t} />
          </div>
        ))}
        <div className="min-h-[260px] lg:col-start-3 lg:row-span-2 lg:row-start-1">
          <TileBody t={RIGHT} big />
        </div>
      </div>
    </div>
  </section>
)
