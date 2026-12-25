import { DemoWheel } from "./DemoWheel"

/**
 * The demo preview's place on the home page.
 *
 * ⛔ OFF UNLESS EXPLICITLY TURNED ON. `UBID_WELCOME_WHEEL_DEMO_PREVIEW` must be
 * exactly "true". Absent, misspelled or any other value renders nothing — a
 * preview that pays nothing but looks like it pays something must not be able
 * to appear because a variable was left half-set.
 *
 * 🔑 This is a storefront-only flag, not a row in `ubid_engagement_flag`: the
 * storefront cannot read that table without the API, and this preview is built
 * to run while the real wheel is off. Turning it on therefore means editing the
 * bundle's .env and restarting the storefront, not one SQL statement.
 *
 * ⛔ IT IS NOT THE REAL WHEEL. `welcome_wheel` still gates the real surface,
 * which still requires an account, because a real spin is recorded against one
 * and paid into its ledger. Both can be on at once and they are different
 * things; FIX_BEFORE_LAUNCH.md carries the note to delete this one before any
 * credit is ever paid.
 */
export const DemoWheelBand = () => {
  if (process.env.UBID_WELCOME_WHEEL_DEMO_PREVIEW !== "true") {
    return null
  }

  return (
    <section
      className="mx-auto w-full max-w-[1400px] px-4 py-6 lg:px-8"
      aria-labelledby="ubid-demo-wheel-title"
      data-testid="demo-wheel-band"
    >
      <div className="rounded-sm border bg-component p-6">
        <h2 id="ubid-demo-wheel-title" className="heading-md mb-4 text-primary">
          Spin the welcome wheel
        </h2>
        <DemoWheel />
      </div>
    </section>
  )
}
