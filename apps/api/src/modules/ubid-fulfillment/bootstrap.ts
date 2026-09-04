/**
 * Carrier bootstrap — the only place a carrier becomes reachable at runtime.
 *
 * 🔑 Registration is driven by explicit configuration. A carrier with no
 * credentials is never registered, so `getCarrier` raises and every path that
 * needs it fails closed rather than silently choosing a substitute.
 *
 * ⛔ The mock carrier requires BOTH an explicit opt-in and a non-production
 * environment. Two independent conditions, because either one alone is a
 * single typo away from shipping parcels through a simulator.
 */

import { clearCarriers, registerCarrier } from "../../lib/ubid-shipping/carrier/base"
import { MockPhCarrier } from "../../lib/ubid-shipping/carrier/mock-ph"

export class MockCarrierRefused extends Error {
  constructor(reason: string) {
    super(`refusing to register the mock carrier: ${reason}`)
    this.name = "MockCarrierRefused"
  }
}

export interface BootstrapEnv {
  NODE_ENV?: string
  UBID_ENABLE_MOCK_CARRIER?: string
  /** Real carriers register only when their credentials are present. */
  JT_PH_API_KEY?: string
}

export interface BootstrapResult {
  registered: string[]
  skipped: Array<{ carrier: string; reason: string }>
}

const isProduction = (env: BootstrapEnv) =>
  (env.NODE_ENV ?? "").toLowerCase() === "production"

/**
 * Decide whether the mock may be registered.
 *
 * Exported so the decision is testable on its own, rather than only observable
 * through whatever the bootstrap happened to do.
 */
export const mockCarrierAllowed = (env: BootstrapEnv): { allowed: boolean; reason?: string } => {
  if (env.UBID_ENABLE_MOCK_CARRIER !== "true") {
    return { allowed: false, reason: "UBID_ENABLE_MOCK_CARRIER is not 'true'" }
  }
  if (isProduction(env)) {
    // The load-bearing refusal. Even an explicit opt-in cannot enable a
    // simulator in production.
    return { allowed: false, reason: "NODE_ENV is production" }
  }
  return { allowed: true }
}

export const bootstrapCarriers = (env: BootstrapEnv, opts: { reset?: boolean } = {}): BootstrapResult => {
  if (opts.reset !== false) clearCarriers()
  const registered: string[] = []
  const skipped: Array<{ carrier: string; reason: string }> = []

  // Real carriers: credentials or nothing.
  if (env.JT_PH_API_KEY) {
    // ⛔ Intentionally not implemented. The J&T Philippines adapter is blocked
    // on the merchant agreement and the PH API specification, and writing it
    // against the Indonesian documentation would bake an unverified guess into
    // production. Present so the credential is visibly accounted for.
    skipped.push({
      carrier: "jt_ph",
      reason: "adapter not implemented — PH API specification UNVERIFIED (ADR-010 §4)",
    })
  } else {
    skipped.push({ carrier: "jt_ph", reason: "no credentials configured" })
  }

  const mock = mockCarrierAllowed(env)
  if (mock.allowed) {
    registerCarrier(new MockPhCarrier())
    registered.push("mock_ph")
  } else {
    skipped.push({ carrier: "mock_ph", reason: mock.reason! })
  }

  return { registered, skipped }
}

/** Hard assertion for startup: refuse to *pretend* a carrier exists. */
export const assertMockNotInProduction = (env: BootstrapEnv): void => {
  if (isProduction(env) && env.UBID_ENABLE_MOCK_CARRIER === "true") {
    throw new MockCarrierRefused(
      "UBID_ENABLE_MOCK_CARRIER is 'true' while NODE_ENV is production. " +
        "A simulator would issue waybills for parcels no courier will collect."
    )
  }
}
