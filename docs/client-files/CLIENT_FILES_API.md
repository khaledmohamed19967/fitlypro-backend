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
| `status` | *(omit)* | When omitted: `pending` + `uploaded`. When set: single status |

**200 data**

```json
{
  "files": [ { "id": "…", "name": "…", "status": "uploaded", "folderId": null } ],
  "pagination": { "page": 1, "limit": 50, "total": 2, "pages": 1 }
}
```

Sort: `name` ascending, then `_id`. No search filter implemented.

---

## List folders — `GET /clients/:clientId/folders`

**Query**: `parentId` (`root` default), `page`, `limit` — same pagination shape as files.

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
- Per-folder file/folder aggregate counts in list responses.
- Background orphan object sweeper.
- Webhook notifications on upload completion.

---

## CORS (staging PUT)

See [CLOUDFLARE_R2.md](../storage/CLOUDFLARE_R2.md) for R2 bucket CORS aligned with staging PUT headers.