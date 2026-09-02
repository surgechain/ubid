import { Metadata } from "next"

import { ComingSoon } from "@/components/ubid/ComingSoon/ComingSoon"

export const metadata: Metadata = { title: "Flash deals — uBid" }

export default function Page() {
  return (
    <ComingSoon
      eyebrow="Flash deals"
      title="Limited-time prices, from the seller who set them."
      body="A seller will be able to schedule a temporary price on their own offer, with a countdown and a limited quantity. Because uBid keeps one product per item, a flash deal moves one seller's price while the other sellers keep theirs — so you see the competition happen."
      bullets={[
        "The deal belongs to one seller's offer, never to the whole product.",
        "A crossed-out price will only ever be a price someone could actually have paid, taken from recorded price history — uBid will show no percentage it cannot back.",
        "The countdown runs on uBid's clock, not your device's.",
        "When the quantity runs out the price returns immediately, for everyone.",
      ]}
    />
  )
}
