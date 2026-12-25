/**
 * Types shared between the acknowledgement list and the live pass, in their own
 * file so acknowledged.ts does not have to import the pg-touching modules.
 */

export type Acknowledgement = {
  /** From the report. Changes when the acknowledged line changes. */
  digest: string
  /** For a reader; the digest is what actually matches. */
  where: string
  /** What makes this honest. Not "it is fine" — why it is fine. */
  why: string
}

export type FlagAssertion = {
  name: string
  /** A read-only SELECT with no parameters. Nothing here writes. */
  sql: string
  /** null when the row is sound; otherwise what is wrong with it. */
  verdict: (row: Record<string, unknown>) => string | null
}

export type FlagBacking = {
  key: string
  /**
   * Relations — or `relation.column` where the column is the part that matters
   * — the surface this flag turns on must be able to read.
   */
  requires: readonly string[]
  /** An extra assertion over row content, where presence is not enough. */
  assertion?: FlagAssertion
  /** Why the listed backing is the whole of what this flag needs. */
  why: string
}
