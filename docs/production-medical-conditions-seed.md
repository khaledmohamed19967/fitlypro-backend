# Production medical conditions seed

`scripts/seed-production-medical-conditions.mjs` inserts only the missing
`medical_condition` entries from
[`health-reference.seed-data.js`](../src/modules/health-reference/health-reference.seed-data.js)
into the Production `healthreferenceoptions` collection.

It reads `APP_DB_URL` from `.env.production` and accepts only the designated
Production cluster and its current `test` database. The Development and Testing
seed in `scripts/seed-health-reference-options.mjs` is unchanged.

## Dry run

```sh
node scripts/seed-production-medical-conditions.mjs --target=production --confirm-cluster=fitlyprocluster --confirm-db-name=test
```

Dry run is the default and performs no writes. It exits with code 2 when it
finds a blocking issue. Run it immediately before any write and confirm that
`catalogDigest` is `97dc8d8cb277` and `blockingIssues` is empty.

## Write without a backup

Run this only after explicit approval:

```sh
node scripts/seed-production-medical-conditions.mjs --target=production --confirm-cluster=fitlyprocluster --confirm-db-name=test --execute --confirm-production-write --confirm-no-backup
```

All three write flags are required. The script refuses to write unless the
catalog digest is exactly `97dc8d8cb277`.

The write uses `$setOnInsert` upserts on `(category, code)` inside one
transaction with majority write concern. It rolls back if any existing document
changes or the inserted count does not match the plan. Running it again inserts
nothing once all records exist.

## No-backup risk

`--confirm-no-backup` records that the operator accepts writing without a
backup taken for this change.

- The transaction protects only against failures detected before commit.
- After commit, the new records remain in Production. This script cannot remove
  them, so undoing them would require a separate manual deletion.
- Once clients or registration requests reference the new records, removing
  them would leave broken references.
- The database user has broad permissions. The insert-only scope is enforced by
  this script, not by database access controls.

## After writing

Confirm that `GET /api/v1/health-reference-options?category=medical_condition`
returns 15 options on Production. If the write command exits with an error,
rerun the dry run before trying again.
