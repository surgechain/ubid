import { loadEnv } from '@medusajs/framework/utils'
import { withMercur } from '@mercurjs/core'

loadEnv(process.env.NODE_ENV || 'development', process.cwd())

const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379'

module.exports = withMercur({
  projectConfig: {
    databaseUrl: process.env.DATABASE_URL,
    redisUrl: REDIS_URL,
    http: {
      storeCors: process.env.STORE_CORS!,
      adminCors: process.env.ADMIN_CORS!,
      vendorCors: process.env.VENDOR_CORS!,
      authCors: process.env.AUTH_CORS!,
      jwtSecret: process.env.JWT_SECRET || "supersecret",
      cookieSecret: process.env.COOKIE_SECRET || "supersecret",
    }
  },
  featureFlags: {
    seller_registration: true
  },
  modules: [
    {
      resolve: '@mercurjs/core/modules/admin-ui',
      options: {
        appDir: process.env.MERCUR_ADMIN_APP_DIR || '',
        path: '/dashboard'
      }
    },
    {
      resolve: '@mercurjs/core/modules/vendor-ui',
      options: {
        appDir: process.env.MERCUR_VENDOR_APP_DIR || '',
        path: '/seller'
      }
    },
    {
      resolve: '@medusajs/medusa/cache-redis',
      options: { redisUrl: REDIS_URL },
    },
    {
      resolve: '@medusajs/medusa/event-bus-redis',
      options: { redisUrl: REDIS_URL },
    },
    {
      resolve: '@medusajs/medusa/workflow-engine-redis',
      options: { redis: { url: REDIS_URL } },
    },
    {
      resolve: '@medusajs/medusa/locking',
      options: {
        providers: [
          {
            resolve: '@medusajs/medusa/locking-redis',
            id: 'locking-redis',
            is_default: true,
            options: { redisUrl: REDIS_URL },
          },
        ],
      },
    },
    {
      // F-34 · Carrier fulfillment providers.
      //
      // Registering a provider is NOT the same as enabling a carrier. Each
      // instance below fronts one uBid carrier id, and the carrier itself is
      // only reachable once its credentials are registered at runtime
      // (src/modules/ubid-fulfillment/bootstrap.ts). Without them every
      // operation raises CarrierNotConnected, so an unconfigured deployment
      // cannot quietly ship.
      //
      // The upstream `manual` provider stays registered: it is what the 111
      // existing orders were placed against, and removing it would strand them.
      resolve: '@medusajs/medusa/fulfillment',
      options: {
        providers: [
          {
            resolve: '@medusajs/medusa/fulfillment-manual',
            id: 'manual',
          },
          // The mock carrier's provider is not merely disabled in production —
          // it is ABSENT from the configuration. Two independent gates, matching
          // the runtime refusal in ubid-fulfillment/bootstrap.ts, so neither a
          // stray env var nor an edit here alone can put a simulator in front
          // of real buyers.
          ...(process.env.UBID_ENABLE_MOCK_CARRIER === 'true' &&
          process.env.NODE_ENV !== 'production'
            ? [
                {
                  resolve: './src/modules/ubid-fulfillment',
                  id: 'mock-ph',
                  options: { carrier: 'mock_ph' },
                },
              ]
            : []),
          {
            resolve: './src/modules/ubid-fulfillment',
            id: 'jt-ph',
            // ⛔ No adapter yet. The J&T Philippines API specification is
            // UNVERIFIED (ADR-010 §4) and will not be inferred from the
            // Indonesian documentation. This entry exists so the seam is
            // visible and inert, not so it can be used.
            options: { carrier: 'jt_ph' },
          },
        ],
      },
    },
    {
      // F-18 · Notification providers.
      //
      // Declaring the module at all is the first half of the fix: without this
      // entry `defineConfig` injects `local` on channel `{feed}` and nothing
      // else, which is what the live `notification_provider` table has held
      // since the database was created. `local` stays on `feed` so the admin
      // bell keeps reading the channel it already reads.
      //
      // The `email` channel is registered only when it can actually deliver.
      // With no credentials there is NO provider for `email`, so the module
      // raises NOT_FOUND and records a `failure` row — a loud refusal instead
      // of the framework default's silent success. The decision is mirrored,
      // and tested, in src/modules/ubid-notification/bootstrap.ts.
      resolve: '@medusajs/medusa/notification',
      options: {
        providers: [
          {
            resolve: '@medusajs/medusa/notification-local',
            id: 'local',
            options: {
              name: 'Local Notification Provider',
              channels: ['feed'],
            },
          },
          ...(process.env.UBID_ENABLE_EMAIL_NOTIFICATIONS === 'true' &&
          process.env.SENDGRID_API_KEY &&
          process.env.SENDGRID_FROM
            ? [
                {
                  resolve: '@medusajs/medusa/notification-sendgrid',
                  id: 'sendgrid',
                  options: {
                    channels: ['email'],
                    api_key: process.env.SENDGRID_API_KEY,
                    from: process.env.SENDGRID_FROM,
                  },
                },
              ]
            : // Development only, and never alongside real credentials: the
              // local provider logs and reports success, so it may not stand in
              // for email anywhere a real buyer could be reading. Two
              // independent gates, matching assertEmailNotFaked().
              process.env.UBID_ENABLE_LOCAL_EMAIL === 'true' &&
                process.env.NODE_ENV !== 'production'
              ? [
                  {
                    resolve: '@medusajs/medusa/notification-local',
                    id: 'local-email',
                    options: {
                      name: 'Local Email (development only)',
                      channels: ['email'],
                    },
                  },
                ]
              : []),
        ],
      },
    },
    {
      resolve: '@medusajs/medusa/file',
      options: {
        providers: [
          {
            resolve: '@medusajs/medusa/file-local',
            id: 'local',
            options: {
              // The local provider bakes this into every uploaded file URL.
              // It must be the publicly reachable origin in production, or
              // images resolve to localhost and render broken.
              backend_url: process.env.FILE_BACKEND_URL || 'http://localhost:9000/static',
            },
          },
        ],
      },
    },
  ],
})
