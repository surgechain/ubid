import { Metadata } from "next"
import { headers } from "next/headers"
import Script from "next/script"

import { CategoryProductRail } from "@/components/ubid/CategoryProductRail/CategoryProductRail"
import { CategoryRail } from "@/components/ubid/CategoryRail/CategoryRail"
import { HeroCarousel, type HeroSlide } from "@/components/ubid/HeroCarousel/HeroCarousel"
import { PriceDropsSection } from "@/components/ubid/PriceDropsSection/PriceDropsSection"
import { PromoMosaic } from "@/components/ubid/PromoMosaic/PromoMosaic"
import { Rail } from "@/components/ubid/Rail/Rail"
import { SellerCta } from "@/components/ubid/SellerCta/SellerCta"
import { StoreRail } from "@/components/ubid/StoreRail/StoreRail"
import { TrendingRail } from "@/components/ubid/TrendingRail/TrendingRail"
import { UbidProductCard } from "@/components/ubid/UbidProductCard/UbidProductCard"
import { VideoRail } from "@/components/ubid/VideoRail/VideoRail"
import { getHighlights } from "@/lib/data/highlights"
import { toHreflang } from "@/lib/helpers/hreflang"

export const metadata: Metadata = {
  title: "uBid — the marketplace where sellers compete",
  description:
    "Shop the uBid marketplace. Compare competing sellers on the same product and buy from the one you choose.",
}

const HERO_SLIDES: HeroSlide[] = [
  {
    id: "compete",
    title: "Make sellers compete",
    body: "Tell uBid what you want and let qualified sellers compete for your business.",
    cta: "See how it works",
    href: "/wanted",
    image: "/images/ubid/hero/hero-compete.png",
    soon: true,
  },
  {
    id: "deals",
    title: "Best deals",
    body: "Compare multiple sellers on the same product and take the price you like.",
    cta: "Shop deals",
    href: "/best-deals",
    image: "/images/ubid/hero/hero-deals.png",
  },
  {
    id: "sell",
    title: "Start selling",
    body: "Turn your inventory into an online store and reach buyers already searching.",
    cta: "Start selling",
    href: "/start-selling",
    image: "/images/ubid/hero/hero-sell.png",
  },
  {
    id: "offer",
    title: "Make an offer",
    body: "Name your price on eligible items.",
    cta: "Learn more",
    href: "/make-an-offer",
    image: "/images/ubid/hero/hero-offer.png",
    soon: true,
  },
]

/**
 * Homepage rhythm: hero → compact categories → commerce → emphasised commerce →
 * visual discovery → commerce → video → commerce → promo → stores → seller CTA.
 * Section heights and card sizes vary on purpose; the previous build read as
 * one repeated row.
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

      <HeroCarousel slides={HERO_SLIDES} />

      <CategoryRail />

      {deals.length ? (
        <Rail title="Best deals" subtitle="Biggest gap between the cheapest and dearest seller" href="/best-deals">
          {deals.map((p, i) => card(p, i))}
        </Rail>
      ) : null}

      {competition.length ? (
        <Rail
          title="Where sellers compete"
          subtitle="More than one seller — compare and choose"
          href="/best-deals"
          emphasis
        >
          {competition.map((p, i) => card(p, i, true))}
        </Rail>
      ) : null}

      <TrendingRail products={competition} />

      <CategoryProductRail
        title="Popular in electronics"
        categoryHandle="electronics"
        locale={locale}
      />

      <VideoRail products={competition} />

      <CategoryProductRail
        title="Home & living"
        categoryHandle="home-living"
        locale={locale}
      />

      <PromoMosaic />

      <PriceDropsSection />

      <StoreRail stores={stores} />

      <SellerCta />
    </main>
  )
}
