import crypto from "crypto"

/**
 * Invite codes.
 *
 * The alphabet drops every character pair that is read wrong off a screenshot
 * or a shop receipt: 0/O, 1/I/L, 2/Z, 5/S, 8/B. A code is going to be typed by
 * a friend from a photo of someone's phone, and a code that resolves to the
 * wrong account is worse than a code that is hard to share.
 *
 * 🔑 Codes are generated with a CSPRNG, not a counter and not a hash of the
 * customer id. A sequential or derived code lets anyone enumerate live invites
 * and link their throwaway accounts to strangers, which both corrupts the
 * referrer's record and spends the budget on nobody's growth.
 */

export const ALPHABET = "ACDEFGHJKLMNPQRTUVWXY34679"
export const CODE_LENGTH = 8

/** Matches the CHECK constraint in the migration, which is the real authority. */
export const CODE_PATTERN = new RegExp(`^[${ALPHABET}]{${CODE_LENGTH}}$`)

export const newCode = (): string => {
  let out = ""
  for (let i = 0; i < CODE_LENGTH; i++) {
    // randomInt is rejection-sampled, so the alphabet stays uniform. A plain
    // `% length` on random bytes biases the first six letters.
    out += ALPHABET[crypto.randomInt(ALPHABET.length)]
  }
  return out
}

/**
 * Read a code as the buyer typed it.
 *
 * Case and surrounding whitespace are forgiven because they are transcription
 * noise. Nothing else is: a near-miss is not silently corrected to a real code,
 * because the nearest code belongs to someone.
 */
export const normalizeCode = (value: unknown): string | null => {
  if (typeof value !== "string") return null
  const upper = value.trim().toUpperCase()
  return CODE_PATTERN.test(upper) ? upper : null
}

export const newReferralId = (): string =>
  `ubrf_${crypto.randomBytes(12).toString("hex")}`
