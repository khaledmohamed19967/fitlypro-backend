# Trainer push notifications

Backend-only Firebase Cloud Messaging for trainers.

## Environment

- `FIREBASE_SERVICE_ACCOUNT_JSON` — service account JSON as one line. Server only.
- `FCM_TOKEN_ENCRYPTION_KEY` — standard Base64 of exactly 32 bytes. Keep it stable. Generate with `node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64'))"`.
- `CRON_SECRET` — canonical secret for the scheduler endpoint. Vercel Cron sends `Authorization: Bearer <CRON_SECRET>`.
- `NOTIFICATION_CRON_SECRET` — legacy alias only. If set, it must match `CRON_SECRET`. A missing `CRON_SECRET` or a conflicting legacy value disables the endpoint with HTTP 503.
- `CLIENT_PUSH_DELIVERY_ENABLED` — must stay `false` until the Client PWA exists. Absent means false.
- `NOTIFICATION_OUTBOX_BATCH_SIZE` — optional drain batch size. Default 25.
- `NOTIFICATION_OUTBOX_DRAIN_BUDGET_MS` — optional worker time budget. Default 20000. Values above 20000 are capped so the worker stays below a 30-second external scheduler timeout.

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

The job recovers missing registration outbox events, then processes due scheduled subscription notifications when it holds the MongoDB lock, then drains eligible outbox rows. The worker budget defaults to 20 seconds and cannot exceed 20 seconds. That budget stops the worker from starting new due jobs, repair items, or outbox claims after the deadline. It is not a hard abort of an in-flight MongoDB transaction or FCM send. The HTTP handler still waits for the current operation, remaining-work counts, and lock release before responding. cron-job.org is expected to use a 30-second request timeout. Vercel `maxDuration` remains 60 seconds.

Each stage has a reserved share of that budget: recovery 25%, due subscription jobs 30%, and outbox drain 45%. Recovery cannot consume the due-job or drain reserve. Unused time from an earlier stage is available to later stages. Drain always runs, including when recovery or due-job processing pauses.

Subscription notifications are created from the `ClientSubscription` lifecycle. Creating a finite active subscription writes one pending job for each eligible UTC day: 1–7 days before the stored end date, the end date itself, and 1–7 days after it. Ongoing subscriptions create no jobs. Jobs store `subscriptionId`, `clientId`, `trainerId`, type, `scheduledAt` at UTC midnight, `scheduledUtcDate`, and `expectedEndDate`. Future jobs are not written to the outbox at creation time.

A duration update cancels pending, failed, or processing jobs that no longer match the new end date and inserts the missing jobs. Completed jobs stay completed. Cancellation, completion of an expired active row, and client deactivation cancel pending, failed, and processing jobs. Reactivation resynchronizes the still-active subscription in the same transaction as `isActive: true`. The existing seven-day edit window remains the only duration-change rule.

Subscription create and cancel run in a MongoDB transaction with the User snapshot and scheduled-job writes. A crash before commit leaves neither a half-created subscription nor executable jobs for a cancelled row. Scheduling errors abort the transaction and are not swallowed.

The due-job worker claims only `pending` or retryable `failed` jobs whose `scheduledAt` and `nextRetryAt` are due, plus `processing` jobs older than 5 minutes. Claiming is atomic and records `claimOwner`. Immediately before enqueue, the worker reloads the claimed job and confirms the same `claimOwner` is still `processing`. It then reloads the subscription, confirms it is still active, confirms `subscriptionVersion` still matches when present, confirms the client is active and still owned by the subscription trainer, confirms the stored end date still matches `expectedEndDate`, and reclassifies the scheduled UTC date with the existing subscription windows. Obsolete jobs are cancelled. Default enqueue and job completion share one transaction so a concurrent lifecycle write on the same job conflicts instead of inserting an outbox row for a cancelled claim. A successful outbox insert, or confirmation that the outbox row already exists, marks the scheduled job completed. An enqueue failure leaves the job `failed` and retryable. Scheduled-job retry covers failure to create the outbox row. Outbox retry covers later FCM delivery of a row that already exists.

Registration approval rollback cancels executable scheduled jobs before deleting the new client's subscriptions. Completed scheduled jobs and outbox history are retained.

Outbox keys for new subscription events are `subscription:<subscriptionId>:<type>:<utcDate>`. A legacy `subscription:<clientId>:<type>:<utcDate>` row for the same client, type, and date blocks a second insert.

The checked-in Vercel cron stays `0 8 * * *`. That schedule is valid on Hobby. This repository does not record the live Vercel plan, so a one-minute Vercel cron is not enabled.

Product timing needs an invocation about every 60 seconds so due jobs and 30-second-to-1-hour retries are picked up on the next run. The supported way to get that frequency without assuming Vercel Pro is an external scheduler calling `GET /api/v1/internal/notifications/run` with `Authorization: Bearer <CRON_SECRET>`. The daily Vercel cron remains a same-day safety net. `npm run jobs:notifications` runs the same worker locally and does not use the HTTP secret.

Overlapping calls share one Mongo lock for 10 minutes. The caller that does not get the lock skips due-job processing and repair, then still drains the outbox. A crashed holder is replaced after the lock expires. Each stage stops at its deadline and the next invocation resumes due jobs, repair cursors, and outbox rows. The worker budget stays at 20 seconds, below the 30-second external timeout and the 60-second function limit. Drain still runs last. A paused run still returns HTTP 200 when no stage failed, including when remaining work is left for the next 60-second invocation.

`subscription_expires_today` stays deliverable through the end of its UTC day plus 6 hours when the subscription end date still matches that event date. After that grace window the row is skipped as `expires_today_grace_elapsed` and is not sent. A changed end date, cancellation, or inactive client still skips immediately.

Failed scheduled jobs and outbox rows wait for `nextRetryAt`. After 8 attempts, `nextRetryAt` is `9999-01-01` and the row stays failed until an operator retries that one job.

```bash
npm run jobs:notifications
npm run inspect:notification-ops -- --target=testing --confirm-db-name=<db>
npm run inspect:notification-ops -- --target=testing --confirm-db-name=<db> --retry-exhausted --job-id=<id> --confirm-retry
```

Production retry also requires `--confirm-production-ops`. Inspection does not write.

Repair is separate from due-job processing. After due jobs finish and time remains before the drain reserve, a leased `_id` cursor walks active `ClientSubscription` rows and resynchronizes only missing or inconsistent schedules. Repair continues across batches until the due-stage deadline or the collection is exhausted. Cursor saves require the current unexpired lease owner. A second repair invocation cannot advance another owner's cursor. An expired lease lets a later run resume.

Each subscription is re-read immediately before reconciliation. Repair writes only when the latest `status`, `__v`, `updatedAt`, duration, and end date still match that fresh read. After the write, repair re-reads again and retries from the newest row if a concurrent duration update landed. A stale pagination snapshot is never used as the write source.

A second leased cursor inspects pending or failed jobs and cancels those whose subscription is gone or no longer active. Repair does not recreate a consistent schedule and does not scan the client user roster.

Inspect one subscription without writing:

```bash
node scripts/inspect-subscription-schedule.mjs --target=testing --confirm-db-name=<db> --subscription-id=<id>
```

Repair that subscription only when `--repair` is passed. Production repair also requires `--target=production --confirm-production-repair`.

Registration recovery advances its cursor only after a successful enqueue or after confirming the existing `registration_submitted:<requestId>` row. An enqueue failure pauses the pass without moving past that request.

A failed stage makes the job result unsuccessful. Overlapping runs do not both scan. Outbox claiming is atomic, so another instance can still drain pending rows.

Registration recovery runs on every notification job, including the daily cron and `npm run jobs:notifications`. It uses bounded `_id` pagination, a stored cursor, and a cursor lease. Recovered rows are delivered by the same outbox drain in that job. Recovery looks only at `approvalStatus: pending` requests. Approved and rejected requests are not recovered.

Outbox rows store `recipientUserId` and `recipientRole`. New rows are written as `trainer`. A missing `recipientRole` on a legacy row is treated as `trainer`. Client delivery is disabled by default.

Dashboard reads do not send notifications.

## Outbox

Registration key: `registration_submitted:<requestId>`.

Subscription key: `subscription:<subscriptionId>:<type>:<utcDate>`. Legacy rows may still use `subscription:<clientId>:<type>:<utcDate>`.

States: `pending`, `processing`, `sent`, `failed`, `skipped`. Transient Firebase errors retry with exponential backoff, up to 8 attempts. Invalid or unregistered tokens are deleted. If every registered token is invalid and none succeeds, the row is not marked sent and follows the existing retry path. Tokens that cannot be decrypted are removed and do not count as a successful send. Partial success remains terminal: one successful device marks the row sent. No registered devices still marks the row sent. Completion and retry updates require the matching `claimOwner`. Stale `processing` rows older than 5 minutes can be claimed again.

A delayed subscription row is not skipped only because its stored UTC date is no longer today. Delivery rechecks the referenced `ClientSubscription`, not the User snapshot. The subscription must exist, remain `active`, still belong to the event client and trainer, keep a compatible `__v` when the event stored `subscriptionVersion`, and still classify to the event type from the stored end date. User `startDate` / `endDate` / `packageDuration` are not used for this check.

Events with `subscriptionId` always validate that exact subscription, even if the client later received a newer subscription. Legacy rows without `subscriptionId` are not rewritten. If the idempotency key contains a subscription id, that record is used. If the key is the old client-based form, delivery uses the client's subscription only when exactly one candidate exists, or when exactly one candidate still matches the event type. Ambiguous legacy rows are skipped as `legacy_subscription_unresolved`. Missing `subscriptionVersion` skips the version check. Historical outbox rows are never deleted.

Eligibility is checked again immediately before FCM. A lifecycle change after that second check can still race with Firebase. MongoDB and FCM are not one atomic commit.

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
npm run inspect:subscription-schedule -- --target=testing --confirm-db-name=<db> --subscription-id=<id>
```

The script requires `--target=testing`, uses the Testing MongoDB host, and mocks Firebase. It does not send real notifications.
