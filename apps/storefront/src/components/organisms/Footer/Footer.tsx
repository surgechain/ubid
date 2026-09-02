import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"
import footerLinks from "@/data/footerLinks"

export function Footer() {
  return (
    <footer className="bg-primary container" data-testid="footer">
      <div className="grid grid-cols-1 lg:grid-cols-3">
        <div className="p-6 border rounded-sm" data-testid="footer-customer-services">
          <h2 className="heading-sm text-primary mb-3 ">
            Customer service
          </h2>
          <nav className="space-y-3" aria-label="Customer service navigation">
            {footerLinks.customerServices.map(({ label, path }) => (
              <LocalizedClientLink
                key={label}
                href={path}
                className="block label-md"
                data-testid={`footer-link-${label.toLowerCase().replace(/\s+/g, '-')}`}
              >
                {label}
              </LocalizedClientLink>
            ))}
          </nav>
        </div>

        <div className="p-6 border rounded-sm" data-testid="footer-about">
          <h2 className="heading-sm text-primary mb-3 ">Selling on uBid</h2>
          <nav className="space-y-3" aria-label="Selling navigation">
            {footerLinks.about.map(({ label, path, external }) =>
              external ? (
                <a
                  key={label}
                  href={path}
                  className="block label-md"
                  data-testid={`footer-link-${label.toLowerCase().replace(/\s+/g, '-')}`}
                >
                  {label}
                </a>
              ) : (
                <LocalizedClientLink
                  key={label}
                  href={path}
                  className="block label-md"
                  data-testid={`footer-link-${label.toLowerCase().replace(/\s+/g, '-')}`}
                >
                  {label}
                </LocalizedClientLink>
              )
            )}
          </nav>
        </div>

        <div className="p-6 border rounded-sm" data-testid="footer-connect">
          <h2 className="heading-sm text-primary mb-3 ">Shop</h2>
          <nav className="space-y-3" aria-label="Shop navigation">
            {footerLinks.connect.map(({ label, path, soon }) => (
              <LocalizedClientLink
                key={label}
                href={path}
                className="flex items-center gap-2 label-md"
                data-testid={`footer-link-${label.toLowerCase().replace(/\s+/g, '-')}`}
              >
                {label}
                {soon ? (
                  <span className="rounded-full bg-accent-secondary px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-accent">
                    Soon
                  </span>
                ) : null}
              </LocalizedClientLink>
            ))}
          </nav>
        </div>
      </div>

      <div className="py-6 border rounded-sm " data-testid="footer-copyright">
        <p className="text-md text-secondary text-center">© 2026 uBid.ph — prices shown in Philippine pesos</p>
      </div>
    </footer>
  )
}
