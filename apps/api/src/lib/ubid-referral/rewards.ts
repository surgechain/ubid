import { configInt, flagFor } from "../ubid-engagement/flags"
import type { FlagState } from "../ubid-engagement/flags"

import { ReferralRejected } from "./errors"
import type { ReferralRewards, SqlRunner } from "./types"

/**
 * The feature flag and the reward sizes.
 *
 * The flag is the engagement lane's, read through the engagement lane's helper,
 * so "referral is off" means the same thing here as every other switched-off
 * surface and fails closed for the same reason: an unreadable flag is an off
 * flag, and an off flag pays nothing.
 */

export const FLAG_KEY = "referral_invite"

/** PHP 50 each side. The owner's decision (plan §5) overrides it in config. */
export const DEFAULT_REFERRER_MINOR = 5_000
export const DEFAULT_REFERRED_MINOR = 5_000
export const DEFAULT_CURRENCY = "php"

/**
 * A ceiling on what one referral may pay, per side.
 *
 * Not a budget — a typo guard. `"referrer_reward_minor": 500000` is PHP 5,000
 * to a fraudster and a slipped decimal point to everyone else, and the
 * difference is not visible in a config blob. Over the cap the feature refuses
 * rather than paying, because paying the wrong amount is unrecoverable (the
 * ledger is append-only) while refusing is a config edit away.
 */
export const MAX_REWARD_MINOR = 100_000

export const referralFlag = (knex: SqlRunner): Promise<FlagState> =>
  flagFor(knex, FLAG_KEY)

/**
 * Reward sizes from the flag config.
 *
 * `configInt` already refuses a float, a negative and an unsafe integer by
 * falling back to the default, so the only cases left are zero (a side that
 * pays nothing is not a referral) and an amount over the typo guard.
 */
export const rewardsFrom = (flag: FlagState): ReferralRewards => {
  const referrer_minor = configInt(flag, "referrer_reward_minor", DEFAULT_REFERRER_MINOR)
  const referred_minor = configInt(flag, "referred_reward_minor", DEFAULT_REFERRED_MINOR)
  const raw = flag.config.currency_code
  const currency_code =
    typeof raw === "string" && /^[a-z]{3}$/.test(raw.trim().toLowerCase())
      ? raw.trim().toLowerCase()
      : DEFAULT_CURRENCY

  for (const [side, amount] of [
    ["referrer", referrer_minor],
    ["referred", referred_minor],
  ] as const) {
    if (amount <= 0) {
      throw new ReferralRejected(
        "REWARD_CONFIG",
        `the ${side} reward is configured as ${amount} centavos; a side that is paid nothing is not a referral`
      )
    }
    if (amount > MAX_REWARD_MINOR) {
      throw new ReferralRejected(
        "REWARD_CONFIG",
        `the ${side} reward is configured as ${amount} centavos, over the ${MAX_REWARD_MINOR} ceiling; refusing rather than paying a suspected typo`
      )
    }
  }

  return { referrer_minor, referred_minor, currency_code }
}

/** The published reward sizes, or null when the feature is off. */
export const publishedRewards = async (
  knex: SqlRunner
): Promise<ReferralRewards | null> => {
  const flag = await referralFlag(knex)
  if (!flag.enabled) return null
  try {
    return rewardsFrom(flag)
  } catch {
    // A misconfigured reward is shown as no reward rather than as a guess.
    return null
  }
}
