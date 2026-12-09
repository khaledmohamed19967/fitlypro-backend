# Client Files API (Trainer)

Base path: `/api/v1/client-files`

All routes require:

- Header: `Authorization: Bearer <trainer JWT>`
- Role: `trainer`
- Trainer must own the `:clientId` client user.

Responses use the standard envelope:

```json
{
  "statusCode": 200,
  "success": true,
  "message": "Human-readable summary",
  "data": {}
}
```

Errors use:

```json
{
  "success": false,
  "statusCode": 404,
  "message": "File not found",
  "errors": []
}
```

Validation failures return `400` with `errors: [{ field, message, code? }]`.

---

## Implemented endpoints

| Method | Path | Purpose |
|--------|------|---------|
| `POST` | `/clients/:clientId/uploads` | Create staged upload intent |
| `POST` | `/clients/:clientId/uploads/:fileId/confirm` | Confirm staged upload / promote |
| `GET` | `/clients/:clientId/files` | List files in folder or client root |
| `GET` | `/clients/:clientId/files/:fileId/download-url` | Issue short-lived download URL |
| `PATCH` | `/clients/:clientId/files/:fileId` | Move file to folder or client root |
| `DELETE` | `/clients/:clientId/files/:fileId` | Delete an individual file |
| `GET` | `/clients/:clientId/folders` | List child folders |
| `POST` | `/clients/:clientId/folders` | Create folder |
| `PATCH` | `/clients/:clientId/folders/:folderId` | Rename / move folder |
| `DELETE` | `/clients/:clientId/folders/:folderId` | Delete folder subtree |

Internal storage keys, staging keys, promotion IDs, and deletion operation IDs are **never** returned.

---

## Upload flow (frontend contract)

### 1. Create intent — `POST /clients/:clientId/uploads`

**Body**

```json
{
  "fileName": "report.pdf",
  "mimeType": "application/pdf",
  "size": 1048576,
  "folderId": "674a0f2c8b9e1a2b3c4d5e6f"
}
```

- `folderId` optional; omit for client root.
- `size` must match bytes uploaded to R2.
- `mimeType` must match file extension (see supported types in `client-files.constants.js`).

**201 data**

```json
{
  "file": {
    "id": "674b…",
    "name": "report.pdf",
    "status": "pending",
    "folderId": "674a…",
    "mimeType": "application/pdf",
    "size": 1048576,
    "category": "pdf",
    "uploadExpiresAt": "2026-12-06T12:00:00.000Z"
  },
  "uploadUrl": "https://<r2-endpoint>/…",
  "requiredHeaders": {
    "Content-Type": "application/pdf",
    "If-None-Match": "*",
    "x-amz-meta-upload-attempt-id": "<uuid>"
  },
  "expiresIn": 300,
  "expiresAt": "2026-12-06T12:05:00.000Z"
}
```

### 2. Browser PUT to R2

PUT `uploadUrl` with **exact** `requiredHeaders` and body bytes. Do not strip signing headers.

### 3. Confirm — `POST /clients/:clientId/uploads/:fileId/confirm`

Empty JSON body `{}`.

**200 data**

```json
{
  "file": { "id": "674b…", "status": "uploaded", "…": "…" },
  "alreadyConfirmed": false
}
```

Idempotent: repeats return `alreadyConfirmed: true` when already `uploaded`.

### Expected failure states (confirm)

| HTTP | When | Frontend action |
|------|------|-----------------|
| `404` | File/folder removed | Drop UI row; refresh listing |
| `409` | Deletion claimed, folder deleting, name conflict, promotion fenced, ambiguous copy | Show retry/backoff; do not change `file.id` |
| `422` | Staged metadata mismatch | Mark failed; create new intent |
| `503` | Unknown promotion/deletion outcome | Retry confirm or DELETE folder continuation |

Never parse error text for storage internals; use `statusCode` and optional `errors[].code`.

---

## List files — `GET /clients/:clientId/files`

**Query**

| Param | Default | Notes |
|-------|---------|-------|
| `folderId` | `root` | `root` or 24-char folder id |
| `page` | `1` | |
| `limit` | `50` | max `100` |
| `status` | *(omit)* | When omitted: `pending` + `uploaded` + `failed`. When set: single status |

**Response headers**

- `Cache-Control: private, no-store` (prevents caching short-lived presigned preview URLs).

**200 data**

```json
{
  "files": [
    {
      "id": "…",
      "name": "progress.jpg",
      "originalName": "progress.jpg",
      "mimeType": "image/jpeg",
      "size": 102400,
      "category": "image",
      "status": "uploaded",
      "uploadState": "uploaded",
      "folderId": null,
      "createdAt": "2026-12-06T12:00:00.000Z",
      "updatedAt": "2026-12-06T12:01:00.000Z",
      "previewUrl": "https://<r2-endpoint>/…",
      "previewUrlExpiresAt": "2026-12-06T12:06:00.000Z"
    }
  ],
  "pagination": { "page": 1, "limit": 50, "total": 1, "pages": 1 }
}
```

Sort: `name` ascending, then `_id`. No search filter implemented.

**Listing preview URL rules (`previewUrl` & `previewUrlExpiresAt`)**

- Both `previewUrl` and `previewUrlExpiresAt` are always present on each item in `files`.
- Populated **only** when `category === "image"`, `status === "uploaded"`, the file has a valid trainer/client-scoped permanent `storageKey`, and R2 storage is configured.
- Returns `null` for both fields on `pending` / `failed` files, `pdf` / `document` files, files missing a valid scoped key, when R2 is unconfigured, or if signing a specific item fails.
- Expiration uses `CLIENT_FILES_UPLOAD_URL_EXPIRES_IN` (defaults to **300 seconds**, capped at **600 seconds**), matching `download-url`.
- Presigned URLs are generated ephemerally after pagination and are never stored in MongoDB or logged.
- **Frontend refresh responsibility**: check `previewUrlExpiresAt` (or handle expired `403` image loads) and refresh via `GET /clients/:clientId/files/:fileId/download-url` or by re-fetching the listing.
- `GET /clients/:clientId/files/:fileId/download-url` remains the authoritative `HeadObject`-verified endpoint for explicit file downloads, PDF/document previews, and expired URL refreshes.

**Derived `uploadState` field**

Each listing item includes `uploadState` (`"uploaded" | "failed" | "intent_open" | "confirming" | "expired"`) while keeping `status` unchanged:
- `uploaded`: `status === "uploaded"`.
- `failed`: `status === "failed"`.
- `confirming`: `status === "pending"` with an active/unresolved `PromotionOperation` or active confirmation claim (takes precedence over `uploadExpiresAt`).
- `intent_open`: `status === "pending"` with `uploadExpiresAt > now` (or conservative fallback when expiration timestamp is missing). Does not imply bytes are actively transferring.
- `expired`: `status === "pending"` with `uploadExpiresAt <= now` and no active/unresolved promotion or confirmation claim.

---

## List folders — `GET /clients/:clientId/folders`

**Query**: `parentId` (`root` default), `page`, `limit` — same pagination shape as files.

**200 data**

```json
{
  "folders": [
    {
      "_id": "674a0f2c8b9e1a2b3c4d5e6f",
      "trainer": "674a0f2c8b9e1a2b3c4d5e01",
      "client": "674a0f2c8b9e1a2b3c4d5e02",
      "name": "Photos",
      "parent": null,
      "deletionStatus": "active",
      "createdAt": "2026-12-06T12:00:00.000Z",
      "updatedAt": "2026-12-06T12:01:00.000Z",
      "fileCount": 3,
      "totalSize": 410624
    }
  ],
  "pagination": { "page": 1, "limit": 50, "total": 1, "pages": 1 }
}
```

**Folder aggregation rules (`fileCount` & `totalSize`)**

- Each returned folder includes `fileCount` (number of matching files) and `totalSize` (sum of their sizes in bytes); empty folders return `fileCount: 0` and `totalSize: 0`.
- Counts only **direct** child files inside each listed folder (`ClientFile.folder === folder._id`); nested subfolder files and root-level files (`folder: null`) are excluded.
- Includes only files with `status === "uploaded"` belonging to the authenticated trainer and requested `:clientId` (`pending` and `failed` files are excluded).
- Excludes files currently undergoing an active file deletion (`DeletionOperation` with `scopeType: "file", active: true`) or logically/metadata deleted.
- Computed via a single bounded MongoDB aggregation across the paginated folders without N+1 queries, R2 calls, preview URL generation, or exposing internal storage/operation metadata.

Only **active** folders are listed. Folders with `deletionStatus: deleting` are **hidden** from browse listings; retry in-flight deletion by repeating `DELETE` on the known `folderId` (do not rely on list to discover deleting folders). Listing children of a folder in `deleting` state returns `409`.

---

## Download — `GET /clients/:clientId/files/:fileId/download-url`

**200 data**

```json
{
  "fileId": "674b…",
  "downloadUrl": "https://<r2-endpoint>/…",
  "expiresIn": 300,
  "expiresAt": "2026-12-06T12:05:00.000Z"
}
```

- `404` if file logically deleted, folder deleting, or object tombstoned.
- `403` if client not owned by trainer.
- Presigned URL is not stored in MongoDB.

---

## Move file — `PATCH /clients/:clientId/files/:fileId`

Moves an existing file (`pending`, `failed`, or `uploaded`) owned by the authenticated trainer and client to another folder within the same client or back to client root (`folderId: null`).

**Body**

```json
{
  "folderId": "674a0f2c8b9e1a2b3c4d5e6f"
}
```

Use `"folderId": null` to move a nested file back to the client root. Moving to the file's current `folderId` is a safe `200` no-op.

**200 data**

```json
{
  "file": {
    "id": "674b…",
    "name": "progress.jpg",
    "originalName": "progress.jpg",
    "mimeType": "image/jpeg",
    "size": 102400,
    "category": "image",
    "status": "uploaded",
    "uploadState": "uploaded",
    "folderId": "674a0f2c8b9e1a2b3c4d5e6f",
    "createdAt": "2026-12-06T12:00:00.000Z",
    "updatedAt": "2026-12-08T12:00:00.000Z",
    "previewUrl": null,
    "previewUrlExpiresAt": null
  }
}
```

- **Metadata-only**: performs zero R2 calls, does not alter `storageKey`, `status`, or R2 object metadata, and does not generate signed preview URLs (`previewUrl` / `previewUrlExpiresAt` are `null`; refresh listing if thumbnail URLs are needed).
- **Errors**:
  - `400`: Invalid `clientId`, `fileId`, or `folderId` format, or missing/extra body fields.
  - `403`: Authenticated trainer does not own `:clientId`.
  - `404`: File or destination folder does not exist within this trainer/client scope.
  - `409`: Active file deletion, active/unresolved upload confirmation or promotion, source/destination folder (or ancestor) in `deleting` state, or duplicate `pending` filename in destination folder.
  - `503`: Transient MongoDB transaction failure.

---

## Delete file — `DELETE /clients/:clientId/files/:fileId`

Deletes a single file owned by the authenticated trainer and client, supporting root-level (`folderId: null`) and nested files across `uploaded`, `pending`, and `failed` states.

- **Tombstone-first metadata deletion**: All associated permanent R2 promotion destinations are fenced with persistent 0-byte `deletion-tombstone` objects and verified via `HeadObject` (and legacy ledger keys are deleted and `HeadObject`-verified `404`) before `ClientFile` metadata is removed. `LegacyUpload` and `UploadAttempt` audit/fencing records are retained.
- **200** when deletion completes:

```json
{
  "fileId": "674b…",
  "operationId": "<uuid>",
  "state": "completed",
  "complete": true,
  "continuationRequired": false,
  "processedItems": 1,
  "remainingItems": 0,
  "filesDeleted": 1,
  "objectsDeleted": 1
}
```

- **202** when `data.continuationRequired === true` (file has more permanent promotion destinations than `CLIENT_FILES_DELETION_BATCH_SIZE`) — repeat the exact same `DELETE /clients/:clientId/files/:fileId` request to resume the same operation.
- **Idempotency**: Repeating `DELETE` after a completed file deletion returns `200` with `complete: true` without recreating operations.
- **404**: File does not exist or client is not owned by the trainer (`403` for cross-trainer client access).
- **409**: Conflict with an active lease, parent/ancestor folder currently in `deleting` state, active legacy upload settling hold (`UPLOAD_URLS_ACTIVE`), unledgered/unresolved legacy key, or upload/promotion conflict.
- **503**: Transient storage verification or transaction failure; metadata is preserved and repeating `DELETE` resumes safely.
- **Listing & download behavior**: As soon as the deletion claim commits, `GET /clients/:clientId/files` excludes the file (and suppresses `previewUrl`), and `GET /clients/:clientId/files/:fileId/download-url` returns `404`.
- **Limitations**:
  - Previously issued `previewUrl` and `downloadUrl` tokens are not revoked at signature level and remain valid until `CLIENT_FILES_UPLOAD_URL_EXPIRES_IN` expires (though promoted/legacy objects become tombstoned or absent on R2 once fenced).
  - The provider-side delayed in-flight `CopyObject` vs. tombstone race on Cloudflare R2 (`cf-copy-destination-if-none-match`) remains unverified on a real R2 bucket and stays gated on the opt-in real-bucket concurrency test.

---

## Delete folder — `DELETE /clients/:clientId/folders/:folderId`

- **200** when complete.
- **202** when `data.continuationRequired === true` — repeat the same DELETE until `complete: true`.

Example partial response (`202`):

```json
{
  "operationId": "<uuid>",
  "state": "fencing",
  "complete": false,
  "continuationRequired": true,
  "remainingItems": 3,
  "foldersDeleted": 0,
  "filesDeleted": 0
}
```

---

## Future / not implemented

- Client (non-trainer) access.
- Full-text search on file names.
- Recursive subfolder aggregate counts in list responses.
- Background orphan object sweeper.
- Webhook notifications on upload completion.

---

## CORS (staging PUT)

See [CLOUDFLARE_R2.md](../storage/CLOUDFLARE_R2.md) for R2 bucket CORS aligned with staging PUT headers.