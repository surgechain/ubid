import { Metadata } from "next"

import { ComingSoon } from "@/components/ubid/ComingSoon/ComingSoon"

export const metadata: Metadata = { title: "Live — uBid" }

export default function Page() {
  return (
    <ComingSoon
      eyebrow="Live"
      title="Live selling on uBid."
      body="Live is not running yet. When it does, sellers will be able to show and sell stock in real time, and you will be able to buy from the stream."
      bullets={["Scheduled streams from stores you follow.","Buy without leaving the stream."]}
    />
  )
}
