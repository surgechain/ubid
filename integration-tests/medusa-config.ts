import { loadEnv } from '@medusajs/framework/utils'
import { withMercur } from '@mercurjs/core'

loadEnv(process.env.NODE_ENV || 'development', process.cwd())

// Medusa resolves a provider `resolve` against its own module loader, and a
// path relative to this app root does not resolve from here. An absolute path
// computed from this file is unambiguous and survives being run from any cwd.
const path = require('path')
const UBID_FULFILLMENT = path.resolve(__dirname, '../apps/api/src/modules/ubid-fulfillment')

module.exports = withMercur({
  projectConfig: {
    databaseUrl: process.env.DATABASE_URL,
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
    seller_registration: true,
    // Core leaves RBAC dormant by default. Enable it for the suite so route
    // policy declarations are actually exercised — both that restricted roles
    // are refused and that the default roles can still reach their own screens.
    rbac: true
  },
  modules: [
    {
      resolve: '@mercurjs/core/modules/admin-ui',
      options: {
        appDir: '',
        path: '/dashboard',
        disable: true
      }
    },
    {
      resolve: '@mercurjs/core/modules/vendor-ui',
      options: {
        appDir: '',
        path: '/seller',
        disable: true
      }
    },
    {
      // F-34 · Mirror the production fulfillment providers so the suite
      // exercises the real registration, not a test-only arrangement. The
      // mock provider is gated by exactly the same two conditions production
      // uses — an env opt-in AND a non-production NODE_ENV — so this file
      // cannot become a way to reach a simulator from a production build.
      resolve: '@medusajs/medusa/fulfillment',
      options: {
        providers: [
          {
            resolve: '@medusajs/medusa/fulfillment-manual',
            id: 'manual',
          },
          ...(process.env.UBID_ENABLE_MOCK_CARRIER === 'true' &&
          process.env.NODE_ENV !== 'production'
            ? [
                {
                  resolve: UBID_FULFILLMENT,
                  id: 'mock-ph',
                  options: { carrier: 'mock_ph' },
                },
              ]
            : []),
          {
            resolve: UBID_FULFILLMENT,
            id: 'jt-ph',
            options: { carrier: 'jt_ph' },
          },
        ],
      },
    },
  ],
})
