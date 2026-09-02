import { Metadata } from "next"

import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"
import { getHighlights } from "@/lib/data/highlights"
import { listCategories } from "@/lib/data/categories"

export const metadata: Metadata = {
  title: "Sell on uBid",
  description:
    "Open your uBid store, reach buyers already searching for what you sell, and manage orders in Seller Center.",
}

/**
 * Public seller acquisition page.
 *
 * Everything behind the button is the existing Mercur onboarding: member
 * registration, the company / address / payment / store wizard, then approval.
 * No income claims, no seller counts beyond what the catalogue actually holds,
 * and product import is labelled as not yet available because it is not built.
 */
export default async function StartSellingPage() {
  const [{ parentCategories }, highlights] = await Promise.all([
    listCategories().catch(() => ({ parentCategories: [] })),
    getHighlights(48),
  ])

  const listings = highlights.stores.reduce((n, s) => n + s.listing_count, 0)

  const steps = [
    {
      title: "Open your uBid store",
      body: "Register with an email, then tell us your company, address and how you want to be paid.",
      status: "Available now",
    },
    {
      title: "Reach more buyers",
      body: "List against products buyers already search for. When several sellers carry the same product, buyers compare you side by side.",
      status: "Available now",
    },
    {
      title: "Import your products",
      body: "Bulk import from a file or another platform.",
      status: "Not available yet",
    },
    {
      title: "Manage orders in Seller Center",
      body: "Orders, fulfilment, returns, stock, promotions and payouts, all in one place.",
      status: "Available now",
    },
  ]

  return (
    <main className="w-full">
      <section className="border-b bg-ubid-shell text-on-shell">
        <div className="mx-auto max-w-[1440px] px-4 py-14 lg:px-8 lg:py-20">
          <p className="mb-3 text-xs font-semibold uppercase tracking-[0.18em] text-accent">
            Sell on uBid
          </p>
          <h1 className="heading-xl max-w-[20ch] leading-[1.05]">
            Open your store. Reach buyers who are already looking for what you
            sell.
          </h1>
          <p className="mt-5 max-w-[60ch] text-lg text-on-shell-muted">
            uBid is a marketplace, not a shop window. You keep control of your
            prices, your stock and your customers.
          </p>
          <div className="mt-8 flex flex-wrap items-center gap-4">
            <a
              href="/seller/register"
              className="inline-flex items-center justify-center rounded-sm bg-accent px-8 py-4 font-semibold uppercase tracking-wide text-accent-on transition-opacity hover:opacity-90"
              data-testid="start-selling-cta"
            >
              Start selling
            </a>
            <a href="/seller/login" className="underline" data-testid="seller-login-cta">
              Already selling? Seller Center
            </a>
          </div>

          {listings > 0 ? (
            <dl className="mt-12 flex flex-wrap gap-10 border-t border-shell pt-8">
              <div>
                <dt className="text-xs uppercase tracking-wide text-on-shell-muted">
                  Live listings
                </dt>
                <dd className="heading-md tabular-nums">{listings}</dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wide text-on-shell-muted">
                  Stores trading
                </dt>
                <dd className="heading-md tabular-nums">{highlights.stores.length}</dd>
              </div>
              <div>
                <dt className="text-xs uppercase tracking-wide text-on-shell-muted">
                  Categories
                </dt>
                <dd className="heading-md tabular-nums">{parentCategories?.length ?? 0}</dd>
              </div>
            </dl>
          ) : null}
        </div>
      </section>

      <section className="mx-auto max-w-[1440px] px-4 py-14 lg:px-8">
        <h2 className="heading-md uppercase">How selling works</h2>
        <ol className="mt-6 grid gap-4 md:grid-cols-2 lg:grid-cols-4">
          {steps.map((step, i) => (
            <li key={step.title} className="flex flex-col rounded-sm border bg-component p-5">
              <span className="text-xs font-semibold uppercase tracking-wide text-secondary">
                Step {i + 1}
              </span>
              <h3 className="heading-sm mt-2">{step.title}</h3>
              <p className="mt-2 flex-1 text-md text-secondary">{step.body}</p>
              <span
                className={`mt-4 self-start rounded-full px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wide ${
                  step.status === "Available now"
                    ? "bg-positive-secondary text-positive-on-secondary"
                    : "bg-accent-secondary text-accent"
                }`}
              >
                {step.status}
              </span>
            </li>
          ))}
        </ol>
      </section>

      {parentCategories?.length ? (
        <section className="mx-auto max-w-[1440px] px-4 pb-14 lg:px-8">
          <h2 className="heading-md uppercase">What sells here today</h2>
          <ul className="mt-5 flex flex-wrap gap-2">
            {parentCategories.map((c) => (
              <li key={c.id}>
                <LocalizedClientLink
                  href={`/categories/${c.handle}`}
                  className="inline-block rounded-full border px-4 py-2 text-md transition-colors hover:bg-component-hover"
                >
                  {c.name}
                </LocalizedClientLink>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="border-t bg-secondary">
        <div className="mx-auto max-w-[1440px] px-4 py-12 lg:px-8">
          <h2 className="heading-md uppercase">Before you apply</h2>
          <p className="mt-3 max-w-[70ch] text-md text-secondary">
            New stores are reviewed before they can trade. You can complete every
            part of your store profile while the review is in progress, but you
            cannot list or sell until uBid approves the account.
          </p>
          <a
            href="/seller/register"
            className="mt-6 inline-flex items-center justify-center rounded-sm bg-action px-8 py-4 font-semibold uppercase tracking-wide text-action-on-primary transition-opacity hover:opacity-90"
          >
            Start selling
          </a>
        </div>
      </section>
    </main>
  )
}
