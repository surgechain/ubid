import { Metadata } from "next"

import { ComingSoon } from "@/components/ubid/ComingSoon/ComingSoon"

export const metadata: Metadata = { title: "Price Drops — uBid" }

export default function Page() {
  return (
    <ComingSoon
      eyebrow="Price Drops"
      title="Watch prices fall."
      body="Price Drops needs price history, and uBid has only just started recording it. Once there is enough history to be honest about, this page will show real reductions on listings you follow."
      bullets={["Alerts when a listing you watch gets cheaper.","Only genuine reductions against a price we actually recorded."]}
    />
  )
}
