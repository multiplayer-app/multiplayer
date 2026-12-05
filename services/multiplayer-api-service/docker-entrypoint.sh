#!/bin/sh
set -e

# Apply pending MongoDB migrations before the API starts. migrations/migrate.js serializes
# concurrent replicas with a lease lock and exits non-zero on failure, so the API never
# starts on a partially migrated database.
#
# Set MIGRATE_ON_START=false when migrations run elsewhere, e.g. a pre-deploy Job using
# this image with: node /app/migrations/migrate.js
if [ "${MIGRATE_ON_START:-true}" != "false" ]; then
  node /app/migrations/migrate.js
fi

exec "$@"
