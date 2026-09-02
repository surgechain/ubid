import { Metadata } from "next"

import { VideoRail } from "@/components/ubid/VideoRail/VideoRail"
import { getHighlights } from "@/lib/data/highlights"

export const metadata: Metadata = {
  title: "Videos — uBid",
  description: "Product videos from uBid sellers and creators.",
}

export default async function Page() {
  const { competition } = await getHighlights(14, "php")
  return (
    <main className="w-full">
      <div className="mx-auto w-full max-w-[1400px] px-4 pt-10 lg:px-8">
        <h1 className="text-3xl font-bold tracking-tight text-primary lg:text-4xl">Videos</h1>
        <p className="mt-2 max-w-[62ch] text-secondary">
          Demos, unboxings and lifestyle clips from uBid sellers and creators.
        </p>
      </div>
      <VideoRail products={competition} />
    </main>
  )
}
