import { Suspense } from "react"

import { Metadata } from "next"
import { headers } from "next/headers"
import Script from "next/script"

import { CategoryGrid } from "@/components/ubid/CategoryGrid/CategoryGrid"
import { CategoryRail } from "@/components/ubid/CategoryRail/CategoryRail"
import { DeliveryPreview } from "@/components/ubid/DeliveryPreview/DeliveryPreview"
import { FlashDealsPreview } from "@/components/ubid/FlashDealsPreview/FlashDealsPreview"
import { DealsEndingSoonShelf } from "@/components/ubid-scarcity/DealsEndingSoonShelf/DealsEndingSoonShelf"
import { WheelTeaser } from "@/components/ubid-rewards/WheelTeaser/WheelTeaser"
import { DemoWheelMount } from "@/components/ubid-demo/DemoWheel/DemoWheelMount"
import { HeroCarousel, type HeroSlide } from "@/components/ubid/HeroCarousel/HeroCarousel"
import { NewOnUbid } from "@/components/ubid/NewOnUbid/NewOnUbid"
import { PromoMosaic } from "@/components/ubid/PromoMosaic/PromoMosaic"
import { Rail } from "@/components/ubid/Rail/Rail"
import { SeedCategoryRail } from "@/components/ubid/SeedCategoryRail/SeedCategoryRail"
import { SellerCta } from "@/components/ubid/SellerCta/SellerCta"
import { StoreRail } from "@/components/ubid/StoreRail/StoreRail"
import { TrendingRail } from "@/components/ubid/TrendingRail/TrendingRail"
import { UbidProductCard } from "@/components/ubid/UbidProductCard/UbidProductCard"
import { VideoRail } from "@/components/ubid/VideoRail/VideoRail"
import { getHighlights } from "@/lib/data/highlights"
import { toHreflang } from "@/lib/helpers/hreflang"

export const metadata: Metadata = {
  title: "uBid — shop the marketplace",
  description:
    "Shop the uBid marketplace. Compare competing sellers on the same product and buy from the one you choose.",
}

/**
 * Hero: retail campaigns, not an explainer on every slide.
 *
 * Two constraints shape these slides. The first is the owner's: the homepage is
 * for shopping, so a slide sells something rather than describing the business
 * model. The second is the catalogue's: uBid's live inventory is footwear, bags
 * and headwear, so the departments uBid is opening are campaigned honestly as
 * opening — with a seller call to action — instead of pointing a "Shop now"
 * button at an empty results page.
 */
const HERO_SLIDES: HeroSlide[] = [
  {
    id: "compete",
    title: "One product, every seller",
    body: "Compare sellers side by side on the same item and take the price you like.",
    cta: "Shop best deals",
    href: "/best-deals",
    motif: "compete",
  },
  {
    id: "bags",
    title: "Bags & wallets",
    body: "Everyday carry from sellers across the Philippines.",
    cta: "Shop bags",
    href: "/categories/bags",
    motif: "bags",
  },
  {
    id: "boots",
    title: "Boots for the wet season",
    body: "Work boots, chelsea boots and winter boots, priced by competing sellers.",
    cta: "Shop boots",
    href: "/categories/chelsea-boots",
    motif: "footwear",
  },
  {
    id: "toys",
    title: "Toys & games, opening now",
    body: "uBid is signing sellers across toys, hobby and outdoor play.",
    cta: "Sell toys on uBid",
    href: "/start-selling",
    motif: "toys",
    soon: true,
  },
  {
    id: "beauty",
    title: "Beauty & personal care",
    body: "A department being built seller by seller. Get in at the start.",
    cta: "Sell beauty on uBid",
    href: "/start-selling",
    motif: "beauty",
    soon: true,
  },
]

/**
 * Homepage order, set by the owner: shopping first, explanation elsewhere.
 *
 *  1 header/search (layout)   2 hero      3 categories   4 flash deals
 *  5 best deals               6 trending  7 videos       8 toys
 *  9 delivery                10 departments             11 home & patio
 * 12 promo mosaic            13 real category rails     14 stores
 * 15 compact sell CTA
 *
 * Sections 4, 8, 9, 10 and 11 have no inventory or no backend behind them and
 * say so on the page. Nothing here invents a listing, a price or a delivery
 * promise; "How uBid works", "Make an offer" and "Wanted" moved to their own
 * pages so the feed stays product-first.
 */
export default async function Home({
  params,
}: {
  params: Promise<{ locale: string }>
}) {
  const { locale } = await params

  const headersList = await headers()
  const host = headersList.get("host")
  const protocol = headersList.get("x-forwarded-proto") || "https"
  const baseUrl = process.env.NEXT_PUBLIC_BASE_URL || `${protocol}://${host}`
  const siteName = process.env.NEXT_PUBLIC_SITE_NAME || "uBid"

  const highlights = await getHighlights(14, "php")
  const { competition, deals, stores } = highlights

  const card = (p: (typeof deals)[number], i: number, compare = false) => (
    <div key={p.id} className="w-[46vw] flex-none snap-start sm:w-[30%] lg:w-[208px]">
      <UbidProductCard
        handle={p.handle}
        title={p.title}
        thumbnail={p.thumbnail}
        price={p.min_price}
        currencyCode={p.currency_code}
        sellerCount={p.seller_count}
        maxSaving={p.max_saving}
        priority={i < 6}
        showCompare={compare}
      />
    </div>
  )

  return (
    <main className="flex w-full flex-col text-primary">
      <Script
        id="ld-website"
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: JSON.stringify({
            "@context": "https://schema.org",
            "@type": "WebSite",
            name: siteName,
            url: `${baseUrl}/${locale}`,
            inLanguage: toHreflang(locale),
          }),
        }}
      />

      {/* 2 */}
      <HeroCarousel slides={HERO_SLIDES} />

      {/* 3 */}
      <CategoryRail />

      {/*
        The welcome wheel's only entry point for a visitor who is not signed in.
        Renders nothing when the flag is off or the odds do not publish, so an
        absent band is a wheel that is not running rather than a broken one.
      */}
      <Suspense fallback={null}>
        <WheelTeaser />
      </Suspense>

      {/*
        The anonymous demo preview. Renders only when
        UBID_WELCOME_WHEEL_DEMO_PREVIEW is exactly "true"; pays nothing, records
        nothing, and says so on screen.
      */}
      <DemoWheelMount />

      {/* 4 */}
      <FlashDealsPreview />

      {/*
        Real deals ending soon, from each deal's own ends_at. Renders NOTHING
        when the flag is off, when no deal is in the window, or when the API is
        unreachable — so an empty home page section is the honest state of a
        catalogue with no live deals, not a broken one.
      */}
      <Suspense fallback={null}>
        <DealsEndingSoonShelf currencyCode="php" locale={locale} />
      </Suspense>

      {/* 5 */}
      {deals.length ? (
        <Rail
          title="Best deals"
          subtitle="Biggest gap between the cheapest and dearest seller"
          href="/best-deals"
        >
          {deals.map((p, i) => card(p, i))}
        </Rail>
      ) : null}

      {/* 6 */}
      <TrendingRail locale={locale} />

      {/* 7 */}
      <VideoRail products={competition} />

      {/* 8 */}
      <SeedCategoryRail
        title="Popular in Toys & Games"
        blurb="uBid has no toy sellers yet. This is what the department will carry."
        tone="tinted"
        tiles={[
          { label: "Building sets", motif: "toys" },
          { label: "Outdoor play", motif: "garden" },
          { label: "Ride-ons", motif: "auto" },
          { label: "Pet toys", motif: "pet" },
          { label: "Kids' furniture", motif: "furniture" },
        ]}
      />

      {/* 9 */}
      <DeliveryPreview />

      {/* 10 */}
      <CategoryGrid />

      {/* 11 */}
      <SeedCategoryRail
        title="Home, patio & furniture"
        blurb="Another department waiting on its first sellers."
        tiles={[
          { label: "Living room", motif: "furniture" },
          { label: "Lighting & decor", motif: "home" },
          { label: "Patio & garden", motif: "garden" },
          { label: "Tools & DIY", motif: "tools" },
          { label: "Pet supplies", motif: "pet" },
        ]}
      />

      {/* 12 */}
      <PromoMosaic />

      {/* 13 — real inventory only */}
      {competition.length ? (
        <Rail
          title="Where sellers compete"
          subtitle="More than one seller on the same product — compare and choose"
          href="/best-deals"
          emphasis
        >
          {competition.map((p, i) => card(p, i, true))}
        </Rail>
      ) : null}

      {/* Category-titled rails were removed here on purpose: the seeded taxonomy
          is unreliable (the "Bags" category holds caps and a wallet), so a rail
          headed with a category name would misdescribe its own contents.
          Recency is a claim the data supports. */}
      <NewOnUbid locale={locale} />

      {/* 14 */}
      <StoreRail stores={stores} />

      {/* 15 */}
      <SellerCta />
    </main>
  )
}
