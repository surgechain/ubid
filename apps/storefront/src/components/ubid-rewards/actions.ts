"use server"

import { getAuthHeaders } from "@/lib/data/cookies"

import type { CheckinResult, MissionClaimOk, SpinOutcome } from "./types"

/**
 * The three writes a buyer can make on the rewards surfaces.
 *
 * ⛔ THE BODIES CARRY ALMOST NOTHING, AND THAT IS THE DESIGN. A spin sends no
 * roll, no seed and no prize. A claim sends a mission key and nothing else — no
 * progress, no amount, no idempotency key, because the server counts the
 * evidence, decides the amount and derives the key from (customer, mission,
 * period). A check-in sends nothing at all; the streak day is derived by the
 * server from the previous check-in, and a client-supplied day is just a request
 * to be paid day 7 every time.
 *
 * ⛔ NOTHING HERE PRODUCES AN OUTCOME. There is no randomness in this file and
 * no fallback result. If the POST fails the caller gets an error sentence; it
 * never gets a prize.
 */

const backend = () => process.env.MEDUSA_BACKEND_URL || "http://127.0.0.1:9000"

/** Not exported: a "use server" module may only export async functions. */
const post = async <T>(
  path: string,
  body?: Record<string, unknown>
): Promise<{ ok: true; data: T } | { ok: false; error: string; status: number }> => {
  try {
    const res = await fetch(`${backend()}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-publishable-api-key":
          process.env.NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY || "",
        ...(await getAuthHeaders()),
      },
      body: JSON.stringify(body ?? {}),
      cache: "no-store",
    })

    const parsed = (await res.json().catch(() => null)) as
      | (Record<string, unknown> & { message?: string })
      | null

    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        // The API words its own refusals — "today's reward limit", "not finished
        // yet". Use its sentence; only fall back when there is none to use.
        error:
          typeof parsed?.message === "string" && parsed.message
            ? parsed.message
            : "That did not go through. Please try again.",
      }
    }
    if (parsed === null) {
      return { ok: false, status: res.status, error: "We could not read that answer." }
    }
    return { ok: true, data: parsed as T }
  } catch {
    return { ok: false, status: 0, error: "We could not reach uBid just now." }
  }
}

/**
 * POST /store/ubid/missions/claim — claim one mission's reward.
 *
 * A retry is safe by construction: the ledger key is derived server-side from
 * (customer, mission, period), so a replayed POST collides instead of paying
 * twice and comes back as `already_claimed`.
 */
export const claimMissionAction = async (mission_key: string) =>
  post<MissionClaimOk>("/store/ubid/missions/claim", { mission_key })

/**
 * POST /store/ubid/wheel/spin — take this period's spin.
 *
 * 🔑 DEPLOYED at `apps/api/src/api/store/ubid/wheel/spin/route.ts`, which calls
 * `spin()` in lib/ubid-engagement/wheel.ts and serialises its result verbatim.
 *
 * ⚠️ ITS REFUSALS ARE NOT ALL BUYER-FACING. A 409 carries `RewardRejected`'s own
 * words, written for whoever maintains the prize table. `status` is returned
 * beside `error` so the caller can word the refusal itself rather than print
 * that — see `refusalFor` in SpinWheel.tsx.
 */
export const spinWheelAction = async () =>
  post<SpinOutcome>("/store/ubid/wheel/spin")

/**
 * POST /store/ubid/checkin — check in for today.
 *
 * 🔑 DEPLOYED at `apps/api/src/api/store/ubid/checkin/route.ts`, which calls
 * `checkIn()` in lib/ubid-engagement/checkin.ts.
 */
export const checkInAction = async () => post<CheckinResult>("/store/ubid/checkin")
