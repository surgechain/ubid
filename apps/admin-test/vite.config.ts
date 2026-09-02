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
      backendUrl: process.env.MERCUR_BACKEND_URL ?? "https://ubid.surgechain.io",
    }),
  ],
})
