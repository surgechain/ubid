import { Metadata } from "next"

import { TrendingRail } from "@/components/ubid/TrendingRail/TrendingRail"

export const metadata: Metadata = {
  title: "Trending on uBid",
  description: "Creators showing what they bought on uBid.",
}

export default async function Page({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params
  return (
    <main className="w-full">
      <div className="mx-auto w-full max-w-[1400px] px-4 pt-10 lg:px-8">
        <h1 className="text-3xl font-bold tracking-tight text-primary lg:text-4xl">Trending on uBid</h1>
        <p className="mt-2 max-w-[62ch] text-secondary">
          Creators tagging the products they bought, with the seller and price attached.
        </p>
      </div>
      <TrendingRail locale={locale} />
    </main>
  )
}
