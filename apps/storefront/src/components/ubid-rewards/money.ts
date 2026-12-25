import { convertToLocale } from "@/lib/helpers/money"

/**
 * Format a minor-unit amount.
 *
 * The engagement engine speaks in minor units throughout — `credit_minor`,
 * `reward_minor`, `cap_minor`, `fixed_minor` are all centavos — while
 * `convertToLocale` takes major units, like the rest of this storefront. One
 * conversion, in one place, so no component is left guessing whether the 100 it
 * was handed is a peso or a centavo.
 */
export const formatMinor = (
  amount_minor: number,
  currency_code: string | null | undefined
): string =>
  convertToLocale({
    amount: amount_minor / 100,
    currency_code: currency_code ?? "",
  })

/**
 * The published chance, as the server published it.
 *
 * Rendered, never recomputed: `chance_percent` already is a percentage derived
 * from the same `weight_ppm` the resolver rolls against. Trailing zeroes are
 * trimmed so 12.5 reads as "12.5%" and 50 as "50%".
 */
export const formatChance = (chance_percent: number): string =>
  `${Number(chance_percent.toFixed(2))}%`
