import { Metadata } from "next"

import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"

export const metadata: Metadata = {
  title: "Help",
  description: "Buying, selling, orders and returns on uBid.",
}

export default function HelpPage() {
  const buying = [
    { label: "Browse every category", href: "/categories" },
    { label: "Your orders", href: "/user/orders" },
    { label: "Your returns", href: "/user/returns" },
    { label: "Addresses and account settings", href: "/user/settings" },
  ]

  return (
    <main className="px-4 md:px-5 lg:px-8 py-12 max-w-[900px] mx-auto">
      <h1 className="heading-xl mb-8">Help</h1>

      <section className="mb-12">
        <h2 className="heading-md uppercase mb-3">Buying on uBid</h2>
        <p className="text-md text-secondary mb-4">
          The same product is often listed by several sellers. Each listing has
          its own price, stock and delivery — choose the seller you want, and
          your basket keeps them separate so each order is fulfilled by the
          seller you bought it from.
        </p>
        <ul className="grid gap-2 sm:grid-cols-2">
          {buying.map((l) => (
            <li key={l.href}>
              <LocalizedClientLink href={l.href} className="underline text-md">
                {l.label}
              </LocalizedClientLink>
            </li>
          ))}
        </ul>
      </section>

      <section className="mb-12">
        <h2 className="heading-md uppercase mb-3">Selling on uBid</h2>
        <p className="text-md text-secondary mb-4">
          Opening a store is free. You register, complete your company and
          payment details, and uBid reviews the account before your listings go
          live.
        </p>
        <div className="flex flex-wrap gap-4">
          <LocalizedClientLink href="/start-selling" className="underline text-md">
            How selling works
          </LocalizedClientLink>
          <a href="/seller/login" className="underline text-md">
            Seller Login
          </a>
        </div>
      </section>

      <section>
        <h2 className="heading-md uppercase mb-3">Orders and returns</h2>
        <p className="text-md text-secondary">
          Every order is placed with an individual seller, and returns are
          handled by that seller. Open the order in{" "}
          <LocalizedClientLink href="/user/orders" className="underline">
            your orders
          </LocalizedClientLink>{" "}
          to start a return.
        </p>
      </section>
    </main>
  )
}
