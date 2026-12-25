/**
 * Mounts uBid's real measurement route into the integration harness.
 *
 * The harness's app root is `integration-tests/`, so Medusa scans
 * `integration-tests/src/api` and never sees `apps/api/src/api`. Without this
 * shim every uBid-authored route is unreachable under test, which is why this
 * lane's guards had only ever been proven by importing the function they guard
 * — the exact pattern ADR-010 §10.2 was reopened for.
 *
 * This re-exports the PRODUCTION handlers unchanged. It does not reimplement
 * them, so the suite exercises the real code through the real vendor
 * middleware chain. What it does NOT prove is the production route PATH: that
 * is asserted here by using the same path, and would break visibly if the
 * production file moved.
 */
export { GET, POST } from "../../../../../../apps/api/src/api/vendor/shipping/variants/route"
