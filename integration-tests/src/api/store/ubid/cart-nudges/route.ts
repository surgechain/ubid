/**
 * Mounts uBid's real cart-nudge route into the integration harness.
 *
 * Same reason as the scarcity and prices shims beside it: the harness app root
 * is `integration-tests/`, so nothing under `apps/api/src/api` is scanned. The
 * PRODUCTION handler is re-exported unchanged, at the production path, so the
 * spec drives the real route through the real store middleware chain.
 */
export { GET } from "../../../../../../apps/api/src/api/store/ubid/cart-nudges/route"
