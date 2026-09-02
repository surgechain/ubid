import { Metadata } from "next"

import { ComingSoon } from "@/components/ubid/ComingSoon/ComingSoon"

export const metadata: Metadata = { title: "Make an Offer — uBid" }

export default function Page() {
  return (
    <ComingSoon
      eyebrow="Make an Offer"
      title="Name your price on any listing."
      body="Today you buy at the seller's price. Make an Offer will let you propose your own price to a seller on a listing you want, and let them accept, decline or come back to you."
      bullets={["You choose a listing and propose a price.","The seller accepts, declines or counters.","Accepted offers become a normal order, with the same protection as any other purchase."]}
    />
  )
}
