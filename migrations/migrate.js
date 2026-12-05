#!/usr/bin/env node
// Applies pending migrate-mongo migrations, safe to start from every replica at once.
//
// - One runner at a time: an atomic lease lock (single document, fixed _id, acquired by an
//   upsert filtered on an expired lease). Others wait, then find nothing pending.
// - The lease is renewed while migrating and expires on its own if the holder dies
//   (SIGKILL, OOM, node loss), so a crashed runner never blocks later deploys for long.
//
// There is deliberately no "empty changelog" check: existing databases have no changelog
// entries for migrations retired from scripts/, so every pending migration is one they have
// not run. What protects data instead is that each migration is safe to run twice
// (see README.md).
//
// Exit code is non-zero on any failure, so a container entrypoint never starts the app on a
// partially migrated database.

const os = require('os')
const crypto = require('crypto')
const migrateMongoConfig = require('./migrate-mongo-config')

const LOCK_COLLECTION = 'migrations_lock'
const LOCK_ID = 'migrate-mongo'
const LEASE_MS = Number(process.env.MIGRATE_LOCK_LEASE_MS || 60_000)
const WAIT_TIMEOUT_MS = Number(process.env.MIGRATE_LOCK_WAIT_TIMEOUT_MS || 10 * 60_000)
const POLL_MS = Number(process.env.MIGRATE_LOCK_POLL_MS || 2_000)

const owner = `${os.hostname()}:${process.pid}:${crypto.randomUUID()}`

const log = (msg, extra) => console.log(
  `[migrate] ${msg}${extra === undefined ? '' : ` ${JSON.stringify(extra)}`}`,
)

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const tryAcquire = async (locks) => {
  const now = new Date()

  try {
    await locks.updateOne(
      { _id: LOCK_ID, expiresAt: { $lt: now } },
      { $set: { owner, acquiredAt: now, expiresAt: new Date(now.getTime() + LEASE_MS) } },
      { upsert: true },
    )
    return true
  } catch (err) {
    // The lock document exists with a live lease: the upsert's insert hits the _id index.
    if (err.code === 11000) return false
    throw err
  }
}

const acquire = async (locks) => {
  const deadline = Date.now() + WAIT_TIMEOUT_MS
  let announced = false

  while (!(await tryAcquire(locks))) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out after ${WAIT_TIMEOUT_MS}ms waiting for the migrations lock`)
    }
    if (!announced) {
      const holder = await locks.findOne({ _id: LOCK_ID })
      log('Waiting for migrations lock', { holder: holder?.owner, expiresAt: holder?.expiresAt })
      announced = true
    }
    await sleep(POLL_MS)
  }
}

// Renews the lease while migrations run. If the lease cannot be kept (lost to another runner
// after a stall, or no successful renewal before it expires), exit: continuing would mean two
// runners migrating at once.
const keepLease = (locks) => {
  let lastRenewed = Date.now()

  const timer = setInterval(async () => {
    try {
      const { matchedCount } = await locks.updateOne(
        { _id: LOCK_ID, owner },
        { $set: { expiresAt: new Date(Date.now() + LEASE_MS) } },
      )
      if (matchedCount === 0) {
        log('Lost the migrations lock to another runner; aborting')
        process.exit(1)
      }
      lastRenewed = Date.now()
    } catch (err) {
      log('Failed to renew the migrations lock', { error: err.message })
      if (Date.now() - lastRenewed >= LEASE_MS) {
        log('Migrations lock lease expired without renewal; aborting')
        process.exit(1)
      }
    }
  }, Math.max(1_000, Math.floor(LEASE_MS / 3)))

  timer.unref()
  return () => clearInterval(timer)
}

const main = async () => {
  const { config, database, status, up } = await import('migrate-mongo')
  config.set(migrateMongoConfig)

  const { db, client } = await database.connect()
  const locks = db.collection(LOCK_COLLECTION)
  let locked = false
  let stopLease = () => {}

  try {
    log('Connected', { db: db.databaseName })

    await acquire(locks)
    locked = true
    stopLease = keepLease(locks)

    const pending = (await status(db))
      .filter(item => item.appliedAt === 'PENDING')
      .map(item => item.fileName)

    if (!pending.length) {
      log('Database is up to date')
      return
    }

    log('Applying migrations', { pending })
    const migrated = await up(db, client)
    log('Applied migrations', { migrated })
  } finally {
    stopLease()
    if (locked) {
      await locks.deleteOne({ _id: LOCK_ID, owner }).catch(err => {
        log('Failed to release the migrations lock; it expires on its own', { error: err.message })
      })
    }
    await client.close()
  }
}

main().catch(err => {
  log('Migration failed', { error: err.message, migrated: err.migrated })
  process.exit(1)
})
