// In this file you can configure migrate-mongo
const path = require('path')
const { ConnectionString } = require('mongodb-connection-string-url')

const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://localhost:27017/multiplayer'

module.exports = {
  mongodb: {
    url: MONGODB_URI,

    // Must match @multiplayer/mongo (libs/multiplayer-mongo-lib/src/config.ts):
    // MONGODB_DB_NAME -> database in MONGODB_URI -> 'multiplayer'.
    // Without it the driver falls back to 'test' for a URI without a path,
    // and migrations silently run against a different database than the services.
    databaseName: process.env.MONGODB_DB_NAME
      || decodeURIComponent(new ConnectionString(MONGODB_URI).pathname.slice(1))
      || 'multiplayer',

    // useNewUrlParser was removed in MongoDB driver 7 (and has been a no-op since 4.x)
    options: {},
  },

  // Absolute, so the runner (migrate.js) works regardless of the process cwd.
  migrationsDir: path.join(__dirname, 'scripts'),

  // The mongodb collection where the applied changes are stored. Only edit this when really necessary.
  changelogCollectionName: 'changelog',

  // migrate-mongo's own lock is intentionally not configured (no lockCollectionName):
  // it is check-then-insert and races across concurrent starters. migrate.js holds an
  // atomic lease lock around `up` instead.

  // The file extension to create migrations and search for in migration dir
  migrationFileExtension: '.js',

  // Enable the algorithm to create a checksum of the file contents and use that in the comparison to determin
  // if the file should be run.  Requires that scripts are coded to be run multiple times.
  useFileHash: false,

  moduleSystem: 'commonjs',
}
