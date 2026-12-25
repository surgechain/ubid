import { headers } from 'next/headers';

/**
 * A site-wide notice that the catalogue contains simulated demo data.
 *
 * 🔑 Shown ONLY on the hosts named in UBID_SIMULATED_BANNER_HOSTS (default: the
 * raw IP). The public domain is deliberately untouched, so this cannot become a
 * banner on a production hostname by accident.
 *
 * ⛔ Inline styles, not Tailwind classes: the banner must still be legible if a
 * stylesheet fails to build or deploy — which is exactly the failure it would
 * otherwise be hiding.
 */

const HOSTS = (process.env.UBID_SIMULATED_BANNER_HOSTS ?? '155.117.40.122')
  .split(',')
  .map((h) => h.trim())
  .filter(Boolean);

export async function SimulatedBanner() {
  const h = await headers();
  const host = (h.get('x-forwarded-host') ?? h.get('host') ?? '').split(':')[0];

  if (!HOSTS.includes(host)) {
    return null;
  }

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="ubid-simulated-banner"
      style={{
        position: 'fixed',
        left: 0,
        right: 0,
        bottom: 0,
        zIndex: 2147483647,
        background: '#7f1d1d',
        color: '#ffffff',
        font: '600 13px/1.4 system-ui, sans-serif',
        letterSpacing: '0.02em',
        textAlign: 'center',
        padding: '8px 12px',
        pointerEvents: 'none'
      }}
    >
      SIMULATED DEMO: not real stock or prices
    </div>
  );
}
