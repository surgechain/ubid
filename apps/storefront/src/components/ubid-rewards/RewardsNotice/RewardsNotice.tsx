import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"

/**
 * The two states a rewards surface shows when it has nothing true to show:
 * "not available" and "sign in".
 *
 * ⛔ A SURFACE THAT CANNOT ESTABLISH IT IS SWITCHED ON SHOWS THIS, NOT A REWARD.
 * Flags fail closed on the server (`lib/ubid-engagement/flags.ts` resolves an
 * unknown key, a missing table or a failed read to disabled), so the honest
 * rendering of a flag-off surface is a sentence saying so — never a greyed-out
 * wheel, a zeroed streak or an empty progress bar, each of which tells the buyer
 * something about their account that is not true.
 */
export const RewardsUnavailable = ({
  title,
  body,
}: {
  title: string
  body: string
}) => (
  <div
    className="rounded-sm border bg-component p-6"
    data-testid="rewards-unavailable"
  >
    <h2 className="heading-sm mb-2 text-primary">{title}</h2>
    <p className="label-md max-w-[62ch] text-secondary">{body}</p>
    <LocalizedClientLink
      href="/categories"
      className="label-md mt-4 inline-block text-action underline"
    >
      Shop the marketplace
    </LocalizedClientLink>
  </div>
)

/**
 * Signed out. Rewards are counted against a customer id and an anonymous
 * visitor has none, which is why the API answers 401 rather than guessing.
 */
export const RewardsSignIn = ({ what }: { what: string }) => (
  <div className="rounded-sm border bg-component p-6" data-testid="rewards-signin">
    <h2 className="heading-sm mb-2 text-primary">Sign in to see {what}</h2>
    <p className="label-md max-w-[62ch] text-secondary">
      {what.charAt(0).toUpperCase() + what.slice(1)} belong to your account, so we
      need to know whose to show.
    </p>
    <LocalizedClientLink
      href="/login"
      className="label-md mt-4 inline-block text-action underline"
    >
      Sign in
    </LocalizedClientLink>
  </div>
)
