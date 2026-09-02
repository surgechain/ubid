import { Metadata } from "next"

import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"
import { CategoryArt } from "@/components/ubid/CategoryArt/CategoryArt"

export const metadata: Metadata = {
  title: "How uBid works",
  description:
    "How buying and selling on uBid works: one product, many sellers, and the price you choose.",
}

/**
 * The explanation the homepage used to carry.
 *
 * Moving it here is the point: the homepage is for shopping, and anyone who
 * wants the model explained comes looking for it. Everything on this page
 * distinguishes what works today from what is designed but not built, because
 * a page that explains the business model is exactly where overclaiming does
 * the most damage.
 */
const LIVE = [
  {
    title: "One product, many sellers",
    body: "When two sellers list the same item, uBid keeps it as one product with each seller's own price, stock and shipping. You compare them side by side instead of hunting near-identical listings.",
  },
  {
    title: "You choose the seller",
    body: "The cheapest offer is not forced on you. Pick on price, location or the store you already trust.",
  },
  {
    title: "One basket, several sellers",
    body: "Buy from more than one seller in a single checkout. uBid splits it into an order per seller behind the scenes, so each one only sees and ships their own part.",
  },
  {
    title: "Sellers bring their own catalogue",
    body: "A seller can import a spreadsheet of their inventory. If an item is already on uBid, it attaches to the existing product rather than creating a duplicate.",
  },
]

const COMING = [
  {
    title: "Flash deals",
    body: "A seller schedules a temporary price on their own offer, with a countdown and a limited quantity. Designed, not built.",
    href: "/flash-deals",
  },
  {
    title: "Make an offer",
    body: "Name your price on eligible items and let the seller accept, decline or counter.",
    href: "/make-an-offer",
  },
  {
    title: "Wanted",
    body: "Post what you are looking for and let sellers come to you with what they have and what they will charge.",
    href: "/wanted",
  },
]

export default function Page() {
  return (
    <main className="w-full">
      <section className="w-full border-b border-primary bg-secondary">
        <div className="mx-auto grid w-full max-w-[1400px] items-center gap-6 px-4 py-12 lg:grid-cols-[1.2fr_0.8fr] lg:px-8 lg:py-16">
          <div>
            <p className="mb-3 text-xs font-semibold uppercase tracking-[0.18em] text-accent">How uBid works</p>
            <h1 className="text-3xl font-bold leading-[1.1] tracking-tight text-primary lg:text-5xl">
              Sellers compete. You pick the one you want.
            </h1>
            <p className="mt-4 max-w-[58ch] text-lg text-secondary">
              Most marketplaces show you a wall of near-identical listings and leave you to work out which
              is the same thing. uBid keeps one product and puts the sellers alongside each other on it.
            </p>
            <div className="mt-7 flex flex-wrap gap-3">
              <LocalizedClientLink
                href="/best-deals"
                className="rounded-full bg-action px-6 py-3 text-sm font-semibold text-action-on-primary transition-opacity hover:opacity-90"
              >
                Shop best deals
              </LocalizedClientLink>
              <LocalizedClientLink
                href="/start-selling"
                className="rounded-full border border-primary px-6 py-3 text-sm font-semibold text-primary transition-colors hover:bg-primary"
              >
                Start selling
              </LocalizedClientLink>
            </div>
          </div>
          <CategoryArt motif="compete" className="hidden h-[260px] w-full rounded-xl lg:block" />
        </div>
      </section>

      <section className="mx-auto w-full max-w-[1400px] px-4 py-12 lg:px-8">
        <h2 className="text-2xl font-bold tracking-tight text-primary">What works today</h2>
        <ul className="mt-5 grid gap-3 sm:grid-cols-2">
          {LIVE.map((f) => (
            <li key={f.title} className="rounded-xl border border-primary p-5">
              <p className="text-base font-semibold text-primary">{f.title}</p>
              <p className="mt-1.5 text-sm text-secondary">{f.body}</p>
            </li>
          ))}
        </ul>
      </section>

      <section className="mx-auto w-full max-w-[1400px] px-4 pb-16 lg:px-8">
        <h2 className="text-2xl font-bold tracking-tight text-primary">Being built</h2>
        <p className="mt-1 text-sm text-secondary">
          Listed here rather than on the homepage, and marked everywhere they appear.
        </p>
        <ul className="mt-5 grid gap-3 sm:grid-cols-3">
          {COMING.map((f) => (
            <li key={f.title} className="rounded-xl border border-primary bg-secondary p-5">
              <div className="flex items-center gap-2">
                <p className="text-base font-semibold text-primary">{f.title}</p>
                <span className="rounded-full bg-accent-secondary px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-accent">
                  Soon
                </span>
              </div>
              <p className="mt-1.5 text-sm text-secondary">{f.body}</p>
              <LocalizedClientLink
                href={f.href}
                className="mt-3 inline-block text-sm font-semibold text-accent underline underline-offset-4"
              >
                Read more
              </LocalizedClientLink>
            </li>
          ))}
        </ul>
      </section>
    </main>
  )
}
