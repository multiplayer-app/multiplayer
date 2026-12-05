# MongoDB migrations

[migrate-mongo](https://github.com/seppevs/migrate-mongo) scripts in `scripts/`. Applied ones are
recorded in the `changelog` collection (matched by file name).

## When they run

Every time an API container starts, before the API process: the image entrypoint runs
`node /app/migrations/migrate.js` (skip with `MIGRATE_ON_START=false`). `migrate.js`:

- serializes concurrent replicas with a lease lock (`migrations_lock` collection); the others
  wait up to 10 minutes, then find nothing pending;
- refuses to run on a database that has data but an empty `changelog` (created or restored
  without migration history: replaying everything there is destructive);
- exits non-zero on failure, so the API does not start on a partially migrated database.

Locally: `node migrations/migrate.js` (same lock and guard). `npm run migrate:up` at the repo root
runs plain `migrate-mongo up` without them.
New migration: `npm run migrate:create <description>` (copies `scripts/sample-migration.js`).

## Writing a migration

- **Raw driver only.** Use `db.collection(...)`, not `@multiplayer/models`: a migration must do
  the same thing when it is replayed on another database months later.
- **Backward compatible.** During a rolling deploy the previous API version keeps serving on the
  migrated database. Add/backfill first, remove/rename in a later release.
- **Safe to re-run from the top.** A failed run (or a runner that lost its lock) starts the
  migration again from the beginning; it is only recorded once it completes.
- **Fast.** It blocks API startup. Large backfills belong in a one-off job, not here.

## Calling Stripe or other external APIs

Migrations can call external services (dependencies live in this folder's `package.json`;
Stripe: `lib/stripe.js`). Unlike the old hand-run scripts, they fire **unattended on the next
deploy of every environment** where credentials are set, and `down` cannot undo them.

- `getStripe()` returns `null` when Stripe is disabled (same rule as the API). Return early: the
  migration is still recorded as applied, so the skip is permanent for that database.
- **Idempotent:** check before create, and pass a deterministic idempotency key built from the
  migration and document id, e.g. `idempotencyKey: '<migration>:<workspace id>'`.
- **Resumable:** mark each processed document, and query only unprocessed ones.
- **No hardcoded Stripe IDs** (prices, products): environments differ. Read them from env/config.
