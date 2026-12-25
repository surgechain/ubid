/**
 * F-30 / F-31 intake — refusals.
 *
 * Every refusal names the row, the column, the value it saw and what to do
 * about it. An import that says "invalid row" makes the owner guess, and the
 * data this intake exists for is data only the owner can produce.
 *
 * 🔑 None of these are warnings. A file that trips any one of them is not
 * applied at all — see `applyAll`. A partial measurement import is the single
 * unrecoverable outcome here, because a half-measured catalogue looks measured:
 * `shippable_state` flips per row, so the gate stops refusing for exactly the
 * rows that got through and keeps refusing for the rest, with nothing on the
 * record to say which is which.
 */

export class IntakeRefusal extends Error {
  readonly row: number
  readonly column: string
  readonly saw: string

  constructor(row: number, column: string, saw: string, remedy: string) {
    super(`row ${row}, column \`${column}\`: ${remedy} (saw: ${saw || "<empty>"})`)
    this.name = "IntakeRefusal"
    this.row = row
    this.column = column
    this.saw = saw
  }
}

/** Raised by `applyAll` when any row is refused. Carries every refusal. */
export class IntakeRefused extends Error {
  readonly refusals: readonly IntakeRefusal[]

  constructor(refusals: readonly IntakeRefusal[], total: number) {
    super(
      `${refusals.length} of ${total} rows refused; nothing was written.\n` +
        refusals.map((r) => `  - ${r.message}`).join("\n")
    )
    this.name = "IntakeRefused"
    this.refusals = refusals
  }
}
