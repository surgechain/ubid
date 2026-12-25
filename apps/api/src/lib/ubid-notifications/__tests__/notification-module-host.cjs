/**
 * Boots the real `@medusajs/medusa/notification` module out of process and
 * hands it one batch of notifications.
 *
 * Out of process because the module loader resolves its providers with a
 * dynamic import, which Jest's VM refuses unless the runner is started with
 * --experimental-vm-modules. The alternative was a hand-written stand-in for
 * the module, which would have proved nothing about the module.
 *
 * argv: <clientUrl> <cwd> <channelsJson>   stdin: the notification payloads
 * stdout: one line beginning RESULT: followed by { ok, message }
 */

const { initModules } = require("@medusajs/test-utils")
const { logger } = require("@medusajs/framework/logger")

const [, , clientUrl, cwd, channelsJson] = process.argv

const read = () =>
  new Promise((resolve) => {
    let buffer = ""
    process.stdin.setEncoding("utf8")
    process.stdin.on("data", (chunk) => {
      buffer += chunk
    })
    process.stdin.on("end", () => resolve(buffer))
  })

const main = async () => {
  const payloads = JSON.parse((await read()) || "[]")
  let shutdown
  let result = { ok: true }
  try {
    const booted = await initModules({
      databaseConfig: { clientUrl },
      cwd,
      modulesConfig: {
        notification: {
          resolve: "@medusajs/medusa/notification",
          options: {
            providers: [
              {
                resolve: "@medusajs/medusa/notification-local",
                id: "local",
                options: { channels: JSON.parse(channelsJson) },
              },
            ],
          },
        },
      },
      injectedDependencies: { logger },
    })
    shutdown = booted.shutdown
    await booted.medusaApp.modules.notification.createNotifications(payloads)
  } catch (error) {
    result = { ok: false, message: error && error.message ? error.message : String(error) }
  } finally {
    if (shutdown) {
      await shutdown().catch(() => {})
    }
  }
  process.stdout.write(`\nRESULT:${JSON.stringify(result)}\n`)
  process.exit(0)
}

main()
