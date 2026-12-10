# Client Profile Avatar Uploads (R2 Direct Upload)

Supports two strictly isolated workflows using the existing private Cloudflare R2 bucket and AWS SDK integration (`src/integrations/cloudflare-r2/r2.storage.js`):

1. **Trainer creates client (`trainer_client_create`)** — authenticated trainer (`POST /api/v1/clients`).
2. **Public prospect registration (`prospect_registration`)** — invitation-scoped (`POST /api/v1/client-prospect-invitations/:token/register`).

---

## Security & Storage Invariants

- **Canonical persistence**: `User.avatarKey` (and `ClientRegistrationRequest.avatarKey` while awaiting coach approval) stores only the private R2 object key (`select: false`, stripped from JSON). Signed URLs are never persisted in MongoDB.
- **Private object keys**: Always server-generated via UUID:
  - Trainer: `profile-avatars/trainer/<trainerId>/<uploadId>.<jpg|png>`
  - Prospect: `profile-avatars/prospect/<invitationId>/<uploadId>.<jpg|png>`
- **Format & size policy**: JPEG (`image/jpeg`) and PNG (`image/png`) only; max `5 MB` (`5242880` bytes).
- **Content verification on confirm**: Verifies `HeadObject` (`key`, `x-amz-meta-upload-attempt-id`, `Content-Type`, `Content-Length`) **and** bounded `GetObject` range (`bytes=0-15`) magic-byte header validation (`FF D8 FF` for JPEG; `89 50 4E 47 0D 0A 1A 0A` for PNG).
- **Required PUT headers**: Signs `Content-Type`, `If-None-Match: *`, and `x-amz-meta-upload-attempt-id` — matching the existing R2 bucket CORS `AllowedHeaders` documented in [CLOUDFLARE_R2.md](../storage/CLOUDFLARE_R2.md).
- **Single-use atomic consumption**: `AvatarUpload` follows `pending -> confirmed -> consumed` (or `expired`). Consumption uses an atomic conditional `findOneAndUpdate` and rolls back to `confirmed` if downstream creation fails.
- **Public URLs**: Profile, client list, client summary, and registration inbox endpoints attach ephemeral short-lived `avatar` / `avatarUrl` + `avatarUrlExpiresAt` GET URLs (falling back to `null` when R2 is unconfigured).

---

## Endpoints

### 1. Trainer Upload Intent
`POST /api/v1/clients/avatar-upload-intents` *(Trainer JWT required)*

Request:
```json
{
  "fileName": "client-avatar.jpg",
  "contentType": "image/jpeg",
  "size": 123456
}
```

Response (`201`):
```json
{
  "statusCode": 201,
  "success": true,
  "message": "Avatar upload intent created successfully",
  "data": {
    "uploadId": "<uuid>",
    "uploadUrl": "https://<r2-endpoint>/...",
    "method": "PUT",
    "requiredHeaders": {
      "Content-Type": "image/jpeg",
      "If-None-Match": "*",
      "x-amz-meta-upload-attempt-id": "<uuid>"
    },
    "contentType": "image/jpeg",
    "maxSizeBytes": 5242880,
    "expiresIn": 300,
    "expiresAt": "2026-12-09T20:05:00.000Z"
  }
}
```

### 2. Trainer Confirm Upload
`POST /api/v1/clients/avatar-upload-intents/:uploadId/confirm` *(Trainer JWT required)*

Response (`200`): `{ uploadId, status: "confirmed", contentType, size, confirmedAt, previewUrl, previewUrlExpiresAt }`

### 3. Prospect Upload Intent
`POST /api/v1/client-prospect-invitations/:token/avatar-upload-intents` *(Public; valid pending unexpired `:token` required)*

Same request & `201` response contract as the trainer upload intent.

### 4. Prospect Confirm Upload
`POST /api/v1/client-prospect-invitations/:token/avatar-upload-intents/:uploadId/confirm` *(Public; valid pending unexpired `:token` required)*

Same `200` response contract as the trainer confirm endpoint.

### 5. Attach on Create / Update / Registration
- `POST /api/v1/clients`: optional `avatarUploadId` (UUID of a `confirmed` upload owned by `req.user.id` with scope `trainer_client_create`).
- `PUT /api/v1/clients/:id`: optional `avatarUploadId` (UUID of a `confirmed` upload owned by `req.user.id` with scope `trainer_client_create`). Omitting `avatarUploadId` or passing `null` preserves the client's existing `avatarKey`.
- `POST /api/v1/client-prospect-invitations/:token/register`: optional `avatarUploadId` (UUID of a `confirmed` upload scoped to the same invitation with scope `prospect_registration`). When the coach later approves `ClientRegistrationRequest`, `avatarKey` is copied to the created client `User`.

---

## Abandoned Uploads

`AvatarUpload` indexes `{ status: 1, expiresAt: 1 }` and `{ status, consumeExpiresAt }` so unconfirmed expired intents (`pending` past `expiresAt`) and abandoned `confirmed` uploads can be swept safely without interfering with active users.
