import { Metadata } from "next"

import { ComingSoon } from "@/components/ubid/ComingSoon/ComingSoon"

export const metadata: Metadata = { title: "Wanted — uBid" }

export default function Page() {
  return (
    <ComingSoon
      eyebrow="Wanted"
      title="Tell sellers what you are looking for."
      body="Instead of hunting through listings, you will be able to post what you want and let sellers come to you with what they have and what they will charge."
      bullets={["You post what you are after, with a budget if you have one.","Sellers who can supply it respond.","You compare their responses and pick one."]}
    />
  )
}
