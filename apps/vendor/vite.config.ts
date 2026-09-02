import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const { mercurDashboardPlugin } = require("@mercurjs/dashboard-sdk/vite")

export default defineConfig({
  plugins: [
    react(),
    mercurDashboardPlugin({
      medusaConfigPath: "../api/medusa-config.ts",
      // An empty backendUrl leaves the dashboard client constructing new URL("")
    // which throws "Failed to construct 'URL': Invalid URL" and makes Seller
    // Center login impossible. The panel is served from the same origin as the
    // API, so name it explicitly.
    backendUrl: process.env.MERCUR_BACKEND_URL ?? "https://ubid.surgechain.io",
    }),
  ],
})
