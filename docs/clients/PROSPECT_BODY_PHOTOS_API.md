# Prospect Body Photos → Client Files (`Photos` Folder)

Supports four optional progress photo slots uploaded during public prospect registration (`front`, `back`, `leftSide`, `rightSide`), securely associated with `ClientRegistrationRequest`, and automatically promoted into private `ClientFile`s inside the client's `Photos` folder when the coach approves the request.

---

## Target Client Files Hierarchy

```text
Client Files
└── Photos
    ├── Front.jpg / Front.png           (photoType: "front")
    ├── Back.jpg / Back.png             (photoType: "back")
    ├── Left Side.jpg / Left Side.png   (photoType: "leftSide")
    └── Right Side.jpg / Right Side.png (photoType: "rightSide")
```

- Only slots uploaded and confirmed by the prospect are created as `ClientFile` records.
- `ClientFile.photoType` preserves `"front" | "back" | "leftSide" | "rightSide"` (plus legacy `"side"` on existing pre-split records) even if the file is later renamed.
- Permanent objects are written under `client-files/<trainerId>/<clientId>/<fileId>/<promotionId>` with conditional `cf-copy-destination-if-none-match: *`, making them 100% compatible with Client Files previews, download URLs, moves, and tombstone-first deletions.

---

## Endpoints

### 1. Create Body Photo Upload Intent (Public)

`POST /api/v1/client-prospect-invitations/:token/body-photo-upload-intents`

- Requires a valid, pending, unexpired prospect invitation `:token`.
- Request:
  ```json
  {
    "photoType": "leftSide",
    "fileName": "left-side-progress.jpg",
    "contentType": "image/jpeg",
    "size": 2457600
  }
  ```
- Constraints:
  - `photoType`: `"front" | "back" | "leftSide" | "rightSide"` (case-sensitive)
  - `contentType`: `"image/jpeg"` or `"image/png"` (matching filename extension)
  - `size`: integer `1 .. 10485760` (10 MiB max)
- Response (`201`):
  ```json
  {
    "uploadId": "<uuid>",
    "photoType": "leftSide",
    "uploadUrl": "https://<r2-endpoint>/...",
    "method": "PUT",
    "requiredHeaders": {
      "Content-Type": "image/jpeg",
      "If-None-Match": "*",
      "x-amz-meta-upload-attempt-id": "<uuid>"
    },
    "contentType": "image/jpeg",
    "maxSizeBytes": 10485760,
    "expiresIn": 300,
    "expiresAt": "2026-12-09T22:05:00.000Z"
  }
  ```
- R2 Bucket CORS: Uses `Content-Type`, `If-None-Match`, and `x-amz-meta-upload-attempt-id` — matching the existing R2 bucket CORS configuration in [CLOUDFLARE_R2.md](../storage/CLOUDFLARE_R2.md).

### 2. Confirm Body Photo Upload (Public)

`POST /api/v1/client-prospect-invitations/:token/body-photo-upload-intents/:uploadId/confirm`

- Verifies invitation validity, ownership (`upload.invitationId === invitation._id`), non-expiration, `HeadObject` metadata/content-type/content-length, and bounded `GetObject` (`bytes=0-15`) JPEG/PNG magic bytes.
- Supersedes any older `pending`/`confirmed` upload in the same `{ invitationId, photoType }` slot (marking the prior record `replaced` and deleting its staged R2 object).
- Response (`200`): `{ uploadId, photoType, status: "confirmed", contentType, size, confirmedAt, previewUrl, previewUrlExpiresAt }`.

### 3. Attach on Registration Submission (Public)

`POST /api/v1/client-prospect-invitations/:token/register`

Optional `bodyPhotoUploadIds` object:

```json
{
  "bodyPhotoUploadIds": {
    "front": "<uuid>",
    "back": "<uuid>",
    "leftSide": "<uuid>",
    "rightSide": "<uuid>"
  }
}
```

- Each slot is optional; passing `bodyPhotoUploadIds` omitted or `{}` preserves existing registration behavior.
- Atomically claims confirmed uploads (`confirmed -> attached`) bound to the created `ClientRegistrationRequest`; rolls back to `confirmed` if registration creation fails.

### 4. Coach Approval, Rejection & Legacy Compatibility

- **Approval (`POST /api/v1/client-registration-requests/:requestId/approve`)**:
  - Creates/recovers the client `User`, creates or reuses root folder `Photos`, copies verified staged objects conditionally to `client-files/<trainerId>/<clientId>/<fileId>/<promotionId>`, creates `ClientFile` records (`status: "uploaded"`, `photoType`), marks each photo `promoted`, and deletes the staged `prospect-body-photos/...` objects only after permanent persistence succeeds.
  - On partial failure (e.g. R2 or DB write error), returns `503` (`BODY_PHOTO_PROMOTION_RETRYABLE`) without falsely reporting success; retrying `approve` resumes idempotently without duplicating the `User`, `Photos` folder, or already-promoted files.
- **Rejection / Revocation**:
  - Marks unpromoted body photos `rejected` (permanently blocking promotion) and safely deletes staged `prospect-body-photos/...` objects (`cleanupAbandonedBodyPhotoUploads` handles retryable cleanup for `expired`, `replaced`, and `rejected` records).
- **Backward Compatibility (`side`)**:
  - New upload intents and new registrations reject legacy `photoType: "side"` (`400`) in favor of `leftSide` and `rightSide`.
  - Pre-existing `ClientRegistrationRequest`, `ProspectBodyPhotoUpload`, and `ClientFile` records containing `side` remain readable in registration details (`bodyPhotos.side`), safely promotable (`Side.jpg` / `Side.png`), cleanable on rejection/expiry, and previewable/deletable in Client Files without data loss.
