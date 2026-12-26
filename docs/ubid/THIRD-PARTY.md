# Third-party code in uBid

Everything added here must be MIT, Apache-2.0 or BSD, pinned to an exact
version, and checked for install scripts and anything that calls out over the
network. Record the evidence, not the intention.

## spin-wheel 5.0.2

| | |
|---|---|
| Purpose | Draws and turns the demo preview wheel's face. Loaded only inside the popup, via a dynamic `import()`. |
| Source | https://github.com/CrazyTim/spin-wheel (351★ at the time of writing, last pushed 2025-07-17) |
| Licence | **MIT** — in `package.json` and in the repository's `LICENSE` |
| Version | **5.0.2**, pinned exactly in `apps/storefront/package.json` (`"spin-wheel": "5.0.2"`, no caret) |
| Tarball sha256 | `bc9f86bac77474bb10ff1bfeabb17627fc1b0299d15d27c3ef64e9ecfaebbabe` (`spin-wheel-5.0.2.tgz` from registry.npmjs.org, 2026-12-26) |
| Lockfile integrity | `sha512-H8C4ygjzKD8DbnaWelwvU/mB5qTVp5p9A9FGTQJqYKA1OJVs837L1f5M0g1jHhjw5U2WBY+V0Qksx8muXZ8qzA==` |
| Runtime dependencies | **None** |
| Install scripts | **None** in the package itself — no `install`, `preinstall` or `postinstall`. |
| Size | 28 KB unminified ESM (`dist/spin-wheel-esm.js`); the whole tarball unpacks to ~807 KB, almost all of it examples and test assets that are never bundled. |
| Network / telemetry | **None.** `apps/storefront/src/components/ubid-demo/DemoWheel/__tests__/demo-wheel.unit.spec.ts` scans the installed package's `src/` and `dist/` on every test run for `fetch`, `XMLHttpRequest`, `sendBeacon`, `WebSocket`, `EventSource`, `importScripts` and any `http(s)://` URL outside comments, and fails if one appears. It also asserts the package is actually installed, so the scan cannot pass by finding nothing. |

### ⚠️ One thing to know: the optional native `canvas` dependency

`spin-wheel` declares `optionalDependencies: { "canvas": "^2.11.2" }` — the
native node-canvas binding, which *does* have an install script
(`@mapbox/node-pre-gyp`, which downloads prebuilt binaries). It is there for
rendering in Node, which uBid never does.

- It is **not installed** on this host: there is no `node_modules/canvas`.
- Bun runs no `postinstall` script unless the package is listed in
  `trustedDependencies`, and this repo declares none. So even if it were pulled
  in, its install script would not have run.
- It **is** in `bun.lock`'s dependency graph as an optional entry, so a
  different installer (npm, for instance) on another machine could resolve,
  download and build it.

If that ever matters, vendor `dist/spin-wheel-esm.js` into the repo and drop the
dependency — it is one file with no imports.

### Why no 3D wheel library

There is no maintained, packaged 3D prize wheel with a caller-chosen landing
slice under any licence. The 3D look is CSS `perspective` + `rotateX` over this
engine's flat canvas. A real-geometry version is noted as an option in
`FIX_BEFORE_LAUNCH.md`.
