const { MetadataStorage } = require("@medusajs/framework/mikro-orm/core")

// Fail loudly and once, rather than twenty times and cryptically.
//
// Every database-backed spec creates a scratch database in beforeAll, so a
// missing or wrong credential surfaces as a wall of identical
// "password authentication failed" errors across unrelated suites. That looks
// like broken tests; it is a missing environment variable.
if (!process.env.DB_PASSWORD) {
  throw new Error(
    "DB_PASSWORD is not set.\n\n" +
      "The test suite creates scratch databases and needs a Postgres password.\n" +
      "It is not committed in .env.test on purpose — that file is tracked in git.\n\n" +
      "  DB_PASSWORD=$(cat ~/.mercur_dbpass) <your test command>\n"
  )
}

MetadataStorage.clear()