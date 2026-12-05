# MongoDB migrations

[migrate-mongo](https://github.com/seppevs/migrate-mongo) scripts in `scripts/`. Applied ones are
recorded in the `changelog` collection (matched by file name).

## When they run

Every time an API container starts, before the API process: the image entrypoint runs
`node /app/migrations/migrate.js` (skip with `MIGRATE_ON_START=false`). `migrate.js`:

- serializes concurrent replicas with a lease lock (`migrations_lock` collection); the others
  wait up to 10 minutes, then find nothing pending;
- exits non-zero on failure, so the API does not start on a partially migrated database.

Locally: `node migrations/migrate.js` (same lock). `npm run migrate:up` at the repo root runs
plain `migrate-mongo up` without it.
New migration: `npm run migrate:create <description>` (copies `scripts/sample-migration.js`,
which also keeps `scripts/` in git: without the directory the runner fails and the API cannot
start).

## Writing a migration

- **Raw driver only.** Use `db.collection(...)`, not `@multiplayer/models`: a migration must do
  the same thing when it is replayed on another database months later.
- **Backward compatible.** During a rolling deploy the previous API version keeps serving on the
  migrated database. Add/backfill first, remove/rename in a later release.
- **Safe to run twice.** A failed run (or a runner that lost its lock) starts the migration
  again from the beginning, and a database restored without `changelog` runs it again. Filter
  every write on the old shape so a second run matches nothing, e.g.
  `updateMany({ starred: { $exists: true } }, { $rename: { starred: 'starredItems' } })`.
  Never rewrite unconditionally (`updateMany({}, ...)`, `$merge` over a whole collection):
  replayed on current data, that overwrites it. This is what protects data; there is no runner
  check for it, so review every migration for "what if it runs twice".
- **Fast.** It blocks API startup. Large backfills belong in a one-off job, not here.

## Calling Stripe or other external APIs

Migrations can call external services: dependencies live in this folder's `package.json`
(`stripe` is pinned to the API's version). Unlike the old hand-run scripts, they fire
**unattended on the next deploy of every environment** where credentials are set, and `down`
cannot undo them.

- **Skip when not configured:** without `STRIPE_SECRET_KEY` (self-hosted without billing),
  return early and log it. The migration is still recorded as applied, so the skip is
  permanent for that database.
- **Idempotent:** check before create, and pass a deterministic idempotency key built from the
  migration and document id, e.g. `idempotencyKey: '<migration>:<workspace id>'`.
- **Resumable:** mark each processed document, and query only unprocessed ones.
- **No hardcoded Stripe IDs** (prices, products): environments differ. Read them from env/config.

## Retiring old migrations

`status`, `up` and `down` only look at files in `scripts/`; `changelog` entries without a file
are ignored. So retiring a migration means deleting its file, once:

1. it shipped in an earlier release, so every environment ran it at least once;
2. `npx migrate-mongo status` shows it applied in every live environment;
3. a fresh install does not need it: current models and seeds (`scripts/seed`) already produce
   its end state, because a new database never replays deleted migrations.

Leave its `changelog` entries in place: they are harmless and record what ran.
