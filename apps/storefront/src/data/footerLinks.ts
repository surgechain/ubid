/**
 * Footer navigation.
 *
 * Every entry resolves to a page that exists. Policy and company pages are
 * deliberately absent rather than linked to 404s — they need real content
 * (terms, privacy, company details) that cannot be invented here.
 */
export interface FooterLink {
  label: string
  path: string
  external?: boolean
  soon?: boolean
}

const footerLinks: {
  customerServices: FooterLink[]
  about: FooterLink[]
  connect: FooterLink[]
} = {
  customerServices: [
    { label: "Help", path: "/help" },
    { label: "Your orders", path: "/user/orders" },
    { label: "Returns", path: "/user/returns" },
    { label: "Your account", path: "/user" },
    { label: "Addresses", path: "/user/addresses" },
  ],
  about: [
    { label: "Start selling", path: "/start-selling" },
    { label: "Seller Center", path: "/seller", external: true },
    { label: "Seller login", path: "/seller/login", external: true },
    { label: "All stores", path: "/stores" },
  ],
  connect: [
    { label: "All categories", path: "/categories" },
    { label: "Best deals", path: "/best-deals" },
    { label: "Make an offer", path: "/make-an-offer", soon: true },
    { label: "Wanted", path: "/wanted", soon: true },
    { label: "Price drops", path: "/price-drops", soon: true },
    { label: "Live", path: "/live", soon: true },
  ],
}

export default footerLinks
