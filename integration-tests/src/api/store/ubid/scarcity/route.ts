/**
 * Mounts uBid's real scarcity route into the integration harness.
 *
 * The harness's app root is `integration-tests/`, so Medusa scans
 * `integration-tests/src/api` and never sees `apps/api/src/api`. Without this
 * shim the route is unreachable under test and the only thing a spec could
 * prove is the library it calls — which is exactly how a query that was wrong
 * against the live schema passed its own unit tests and shipped dead.
 *
 * This re-exports the PRODUCTION handler unchanged. What it does NOT prove is
 * the production route PATH: that is asserted by using the same path here, and
 * would break visibly if the production file moved.
 */
export { GET } from "../../../../../../apps/api/src/api/store/ubid/scarcity/route"
