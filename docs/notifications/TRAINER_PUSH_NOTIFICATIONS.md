# Trainer push notifications

Backend-only Firebase Cloud Messaging for trainers.

## Environment

- `FIREBASE_SERVICE_ACCOUNT_JSON` — service account JSON as one line. Server only.
- `FCM_TOKEN_ENCRYPTION_KEY` — standard Base64 of exactly 32 bytes. Keep it stable. Generate with `node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64'))"`.
- `CRON_SECRET` — canonical secret for the scheduler endpoint. Vercel Cron sends `Authorization: Bearer <CRON_SECRET>`.
- `NOTIFICATION_CRON_SECRET` — legacy alias only. If set, it must match `CRON_SECRET`. A missing `CRON_SECRET` or a conflicting legacy value disables the endpoint with HTTP 503.
- `CLIENT_PUSH_DELIVERY_ENABLED` — must stay `false` until the Client PWA exists. Absent means false.
- `NOTIFICATION_OUTBOX_BATCH_SIZE` — optional drain batch size. Default 25.
- `NOTIFICATION_OUTBOX_DRAIN_BUDGET_MS` — optional worker time budget. Default 40000. Values above 40000 are capped.

Do not commit these values. The app does not generate a replacement encryption key.

Firebase Admin 14.7.0 requires Node.js 22 or newer. `package.json` declares `"engines": { "node": ">=22" }`. Set the Vercel project Node.js Version to 22.x or 24.x. The local runtime used for this work is Node 24.

## Device API

All device routes require the existing Bearer JWT. A user can manage only their own devices. Responses never include raw or encrypted tokens.

- `POST /api/v1/notifications/devices` body `{ "token": "...", "platform": "web" }`
- `DELETE /api/v1/notifications/devices` body `{ "token": "..." }`
- `GET /api/v1/notifications/devices` returns `id`, `platform`, `createdAt`, `lastUsedAt`

One FCM token has one current owner. Registering the same token on another account moves that record.

## Payload

Delivery is data-only:

```json
{
  "type": "subscription_expires_today",
  "title": "Subscription expires today",
  "body": "A client package expires today.",
  "clickAction": "/trainer/clients",
  "clientId": "..."
}
```

`clickAction` must be a same-origin path starting with `/`.

Types:

- `registration_submitted`
- `subscription_expiring_soon` — 1 to 7 UTC days remaining. This is not part of dashboard `needsAttention`.
- `subscription_expires_today`
- `subscription_expired` — 1 to 7 UTC days ago

## Scheduler

Vercel Cron calls `GET /api/v1/internal/notifications/run` daily at 08:00 UTC. The request must send `Authorization: Bearer <CRON_SECRET>`. Missing credentials return 401. A missing or conflicting secret configuration returns 503.

Manual run: `npm run jobs:notifications`. Local CLI execution does not use the HTTP cron secret.

The job recovers missing registration outbox events, then processes due scheduled subscription notifications when it holds the MongoDB lock, then drains eligible outbox rows. The worker budget defaults to 40 seconds and cannot exceed 40 seconds, leaving time inside the 60-second Vercel `maxDuration` for the last delivery, lock release, and the HTTP response.

Each stage has a reserved share of that budget: recovery 25%, due subscription jobs 30%, and outbox drain 45%. Recovery cannot consume the due-job or drain reserve. Unused time from an earlier stage is available to later stages. Drain always runs, including when recovery or due-job processing pauses.

Subscription notifications are created from the `ClientSubscription` lifecycle. Creating a finite active subscription writes one pending job for each eligible UTC day: 1–7 days before the stored end date, the end date itself, and 1–7 days after it. Ongoing subscriptions create no jobs. Jobs store `subscriptionId`, `clientId`, `trainerId`, type, `scheduledAt` at UTC midnight, `scheduledUtcDate`, and `expectedEndDate`. Future jobs are not written to the outbox at creation time.

A duration update cancels pending or failed jobs that no longer match the new end date and inserts the missing jobs. Completed jobs stay completed. Cancellation, completion of an expired active row, and client deactivation cancel pending and failed jobs. Reactivation resynchronizes the still-active subscription. The existing seven-day edit window remains the only duration-change rule.

The due-job worker claims only `pending` or retryable `failed` jobs whose `scheduledAt` and `nextRetryAt` are due, plus `processing` jobs older than 5 minutes. Claiming is atomic and records `claimOwner`. Before enqueue, the worker reloads the subscription, confirms it is still active, confirms the client is active and still owned by the subscription trainer, confirms the stored end date still matches `expectedEndDate`, and reclassifies the scheduled UTC date with the existing subscription windows. Obsolete jobs are cancelled. A successful outbox insert, or confirmation that the outbox row already exists, marks the scheduled job completed. An enqueue failure leaves the job `failed` and retryable. Scheduled-job retry covers failure to create the outbox row. Outbox retry covers later FCM delivery of a row that already exists.

Outbox keys for new subscription events are `subscription:<subscriptionId>:<type>:<utcDate>`. A legacy `subscription:<clientId>:<type>:<utcDate>` row for the same client, type, and date blocks a second insert.

Vercel Hobby cron remains daily at 08:00 UTC. The current plan is not assumed to support a one-minute schedule. Operators can run `npm run jobs:notifications` more often. Function duration stays at the existing 40-second worker cap and 60-second `maxDuration`.

Repair is separate from due-job processing. After due jobs finish and time remains before the drain reserve, a bounded `_id` cursor walks active `ClientSubscription` rows and resynchronizes only missing or inconsistent schedules. A second bounded cursor inspects pending or failed jobs and cancels those whose subscription is gone or no longer active. Repair does not recreate a consistent schedule and does not scan the client user roster. Failed lifecycle scheduling is recovered by this repair, by retrying the original API call, or by inspecting `notificationscheduledsubscriptions` for `failed` rows and `lastError`.

Registration recovery advances its cursor only after a successful enqueue or after confirming the existing `registration_submitted:<requestId>` row. An enqueue failure pauses the pass without moving past that request.

A failed stage makes the job result unsuccessful. Overlapping runs do not both scan. Outbox claiming is atomic, so another instance can still drain pending rows.

Registration recovery runs on every notification job, including the daily cron and `npm run jobs:notifications`. It uses bounded `_id` pagination, a stored cursor, and a cursor lease. Recovered rows are delivered by the same outbox drain in that job. Recovery looks only at `approvalStatus: pending` requests. Approved and rejected requests are not recovered.

Outbox rows store `recipientUserId` and `recipientRole`. New rows are written as `trainer`. A missing `recipientRole` on a legacy row is treated as `trainer`. Client delivery is disabled by default.

Dashboard reads do not send notifications.

## Outbox

Registration key: `registration_submitted:<requestId>`.

Subscription key: `subscription:<subscriptionId>:<type>:<utcDate>`. Legacy rows may still use `subscription:<clientId>:<type>:<utcDate>`.

States: `pending`, `processing`, `sent`, `failed`, `skipped`. Transient Firebase errors retry with exponential backoff, up to 8 attempts. Invalid or unregistered tokens are deleted. If every registered token is invalid and none succeeds, the row is not marked sent and follows the existing retry path. Tokens that cannot be decrypted are removed and do not count as a successful send. Partial success remains terminal: one successful device marks the row sent. No registered devices still marks the row sent. Completion and retry updates require the matching `claimOwner`. Stale `processing` rows older than 5 minutes can be claimed again.

A delayed subscription row is not skipped only because its stored UTC date is no longer today. Delivery rechecks the current package state and skips only when the event is no longer valid.

FCM does not guarantee exactly-once delivery. If Firebase accepts a message and the process stops before the outbox row is marked sent, a later retry can send that message again.

## Indexes

Application connections use `autoIndex: false`. Create notification indexes explicitly after reviewing the target database.

Dry-run:

```bash
node scripts/ensure-notification-indexes.mjs --target=testing --confirm-db-name=<db>
```

Execute on Testing:

```bash
node scripts/ensure-notification-indexes.mjs --target=testing --confirm-db-name=<db> --execute
```

Production requires `--target=production --confirm-production-indexes --confirm-db-name=<db>`. The script reports created, already-existing, and failed indexes. Duplicate unique values stop creation. Records are not deleted or transferred.

## Tests

```bash
npm run test:trainer-notifications
```

The script requires `--target=testing`, uses the Testing MongoDB host, and mocks Firebase. It does not send real notifications.
