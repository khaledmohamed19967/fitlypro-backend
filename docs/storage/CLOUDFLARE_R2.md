# Cloudflare R2 Storage

The reusable private object-storage integration lives in `src/integrations/cloudflare-r2`. It uses the AWS SDK v3 S3-compatible API and is optional: the application can start without R2 credentials. Client Files upload-intent and confirmation endpoints use this integration; download endpoints are not part of the upload lifecycle.

## Environment

Set these variables in the server environment only:

| Variable | Description |
|---|---|
| `R2_ACCOUNT_ID` | Cloudflare account identifier. |
| `R2_ACCESS_KEY_ID` | R2 S3 API access key ID. |
| `R2_SECRET_ACCESS_KEY` | R2 S3 API secret access key. |
| `R2_BUCKET_NAME` | Private bucket used by the backend. |
| `R2_ENDPOINT` | Optional explicit endpoint; must be the HTTPS R2 endpoint for `R2_ACCOUNT_ID`. Defaults to `https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com`. |
| `R2_REGION` | Signing region; defaults to `auto`. |
| `R2_PRESIGNED_URL_EXPIRES_IN` | Default presigned URL lifetime in seconds; defaults to `900`. |
| `R2_PRESIGNED_URL_MAX_EXPIRES_IN` | Maximum permitted lifetime in seconds; defaults to `3600` and is capped at `604800`. |
| `CLIENT_FILES_MAX_UPLOAD_SIZE_BYTES` | Maximum declared file size accepted by the upload-intent API; defaults to `26214400` (25 MiB). |
| `CLIENT_FILES_UPLOAD_URL_EXPIRES_IN` | Client Files PUT URL lifetime in seconds; defaults to `300` and is capped at `600`. |
| `CLIENT_FILES_DELETION_BATCH_SIZE` | Maximum durable deletion items processed by one DELETE request; defaults to `10` and is capped at `50`. |

The R2 account ID, access key ID, secret access key, and bucket name are required before storage operations can run. Keep credentials in server-side environment configuration, including Vercel project environment settings; never use a `NEXT_PUBLIC_*` or other browser-exposed variable. Do not commit real values. No production environment variables were changed as part of this integration.

## Create and configure a bucket

1. In Cloudflare Dashboard, open **Storage & databases → R2 → Overview → Create bucket**, enter a bucket name, choose its location, and create it. Keep public access disabled; buckets are private by default and this integration does not configure public URLs or ACLs. See [Create new buckets](https://developers.cloudflare.com/r2/buckets/create-buckets/).
2. Create an R2 API token with **Object Read & Write** permissions scoped to that bucket. Copy the S3-compatible access key ID and secret access key into the backend environment. See [Cloudflare R2 API tokens](https://developers.cloudflare.com/r2/api/tokens/).
3. Configure bucket CORS for the browser origins that use presigned uploads. The application requires the browser to send the exact signed staging PUT headers. This example is documentation only: replace the placeholder origin with the exact frontend origin(s), then apply the policy separately in the Cloudflare dashboard or Wrangler. This repository change does not update the actual bucket policy.

```json
[
  {
    "AllowedOrigins": ["https://<your-frontend-origin>"],
    "AllowedMethods": ["PUT"],
    "AllowedHeaders": ["Content-Type", "If-None-Match", "x-amz-meta-upload-attempt-id"],
    "MaxAgeSeconds": 3600
  }
]
```

The current browser flow does not need to read response headers from R2, so this upload-only example intentionally omits `ExposeHeaders`. Add response headers only if a future browser flow reads them. Express `CORS_ORIGIN` does not configure R2 bucket CORS. Confirm the actual policy in Cloudflare; it is an operator action. See [Cloudflare R2 CORS configuration](https://developers.cloudflare.com/r2/buckets/cors/).

### CORS requirements (staging presigned PUT)

| Setting | Required value | Notes |
|---|---|---|
| **AllowedOrigins** | Exact browser origin(s) that perform uploads (for example `https://fitlyflow.com`, or `http://localhost:3000` for local UI) | Wildcards are discouraged for production; list each origin explicitly. |
| **AllowedMethods** | `PUT` | The staging flow uses presigned PUT only. |
| **AllowedHeaders** | `Content-Type`, `If-None-Match`, `x-amz-meta-upload-attempt-id` | Must match the headers bound by `generatePresignedStagingPutUrl` in `r2.storage.js`. |
| **ExposeHeaders** | *(optional — omit for current flow)* | Not required today because the browser does not read R2 response headers after PUT. |
| **MaxAgeSeconds** | Recommended `3600` or lower | Preflight cache duration; optional but typical. |

Apply this policy separately to the **application production bucket** and, if you run manual browser checks, to the dedicated architecture test bucket `fitlyflow-r2-architecture-test`. This repository does not modify bucket CORS automatically.

**Manual browser upload verification (operator, optional):** from a page served on an allowed origin, issue an upload intent via the backend API, PUT bytes to the presigned URL with the three signed headers unchanged, then confirm via backend `HeadObject`/confirmation. Success means HTTP 200 on the first PUT and HTTP 412 (or provider precondition failure) on an accidental replay with the same key.

## Real R2 architecture verification harness (opt-in)

Provider-level behavior for conditional staging PUT, `CopySourceIfMatch`, Cloudflare `cf-copy-destination-if-none-match`, tombstones, and sequential copy/tombstone ordering is validated by an **isolated harness** that never uses application `R2_*` variables or MongoDB.

Add these variables only to the repository Testing `.env` (gitignored):

| Variable | Description |
|---|---|
| `R2_TEST_ACCOUNT_ID` | Cloudflare account ID for the architecture test bucket. |
| `R2_TEST_ACCESS_KEY_ID` | S3 API access key scoped to `fitlyflow-r2-architecture-test`. |
| `R2_TEST_SECRET_ACCESS_KEY` | Matching secret key. |
| `R2_TEST_BUCKET_NAME` | Must be exactly `fitlyflow-r2-architecture-test`. |
| `R2_TEST_ENDPOINT` | `https://<R2_TEST_ACCOUNT_ID>.r2.cloudflarestorage.com` |
| `R2_TEST_REGION` | Must be `auto`. |
| `RUN_REAL_R2_TESTS` | Must be `true` to allow any real network request. |

Run (operator, not part of default CI):

```bash
RUN_REAL_R2_TESTS=true npm run test:r2-real
```

The harness loads `.env` explicitly, writes only under `integration-tests/architecture-amendment/<run-id>/`, tracks exact keys for cleanup, never deletes tombstones, and marks the **genuine delayed in-flight CopyObject vs tombstone race** as `NOT_VERIFIED` unless provider evidence exists. Mocked tests in `test:r2-storage` do not substitute for this harness.

## Supported service operations

Import from `src/integrations/cloudflare-r2`:

- `generatePresignedPutUrl({ key, contentType, expiresIn? })` returns the signed URL, expiry, and required `Content-Type` header.
- `generatePresignedGetUrl({ key, expiresIn? })` returns a private temporary download URL and expiry.
- `headObject({ key })` returns normalized object metadata and maps missing objects to a sanitized 404 `ApiError`.
- `deleteObject({ key })` deletes one object.
- `deleteObjects({ keys })` accepts 1–1,000 unique keys and returns `complete`, counts, and per-object outcomes. Callers must inspect `complete` and retry/reconcile failures; an R2-reported error is marked unconfirmed because the object may already have been deleted.
- `isR2Configured()` checks whether the server-side configuration is usable. `getR2Client()` lazily initializes and reuses the SDK client.

Object keys must be generated by trusted server-side code. This service validates key syntax but does not authorize a key’s trainer/client scope; future feature services must enforce that scope. Presigned URLs are bearer credentials: keep them short-lived, do not log them, and share them only with the intended browser session. The presigned PUT signs `Content-Type` but does not enforce `Content-Length` or a maximum upload size at R2. MIME declarations are metadata, not proof that bytes are safe; content inspection, size verification after upload, and malware scanning belong to the upload lifecycle.

## Client Files staging, promotion, and deletion architecture

This section records the approved architecture amendment. It is a design and rollout specification, not evidence that the concurrency test below has run. The R2 destination condition used by promotion is a Cloudflare Beta feature; production rollout remains gated on the required real-bucket tests and code/configuration audits.

### Object key and immutable attempt identity

Each upload attempt has a unique, immutable `uploadAttemptId` persisted in MongoDB. A staging key is unique to that attempt and uses only the staging lifecycle prefix, for example `client-file-staging/<trainerId>/<clientId>/<uploadAttemptId>`. A replacement upload always creates a new attempt ID and a new staging key. Staging keys are never reused.

Each promotion has its own unique, immutable `promotionOperationId` and destination key. A promotion retry creates a new operation ID and a new destination key; it never reuses an ambiguous destination. `ClientFile.storageKey` references only a destination whose metadata has been verified for the exact upload attempt, promotion operation, and file.

The durable UploadAttempt and PromotionOperation records retain all staging and destination keys, including superseded or ambiguous attempts, until reconciliation is complete. Deletion discovers keys by enumerating these durable records for the claimed file/subtree; it must not rely only on the current `ClientFile.storageKey`.

### Write-once staging PUT and confirmation

The presigned staging PUT must bind all required headers into the signature, and the browser must send them unchanged:

- `Content-Type`: the declared MIME type validated by the backend.
- `If-None-Match: *`: create only if the attempt key has no current object.
- `x-amz-meta-upload-attempt-id`: the exact immutable attempt ID stored in MongoDB.

Confirmation uses `HeadObject` and verifies that the staging object exists, its attempt metadata exactly matches the durable record, its Content-Type matches the declared MIME type, its actual Content-Length satisfies the configured size policy, and its key is within the expected trainer/client/attempt scope. The backend does not accept the object based on ETag alone. ETag is an opaque version validator for conditional copy, not a universal cryptographic content checksum.

Write-once PUT is intended to prevent replay from overwriting an existing staging object. If the first PUT succeeded but the browser lost its response, confirmation reconciles the existing object by its attempt metadata. A replay response of HTTP 412 may mean the first PUT already succeeded and must not automatically mark the attempt failed. If an upload must be replaced, issue a new attempt ID and key. A failed/ambiguous first attempt remains discoverable for reconciliation.

The storage integration's sequential probes have previously observed conditional PUT acceptance and replay rejection, and source ETag mismatch rejection. Those probes do not establish the delayed CopyObject/tombstone concurrency guarantee described below. Actual Content-Length is checked after upload; presigned PUT does not enforce a maximum size at the storage provider, so an oversized body can reach R2 before confirmation rejects it.

The AWS SDK v3 S3 command model exposes `IfNoneMatch` for `PutObjectCommand` and `CopySourceIfMatch` for `CopyObjectCommand`; the corresponding values must be present in the request that is signed/sent. Cloudflare's `cf-copy-destination-if-none-match` is provider-specific rather than a standard modeled CopyObject condition, so the integration must attach it to the actual signed CopyObject request on every code path. Prior sequential real-bucket probes observed the staging and source conditions described above, and observed sequential destination-condition rejection. The provider-specific destination condition remains Beta; those probes do not prove its behavior against an in-flight copy.

### Fenced promotion and recovery

For every promotion, including retries and recovery, CopyObject must include both:

- `CopySourceIfMatch` set to the ETag from the verified staging `HeadObject`.
- Cloudflare's `cf-copy-destination-if-none-match: *` destination condition.

The copied permanent object carries these exact metadata values from the durable records:

- `x-amz-meta-upload-attempt-id`
- `x-amz-meta-promotion-operation-id`
- `x-amz-meta-file-id`

After CopyObject, independently `HeadObject` the destination and verify all three metadata IDs plus expected type and size. Never accept an object merely because it exists at the destination. Only after that verification may a MongoDB transaction commit the promotion and set `ClientFile.storageKey` to the verified promotion key.

If `CopySourceIfMatch` fails (including a precondition failure), that promotion attempt fails and the mismatched source is not promoted. If the source is no longer the verified version, require a new upload attempt rather than silently accepting changed bytes. If CopyObject succeeds but the MongoDB transaction fails, recovery HEADs that exact destination and compares every expected ID before accepting or committing it. If a copy outcome is unknown, timeout, expired lease, or HEAD 404 does not prove the operation stopped. The operation and key remain durable and unresolved; fence the key with a verified tombstone before metadata can be removed, and use a new key for any retry.

ETag is treated only as an opaque source-version condition. It is not treated as a cryptographic hash or as proof of file safety.

### Durable state and transactional boundaries

The minimum durable records and state transitions are:

```text
UploadAttempt:
  issued -> staged_verified -> promotion_pending -> promoted
      |             |                 |
      +-> expired   +-> failed        +-> outcome_unknown -> reconciling
  Replacement upload = a new UploadAttempt with a new ID and staging key.

PromotionOperation:
  allocated -> copying -> destination_verified -> committed
                    |              |
                    |              +-> Mongo commit failed -> reconciling
                    +-> source_mismatch (terminal for this operation)
                    +-> outcome_unknown -> fencing/reconciling
  Each retry = a new PromotionOperation ID and destination key.

DeletionOperation:
  claimed -> enumerating_attempts_and_destinations -> fencing_destinations
          -> verifying_tombstones -> deleting_metadata -> complete
          \-> retry_required (retain claim/operation and metadata)
```

MongoDB transactions coordinate ownership, folder mutation/deletion claims, immutable operation records, and metadata state changes. R2 PUT, CopyObject, HEAD, and tombstone writes are external operations and cannot be included in those transactions. Leases coordinate workers but do not fence an already in-flight R2 request. A lease expiry never proves an R2 request stopped.

Confirmation and deletion must serialize through the existing durable MongoDB coordination so a deletion claim prevents a new confirmation commit. If confirmation has already initiated an external copy, deletion still enumerates that durable promotion operation and fences its destination before metadata removal. No MongoDB/R2 distributed atomicity is claimed.

### Bounded deletion requests

Folder deletion is synchronous and resumable, with a bounded number of durable object items processed per request. `CLIENT_FILES_DELETION_BATCH_SIZE` defaults to 5 and the server caps it at 10 to limit work inside the Vercel request window. An item is either a promotion destination requiring a tombstone, or a legacy permanent key requiring the existing exact-ledger/expiry checks and direct-delete confirmation. Progress is saved per item before and after its R2 operation. Staging objects are not deletion items and are not removed here.

If items remain, DELETE returns HTTP 202 with `complete: false`, `state: "fencing"`, `continuationRequired: true`, `processedItems` for this request, and cumulative `objectsDeleted` plus `remainingItems`; repeat the same authenticated DELETE request for the same client/folder to resume the existing operation. No new operation identity is created. A failed or ambiguous item returns a retryable error, remains durable, and must be reconciled by repeating DELETE. Folder/file metadata is removed only when every item is verified (`verified` promotion tombstone or `legacy_deleted` after HEAD confirms absence). Empty folders complete in one request. The work limit bounds R2 object work; subtree discovery, durable item enumeration, and final metadata transaction still scale with the subtree size and can require operational sizing.

### Application index safety and operator preflight

Application database connections explicitly use `autoIndex: false` and `autoCreate: false` before the application route/model graph loads. This prevents startup from installing schema indexes or collections. Testing scripts may call `Model.createIndexes()` explicitly on their guarded, isolated Testing database. The legacy backfill CLI also keeps automatic index/collection creation disabled.

Run the new comprehensive preflight only with an explicit target and matching database name:

```sh
node scripts/preflight-client-files-indexes.mjs --target=testing --confirm-db-name=<testing-database-name>
```

The preflight is read-only. It verifies collection presence and every declared Client Files index (including key order, uniqueness, partial filter, sparse/collation options and name), reports conflicting same-key indexes, and groups duplicates that would prevent declared unique indexes. This includes pending file-name duplicates in the trainer/client/folder scope. It does not create collections or indexes, repair records, or remove indexes. A non-ready report must be resolved by an operator-controlled change; do not infer that schema declarations mean indexes are installed.

Before write traffic is enabled, an operator must:

1. Pause Client Files mutations and drain in-flight folder deletions, confirmations, and promotions.
2. Inspect actual indexes and duplicate data for ClientFiles, ClientFolders, UploadAttempts, PromotionOperations, DeletionOperations, DeletionOperationItems, LegacyUploads, LegacyUploadBackfillRuns, and LegacyUploadBackfillFindings.
3. Resolve duplicate data without selecting an arbitrary winner. Pay special attention to duplicate non-null storage keys, pending names in the same trainer/client/folder, active operation scopes, and duplicate destination keys.
4. Confirm the ClientFile index is exactly the partial unique string-only `storageKey_string_unique` index. If a regular unique storage-key index exists, plan its replacement only after checking duplicate data and the impact on existing writes; multiple pending null keys depend on the partial index.
5. Install missing indexes through a separately approved operator migration using the current model declarations. Never use application startup, the backfill job, `syncIndexes()`, or this preflight to install them.
6. Rerun preflight, compare actual options, and verify Testing/Staging writes before resuming traffic.

This repository provides no Production index migration command. Production index inventory and installation are operator actions; this task does not inspect or alter Production indexes. Keep operations and tombstone records through code rollback, and never restore unconditional permanent-key upload issuance as a rollback.

There is no automatic index migration executor in this phase. Treat the read-only preflight as the default dry-run: it names missing/mismatched indexes and duplicate groups without changing MongoDB. For a separately approved migration, first save and review that report, pause writes and drain in-flight operations, resolve duplicates without choosing an arbitrary record, then explicitly run reviewed `createIndex` operations and rerun preflight. Never drop an existing conflicting index as part of an automated or startup action. In particular, replace a regular unique ClientFile `storageKey` index only after confirming the partial string-only index can be created and planning the brief period in which the old constraint is removed; verify exact index options before restoring writes.

### Tombstone fencing

Deletion writes a persistent zero-byte tombstone at every promotion destination. Each tombstone has:

- `x-amz-meta-object-type: deletion-tombstone`
- `x-amz-meta-deletion-operation-id`: the exact durable deletion operation ID.
- `x-amz-meta-promotion-operation-id`: the exact promotion operation ID whose destination is fenced.

The deletion flow verifies the marker using `HeadObject` and matches all marker metadata, zero-byte length, and destination key before treating that destination as fenced. Tombstone writes and verification are idempotent and retryable. A timeout or failed verification leaves the destination unresolved. MongoDB file/folder metadata remains if any relevant destination cannot be conclusively fenced.

Tombstones are persistent, are not listed or downloadable through Client Files APIs, and must never be exposed as client content. They must not match the staging lifecycle rule. Do not delete a tombstone or reuse its key while a delayed conditional copy could still commit. If tombstone creation succeeds but its MongoDB transaction fails, retain the deletion operation and metadata; retry by verifying/recreating the same operation's marker, then commit metadata removal only after all destinations verify.

### Promotion race and exact guarantee

The previously identified race is that a CopyObject request can remain in flight after the backend times out; a HEAD 404 and an expired lease do not establish that the copy cannot later commit. Promotion destination conditions and persistent tombstones are the approved mitigation, but the destination condition is a Cloudflare Beta feature and the in-flight ordering guarantee has not yet been verified. Do not claim MongoDB leases alone fence R2.

The desired provider behavior is:

- If the conditional copy commits first, deletion's unconditional tombstone write ultimately replaces the copied object and its marker is verified.
- If the tombstone commits first, the conditional copy fails with HTTP 412 and the verified tombstone remains.

Until the real concurrency test below succeeds, this is an intended design invariant, not a proven production guarantee. No code-side state machine can claim strict prevention of every late backend write without the provider honoring the destination condition under this race. Metadata removal is permitted only after marker verification, but the final late-write race remains an explicit rollout blocker until tested or equivalently established. Tombstones must remain in place indefinitely (or for a provider-backed, demonstrated upper bound) when an operation could still commit.

### Required real-R2 delayed-copy/tombstone concurrency test (not yet executed)

Run this only against the actual configured Cloudflare R2 test bucket, using unique keys under `integration-tests/architecture-amendment/concurrency/<unique-run-id>/`. Never use real client keys or data. The test is a rollout gate and has not been run as part of this documentation update.

1. Create a unique staging object with the conditional write-once PUT and a unique upload-attempt ID in `x-amz-meta-upload-attempt-id`.
2. HEAD the staging object and record (without treating as checksum) its ETag, Content-Type, size, and attempt metadata.
3. Start a real CopyObject to a unique destination with `CopySourceIfMatch` set to the verified ETag, `cf-copy-destination-if-none-match: *`, and unique upload-attempt, promotion-operation, and file metadata.
4. Deliberately hold/delay the actual copy request while it remains outstanding, then begin deletion and write a zero-byte tombstone to that same destination with the deletion-operation and promotion-operation marker metadata.
5. HEAD and verify the tombstone marker. Release/allow the still-outstanding copy to complete or return, then record its actual provider response.
6. HEAD the destination and verify its final state.

Expected safe outcomes: if copy commits first, the tombstone must ultimately replace the copied object; if tombstone commits first, the conditional copy must fail with HTTP 412. In either ordering, final HEAD must show the exact verified tombstone metadata, never the copied-file metadata/content. Record request ordering, responses, final HEAD metadata/length, and cleanup results. Cleanup may delete only objects under this unique test prefix and must be attempted in `finally`.

A mock delay is not a real concurrency test. If the SDK/test environment cannot reliably keep the actual R2 CopyObject in flight, document that limitation and use a controlled forwarding proxy or equivalent real-bucket harness that holds the actual request outstanding while tombstone creation occurs. Simply delaying the client response after the R2 operation has completed does not test the race. If no reliable method can expose that ordering, this gate remains unresolved; do not report it as passed.

### Cleanup and reconciliation lifecycle

Configure object lifecycle expiration only for `client-file-staging/`; it must not match permanent destinations, promotion keys, or tombstones. Lifecycle cleanup is a backstop for abandoned staging objects, not proof that a late upload cannot arrive after deletion. Promotion attempts use separate permanent destination keys and therefore require durable operation reconciliation and tombstone fencing; they must not be covered by the staging expiration rule.

Retain UploadAttempt, PromotionOperation, and DeletionOperation records until their outcomes are conclusively reconciled. A daily Vercel Hobby Cron may process bounded batches of unresolved records, but it is best-effort and is not an always-running worker or a timing guarantee. A missed/failed Cron leaves records unresolved for the next run or an authorized manual retry. Surface aged unresolved operations for operational attention, with attempt age, operation state, and sanitized failure category; never log presigned URLs or credentials. Manual retry must be idempotent, use the original durable IDs to verify existing objects, preserve tombstones, and allocate a new promotion ID/key for a new promotion attempt.

Legacy direct-to-permanent presigned PUT URLs require an explicit expiry and cleanup policy before rollout; they are outside the staging-prefix lifecycle rule.

### Evidence, limitations, and rollout gates

Previously completed sequential real-bucket probes observed: conditional staging PUT and replay rejection; rejection of a copy after the source ETag changed; successful copy with the verified current source ETag; sequential destination-condition rejection; and sequential tombstone fencing. These sequential probes do not verify an in-flight CopyObject racing tombstone creation.

Not yet verified: delayed in-flight CopyObject versus tombstone ordering; that every production promotion and recovery path applies the destination condition; that every tombstone path is durable, idempotent, and marker-verified; deployed Vercel production runtime/configuration; the actual lifecycle rule's exact prefix match; and production browser CORS for every signed header.

Production rollout remains blocked until all of these gates are satisfied:

1. The real-R2 delayed-copy/tombstone concurrency test succeeds, or a documented alternative establishes the same provider-level guarantee.
2. A code audit confirms every promotion and recovery path applies the destination condition.
3. A code audit confirms tombstones are durable, idempotent, and verified by exact marker metadata before metadata removal.
4. The R2 lifecycle rule is confirmed to match only `client-file-staging/`.
5. Browser CORS permits the exact signed staging PUT headers, including `Content-Type`, `If-None-Match`, and `x-amz-meta-upload-attempt-id`.
6. Legacy direct-to-permanent upload URLs have an explicit expiry and cleanup policy.
7. Staging write-once PUT and source fencing are verified against the deployed account/bucket configuration; ETag is used only as an opaque conditional version validator.

Do not treat an expired lease, request timeout, or HEAD 404 as proof that an R2 operation stopped. Do not describe eventual lifecycle/reconciliation cleanup as strict prevention of a late write.

Run the guarded MongoDB integration tests only against the designated Testing cluster:

```sh
npm run test:client-file-uploads
```

## Tests and optional connectivity check

The storage tests use a fake S3 client and do not need R2 credentials:

```sh
npm run test:r2-storage
# or
pnpm run test:r2-storage
```

With AWS CLI installed and the backend environment configured, this read-only command optionally checks bucket connectivity. It does not create, upload, or delete objects:

```sh
aws s3api head-bucket --bucket "$R2_BUCKET_NAME" --endpoint-url "${R2_ENDPOINT:-https://$R2_ACCOUNT_ID.r2.cloudflarestorage.com}" --region "${R2_REGION:-auto}"
```

## Legacy direct-upload ledger and backfill

Phase 2.3-A records historical direct-to-permanent object keys in MongoDB. A ledger entry preserves the exact key and scalar source identifiers after `ClientFile` or `ClientFolder` deletion. It stores no presigned URL, credentials, or public URL. Unknown upload expiry remains unknown. Ledger capture does not prove that an R2 object exists and does not make legacy unconditional PUT deletion strict; unresolved keys remain available for later manual/eventual reconciliation.

Backfill pages are read and represented inside one MongoDB transaction, together with the run checkpoint. The initial run uses a stable `_id` high-water mark; catch-up runs are separate runs with their own IDs and high-water marks. Findings use deterministic identities based on bucket identity, source document ID, finding code, and schema version. Run IDs are audit fields only. Duplicate source keys produce one unresolved key record and a durable finding for each source row; no source row supplies authoritative ownership.

### Operational requirements

- Pause Client Files deletion and confirm in-progress deletion work has drained before the initial backfill. Keep deletion paused through the final anti-join. Since the legacy route is still active in Phase 2.3-A, also pause and drain legacy issuance for the initial scan, or deploy durable live ledger capture first. Do not resume deletion after the initial scan while unrecorded legacy issuance can continue; keep it paused until live capture is deployed and a catch-up completes, or issuance is paused/drained and a final catch-up completes. A high-water scan cannot capture later uploads.
- Run catch-up manually after live legacy ledger capture is deployed and again after legacy URL issuance is disabled. Each catch-up receives a new run ID.
- Install unique indexes through a separate operator-controlled database deployment step. The backfill script never creates indexes. Its read-only preflight compares actual MongoDB index metadata to required unique index specifications, checks duplicate/malformed source keys and existing ledger conflicts, and write mode refuses when required ledger/run/finding indexes or consistency checks fail.
- Required new indexes are: unique `legacyUploadId`, unique exact `storageKey`, unique `sourceFileId` with the declared ObjectId partial filter, unique run ID, one active run per `jobKey` with the declared `state: running` partial filter, and unique finding ID. First run preflight to inspect live index metadata and duplicate data; install missing indexes through the separately approved operator step; then rerun preflight. The pre-existing ClientFile unique-key index is reported separately because the backfill must be able to represent historical duplicate source keys instead of selecting a winner.
- The operator index step must use the schema declarations in `src/modules/client-files/legacy-upload.model.js`, `legacy-upload-backfill-run.model.js`, and `legacy-upload-backfill-finding.model.js`; compare each live key pattern, `unique` flag, and partial filter to those declarations. The CLI sets Mongoose `autoIndex` and `autoCreate` off before importing models, so merely connecting for preflight cannot build missing production indexes or collections.
- Before write mode, operator commands should create/verify these declarations independently (after checking existing ledger data for conflicts):

```js
db.legacyuploads.createIndex({ legacyUploadId: 1 }, { unique: true, name: 'legacyUploadId_unique' })
db.legacyuploads.createIndex({ storageKey: 1 }, { unique: true, name: 'legacy_storageKey_unique' })
db.legacyuploads.createIndex({ sourceFileId: 1 }, { unique: true, partialFilterExpression: { sourceFileId: { $type: 'objectId' } }, name: 'legacy_sourceFileId_unique' })
db.legacyuploadbackfillruns.createIndex({ runId: 1 }, { unique: true, name: 'legacy_backfill_runId_unique' })
db.legacyuploadbackfillruns.createIndex({ jobKey: 1 }, { unique: true, partialFilterExpression: { state: 'running' }, name: 'legacy_backfill_one_active_job' })
db.legacyuploadbackfillfindings.createIndex({ findingId: 1 }, { unique: true, name: 'legacy_findingId_unique' })
```
- The operator must explicitly confirm the Testing or Production target. Production preflight is read-only. Production writes additionally require explicit write confirmation, the matching database name, deletion-pause/drained acknowledgements, and either active live ledger capture or paused/drained legacy issuance. The CLI disables Mongoose automatic collection/index creation before loading models; it only inspects installed indexes.

Commands:

```sh
npm run test:client-file-legacy-models
npm run test:client-file-legacy-backfill
node scripts/backfill-client-file-legacy-uploads.mjs --target=testing --preflight
```

Production index installation and backfill execution are operator-controlled deployment steps. Do not run the production command until the target, index specifications, deletion pause, and drained deletions have been independently verified. This phase does not list, read, write, or delete R2 objects.

