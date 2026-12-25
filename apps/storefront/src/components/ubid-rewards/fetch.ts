import "server-only"

import { getAuthHeaders } from "@/lib/data/cookies"

import type {
  CheckinState,
  MissionsResponse,
  Surface,
  WalletResponse,
  WheelState,
} from "./types"

/**
 * Reads for the rewards surfaces.
 *
 * Shaped after `lib/data/deal-check.ts`, which is how this storefront already
 * talks to a uBid route: backend URL from the environment, the publishable key,
 * the customer's JWT from the `_medusa_jwt` cookie, and `cache: 'no-store'`.
 *
 * 🔑 NOTHING IS CACHED. A streak, a claimable mission and a coupon countdown are
 * all statements about this instant; a cached one is a wrong one. `no-store` is
 * load-bearing, not a default someone forgot to change.
 *
 * 🔑 EVERY FAILURE RESOLVES TO `unavailable`. A 404 (the route is not deployed),
 * a 500, an unreachable backend and unparseable JSON all land in the same place,
 * and the surfaces render an honest "not available" for it. They never render a
 * reward, a count or a timer that came from anywhere but a 200 response.
 */

const backend = () => process.env.MEDUSA_BACKEND_URL || "http://127.0.0.1:9000"

const headers = async () => ({
  "Content-Type": "application/json",
  "x-publishable-api-key": process.env.NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY || "",
  ...(await getAuthHeaders()),
})

/** One GET, with every non-200 collapsed into a state the UI can render. */
export const getSurface = async <T>(path: string): Promise<Surface<T>> => {
  try {
    const res = await fetch(`${backend()}${path}`, {
      method: "GET",
      headers: await headers(),
      cache: "no-store",
    })

    if (res.status === 401) return { state: "signed_out" }
    if (!res.ok) {
      return { state: "unavailable", reason: `HTTP ${res.status}` }
    }

    const body = (await res.json().catch(() => null)) as T | null
    if (body === null || typeof body !== "object") {
      return { state: "unavailable", reason: "unreadable response" }
    }
    return { state: "ok", data: body }
  } catch {
    return { state: "unavailable", reason: "backend unreachable" }
  }
}

/**
 * GET /store/ubid/wallet — the signed-in customer's coupons.
 *
 * The route returns an empty wallet both when the `coupon_wallet` flag is off
 * and when the customer has won nothing, deliberately. The wallet page does not
 * try to tell those apart: it shows the honest empty state for both.
 */
export const fetchWallet = () => getSurface<WalletResponse>("/store/ubid/wallet")

/**
 * GET /store/ubid/missions — missions with server-counted progress.
 *
 * Carries its own `enabled: false` when the flag is off, with an empty list.
 */
export const fetchMissions = () =>
  getSurface<MissionsResponse>("/store/ubid/missions")

/**
 * GET /store/ubid/wheel — published odds and whether a spin is available.
 *
 * ⚠️ THIS ROUTE DOES NOT EXIST YET. `apps/api/src/lib/ubid-engagement/wheel.ts`
 * is complete — `oddsFor` publishes the table the resolver rolls against and
 * `spin` decides the outcome — but no file under `apps/api/src/api/store/ubid/`
 * exposes either. Until one does this resolves to `unavailable` on a 404 and the
 * page says the wheel is not available, which is true.
 *
 * The route it expects, when written, is `oddsFor` plus the current period's
 * spin, serialised as `WheelState`. No shape is assumed beyond the library's own.
 */
export const fetchWheel = () => getSurface<WheelState>("/store/ubid/wheel")

/**
 * GET /store/ubid/checkin — the streak, today's reward, today's claim.
 *
 * ⚠️ THIS ROUTE DOES NOT EXIST YET either. `lib/ubid-engagement/checkin.ts` has
 * `streakFor` (the streak and whether today is claimed) and `STREAK_REWARDS_MINOR`
 * (the ladder), which together are exactly `CheckinState`. Nothing serves them.
 */
export const fetchCheckin = () => getSurface<CheckinState>("/store/ubid/checkin")
