/**
 * Reconciliation sweep (ADR-009 §6).
 *
 * This exists because of a documented provider behaviour, not as tidiness: the
 * provider retries a failed webhook for 24 hours and never retries one it timed
 * out on. After that window a genuine payment can exist at the provider with no
 * event ever delivered. A push pipeline without this sweep is a pipeline that
 * loses money quietly.
 *
 * It reports in BOTH directions, because each direction is a different fault:
 *   - provider has it, we do not   -> a lost event; money moved unrecorded
 *   - we have it, provider does not -> a phantom posting; our book overstates
 *
 * Only the first is what the retry window causes, but a reconciliation that can
 * only see one direction would pass while the book was wrong in the other.
 */

export type ProviderTransaction = {
  reference_id: string
  currency_code: string
  /** Decimal major units, as the provider states them. */
  amount: string | number
}

export type Discrepancy = {
  kind: "MISSING_IN_LEDGER" | "MISSING_AT_PROVIDER" | "AMOUNT_MISMATCH"
  reference_id: string
  provider_minor?: number
  ledger_minor?: number
}

export type ReconciliationReport = {
  provider_count: number
  ledger_count: number
  matched: number
  discrepancies: Discrepancy[]
  /** True only when both directions agree on every reference and every centavo. */
  balanced: boolean
}

/**
 * Compare a provider's captured transactions against what the ledger recorded.
 *
 * Takes the provider side as data rather than fetching it, so this is testable
 * without credentials and so a seeded discrepancy can be proven to be detected.
 */
export const reconcileCaptures = async (
  knex: any,
  providerTransactions: ProviderTransaction[],
  toMinor: (amount: string | number, currency: string) => number
): Promise<ReconciliationReport> => {
  const { rows } = await knex.raw(
    `SELECT capture_id, currency_code, SUM(amount_minor)::bigint AS amount_minor
       FROM ubid_ledger_entry
      WHERE kind = 'ORDER_PAYMENT' AND capture_id IS NOT NULL
      GROUP BY capture_id, currency_code`
  )

  const ledger = new Map<string, number>()
  for (const r of rows) {
    ledger.set(String(r.capture_id), Number(r.amount_minor))
  }

  const discrepancies: Discrepancy[] = []
  let matched = 0
  const seen = new Set<string>()

  for (const tx of providerTransactions) {
    seen.add(tx.reference_id)
    const providerMinor = toMinor(tx.amount, tx.currency_code)
    const ledgerMinor = ledger.get(tx.reference_id)

    if (ledgerMinor === undefined) {
      discrepancies.push({
        kind: "MISSING_IN_LEDGER",
        reference_id: tx.reference_id,
        provider_minor: providerMinor,
      })
    } else if (ledgerMinor !== providerMinor) {
      discrepancies.push({
        kind: "AMOUNT_MISMATCH",
        reference_id: tx.reference_id,
        provider_minor: providerMinor,
        ledger_minor: ledgerMinor,
      })
    } else {
      matched++
    }
  }

  for (const [captureId, amountMinor] of ledger) {
    if (!seen.has(captureId)) {
      discrepancies.push({
        kind: "MISSING_AT_PROVIDER",
        reference_id: captureId,
        ledger_minor: amountMinor,
      })
    }
  }

  return {
    provider_count: providerTransactions.length,
    ledger_count: ledger.size,
    matched,
    discrepancies,
    balanced: discrepancies.length === 0,
  }
}
