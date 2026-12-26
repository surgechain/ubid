import { DemoWheel } from "./DemoWheel"
import { DemoWheelPopup } from "./DemoWheelPopup"

/**
 * The demo preview's one place on the site: a popup on the /ph home page.
 *
 * ⛔ OFF UNLESS EXPLICITLY TURNED ON. `UBID_WELCOME_WHEEL_DEMO_PREVIEW` must be
 * exactly "true". Absent, misspelled or any other value renders nothing — a
 * preview that pays nothing but looks like it pays something must not be able
 * to appear because a variable was left half-set.
 *
 * 🔑 A storefront-only flag, not a row in `ubid_engagement_flag`: the storefront
 * cannot read that table without the API, and this preview is built to run while
 * the real wheel is off. Turning it on means editing the bundle's .env and
 * restarting the storefront, not one SQL statement.
 *
 * ⛔ IT IS NOT THE REAL WHEEL. `welcome_wheel` still gates the real surface,
 * which still requires an account, because a real spin is recorded against one
 * and paid into its ledger. FIX_BEFORE_LAUNCH.md carries the note to delete this
 * one before any credit is ever paid.
 */
export const DemoWheelMount = () => {
  if (process.env.UBID_WELCOME_WHEEL_DEMO_PREVIEW !== "true") {
    return null
  }

  return (
    <DemoWheelPopup>
      <DemoWheel />
    </DemoWheelPopup>
  )
}
