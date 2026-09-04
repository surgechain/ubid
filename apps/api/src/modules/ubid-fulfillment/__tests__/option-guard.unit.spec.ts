/**
 * F-34 · The guard that stops a shipping option existing before its carrier.
 *
 * 🚨 This exists because the integration suite proved bare Medusa does NOT gate
 * option creation on the provider: a flat-price option is created without
 * `validateOption` ever being consulted, so the marketplace would sell shipping
 * backed by an adapter that does not exist.
 *
 * The guard is exercised here rather than in the HTTP suite because that
 * harness boots Mercur core with `integration-tests/src` as its source root,
 * so apps/api middlewares are not on its request path.
 */

import { clearCarriers, registerCarrier } from "../../../lib/ubid-shipping/carrier/base"
import { MockPhCarrier } from "../../../lib/ubid-shipping/carrier/mock-ph"
import { refuseUnreachableCarrierOption } from "../../../api/middlewares"

const runGuard = async (body: Record<string, unknown>) => {
  let status: number | null = null
  let payload: any = null
  let nexted = false
  const res: any = {
    status(code: number) { status = code; return this },
    json(p: any) { payload = p; return this },
  }
  await refuseUnreachableCarrierOption(
    { body } as any, res, ((e?: unknown) => { nexted = true; if (e) throw e }) as any
  )
  return { status, payload, nexted }
}

afterEach(() => clearCarriers())

describe("a carrier-rated option cannot exist before its carrier", () => {
  it("REFUSES an option for a carrier that is not connected", async () => {
    const r = await runGuard({ provider_id: "ubid-carrier_jt-ph" })
    expect(r.nexted).toBe(false)
    expect(r.status).toBe(400)
    expect(r.payload.message).toContain("not connected")
    // The reason is stated, not just the refusal.
    expect(r.payload.message).toContain("buyers are sold a delivery nothing can fulfil")
  })

  it("ALLOWS an option once the carrier is actually registered", async () => {
    registerCarrier(new MockPhCarrier())
    const r = await runGuard({ provider_id: "ubid-carrier_mock-ph" })
    expect(r.nexted).toBe(true)
    expect(r.status).toBeNull()
  })

  it("still refuses a registered-but-disconnected carrier", async () => {
    registerCarrier(new MockPhCarrier({ connected: false }))
    const r = await runGuard({ provider_id: "ubid-carrier_mock-ph" })
    expect(r.status).toBe(400)
  })

  it("does not interfere with non-uBid providers", async () => {
    // manual_manual is what the 111 existing production orders used.
    const r = await runGuard({ provider_id: "manual_manual" })
    expect(r.nexted).toBe(true)
    expect(r.status).toBeNull()
  })

  it("passes through a request with no provider at all", async () => {
    expect((await runGuard({})).nexted).toBe(true)
  })

  it("maps the provider instance id to the carrier key", async () => {
    registerCarrier(new MockPhCarrier())
    // `mock-ph` (a Medusa provider instance id) must resolve to `mock_ph`.
    expect((await runGuard({ provider_id: "ubid-carrier_mock-ph" })).nexted).toBe(true)
    // ...and an unrelated instance id must not accidentally match it.
    expect((await runGuard({ provider_id: "ubid-carrier_other-ph" })).status).toBe(400)
  })
})
