import { formatChance } from "../money"
import type { PublishedOdds } from "../types"

/**
 * The published odds, shown BEFORE anyone spins.
 *
 * ⛔ THIS IS A REQUIREMENT, NOT A DISCLOSURE PANEL. Hidden odds are the
 * deceptive part of a prize wheel: a buyer who cannot see that "₱500 credit" is
 * a 0.5% outcome is being shown a prize, not an offer. So the table renders
 * above the spin control, unconditionally, collapsed behind nothing.
 *
 * 🔑 The numbers come from `oddsFor`, which derives them from the SAME
 * `weight_ppm` rows the resolver rolls against — the published table cannot
 * drift from the real one. This component only formats them; it does not
 * normalise, re-sort by attractiveness, or round a 0.4% up to 1%.
 *
 * The "nothing" outcome is listed like any other. A wheel that lists only its
 * prizes is advertising a 100% win rate.
 */
export const OddsTable = ({ odds }: { odds: PublishedOdds[] }) => {
  if (!odds.length) return null

  // Only for the footnote below. Not used to adjust any displayed chance: if the
  // server ever published a table that did not total 100%, the honest thing is
  // to show what it published, not to quietly rescale it into looking correct.
  const total = odds.reduce((sum, o) => sum + o.chance_percent, 0)

  return (
    <section className="mt-8" data-testid="wheel-odds">
      <h2 className="heading-sm mb-1 text-primary">How it works</h2>
      <p className="label-md mb-4 max-w-[70ch] text-secondary">
        One spin per account. No purchase is needed and buying something does not
        change your chances. These are the real odds &mdash; uBid picks the result
        on its own servers using this exact table, and the result is recorded
        before it is shown to you.
      </p>

      <div className="overflow-x-auto rounded-sm border bg-component">
        <table className="w-full border-collapse text-left">
          <caption className="sr-only">
            Published odds for every outcome on this wheel
          </caption>
          <thead>
            <tr className="border-b">
              <th scope="col" className="label-sm px-4 py-3 font-semibold text-secondary">
                Outcome
              </th>
              <th
                scope="col"
                className="label-sm px-4 py-3 text-right font-semibold text-secondary"
              >
                Chance
              </th>
            </tr>
          </thead>
          <tbody>
            {odds.map((o) => (
              <tr key={`${o.label}-${o.chance_percent}`} className="border-b last:border-b-0">
                <td className="label-md px-4 py-3 text-primary">
                  {o.label}
                  {o.prize_type === "NOTHING" ? (
                    <span className="label-sm ml-2 text-secondary">(no prize)</span>
                  ) : null}
                </td>
                <td className="label-md px-4 py-3 text-right tabular-nums text-primary">
                  {formatChance(o.chance_percent)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <p className="label-sm mt-3 text-secondary">
        {Number(total.toFixed(2)) === 100
          ? "These chances add up to 100%. There are no other outcomes."
          : "These are the chances uBid published for this wheel."}
      </p>
    </section>
  )
}
