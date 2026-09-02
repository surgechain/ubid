import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"

import { PreviewChip } from "@/components/ubid/PreviewChip/PreviewChip"

/**
 * Fast and local delivery — the shell only.
 *
 * uBid has no logistics data: no courier integration, no per-seller delivery
 * windows, no serviceable-area map. A delivery promise is the most damaging
 * kind of placeholder because it is a promise about a service, so this module
 * deliberately names no time, no city coverage and no courier. It describes
 * what is being built and nothing more.
 */
const PILLARS = [
  {
    title: "Buy from a seller near you",
    body: "Seller location is already part of every offer, so uBid can rank by distance once delivery windows exist.",
  },
  {
    title: "One basket, several sellers",
    body: "Checkout already splits an order per seller, which is the hard part of local fulfilment.",
  },
  {
    title: "Delivery windows",
    body: "Not connected yet. No courier integration and no serviceable-area data exists today.",
  },
]

export const DeliveryPreview = () => (
  <section className="w-full py-7" aria-labelledby="delivery-heading">
    <div className="mx-auto w-full max-w-[1400px] px-4 lg:px-8">
      <div className="overflow-hidden rounded-xl border border-primary">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-primary bg-secondary px-5 py-3.5">
          <h2 id="delivery-heading" className="text-lg font-bold tracking-tight text-primary lg:text-xl">
            Fast &amp; local delivery
          </h2>
          <PreviewChip />
          <p className="text-sm text-secondary">
            Being built. uBid does not quote a delivery time until real logistics data can back it.
          </p>
        </div>
        <ul className="grid gap-px bg-primary sm:grid-cols-3">
          {PILLARS.map((p) => (
            <li key={p.title} className="bg-primary px-5 py-4">
              <p className="text-sm font-semibold text-primary">{p.title}</p>
              <p className="mt-1 text-sm text-secondary">{p.body}</p>
            </li>
          ))}
        </ul>
        <div className="border-t border-primary px-5 py-3.5">
          <LocalizedClientLink
            href="/how-it-works"
            className="text-sm font-semibold text-accent underline underline-offset-4 hover:opacity-80"
          >
            What uBid can and can&rsquo;t do today
          </LocalizedClientLink>
        </div>
      </div>
    </div>
  </section>
)
