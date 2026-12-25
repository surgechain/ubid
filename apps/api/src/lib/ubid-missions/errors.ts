/**
 * A mission refusal is not an exception in the normal case — an incomplete
 * mission, a capped-out day and a switched-off feature are all ordinary
 * answers, and they come back as a `ClaimResult` with a refusal rather than a
 * throw. This class is for the caller's own mistakes: no account, no key.
 */
export class MissionRejected extends Error {
  constructor(reason: string) {
    super(`mission rejected — ${reason}`)
    this.name = "MissionRejected"
  }
}
