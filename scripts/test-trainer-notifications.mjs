/**
 * Trainer notification tests. Testing MongoDB, mocked Firebase. No real pushes.
 * node scripts/test-trainer-notifications.mjs --target=testing
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import mongoose from 'mongoose';
import config from '../src/config/index.js';
import app from '../src/app.js';
import User from '../src/modules/users/user.model.js';
import DeviceToken from '../src/modules/notifications/device-token.model.js';
import NotificationOutbox from '../src/modules/notifications/notification-outbox.model.js';
import ClientProspectInvitation from '../src/modules/client-prospect-invitations/client-prospect-invitation.model.js';
import { CLIENT_PROSPECT_INVITATION_STATUS } from '../src/modules/client-prospect-invitations/client-prospect-invitation.constants.js';
import clientProspectInvitationService from '../src/modules/client-prospect-invitations/client-prospect-invitation.service.js';
import clientRegistrationRequestService, {
    rollbackNewClient,
} from '../src/modules/client-registration-requests/client-registration-request.service.js';
import clientService from '../src/modules/clients/client.service.js';
import { hashInvitationToken } from '../src/modules/client-invitations/client-invitation.helpers.js';
import {
    setFirebaseMessagingForTests,
    resetFirebaseMessagingForTests,
} from '../src/integrations/firebase/admin.js';
import { readFile } from 'node:fs/promises';
import {
    allocateStageBudgets,
    enqueueDueSubscriptionNotifications,
    runNotificationJobs,
    saveSubscriptionScanCursor,
} from '../src/modules/notifications/notification.scheduler.js';
import {
    markRetryOrFailed,
    markSent,
    processOutboxBatch,
    processOutboxDrain,
    resolveRecipientRole,
    subscriptionIdempotencyKey,
} from '../src/modules/notifications/notification.outbox.service.js';
import { OUTBOX_STATUSES } from '../src/modules/notifications/notification.constants.js';
import { ensureNotificationIndexes } from '../src/modules/notifications/notification.indexes.js';
import {
    recoverMissingRegistrationNotifications,
    saveRegistrationRecoveryCursor,
    REGISTRATION_RECOVERY_CURSOR_KEY,
} from '../src/modules/notifications/notification.recovery.service.js';
import {
    acquireCursorLease,
    holdsCursorLease,
    releaseCursorLease,
} from '../src/modules/notifications/notification.cursor-lease.js';
import NotificationRecoveryCursor from '../src/modules/notifications/notification-recovery-cursor.model.js';
import NotificationSubscriptionCursor from '../src/modules/notifications/notification-subscription-cursor.model.js';
import NotificationSchedulerLock from '../src/modules/notifications/notification-scheduler-lock.model.js';
import { SUBSCRIPTION_SCAN_CURSOR_KEY } from '../src/modules/notifications/notification.constants.js';
import { enqueueRegistrationSubmitted } from '../src/modules/notifications/notification.outbox.service.js';
import ClientRegistrationRequest from '../src/modules/client-registration-requests/client-registration-request.model.js';
import { CLIENT_REGISTRATION_REQUEST_STATUS } from '../src/modules/client-registration-requests/client-registration-request.constants.js';
import ClientSubscription from '../src/modules/client-subscriptions/client-subscription.model.js';
import clientSubscriptionService from '../src/modules/client-subscriptions/client-subscription.service.js';
import NotificationScheduledSubscription from '../src/modules/notifications/notification-scheduled-subscription.model.js';
import {
    buildDesiredSubscriptionJobs,
    cancelPendingSubscriptionJobs,
    inspectSubscriptionSchedule,
    reconcileSubscriptionSchedule,
    repairSubscriptionSchedules,
    syncSubscriptionSchedule,
} from '../src/modules/notifications/notification.subscription-schedule.service.js';
import { processDueScheduledNotifications } from '../src/modules/notifications/notification.subscription-due.service.js';
import {
    EXHAUSTED_RETRY_AT,
    EXPIRES_TODAY_DELIVERY_GRACE_MS,
    SCHEDULED_JOB_MAX_ATTEMPTS,
    SCHEDULED_JOB_STATUSES,
    SCHEDULER_LOCK_KEY,
    SUBSCRIPTION_SCHEDULE_JOB_REPAIR_CURSOR_KEY,
    SUBSCRIPTION_SCHEDULE_REPAIR_CURSOR_KEY,
    EXTERNAL_SCHEDULER_TIMEOUT_MS,
    SAFE_WORKER_BUDGET_MS,
    TARGET_SCHEDULER_INTERVAL_MS,
} from '../src/modules/notifications/notification.constants.js';
import {
    retryExhaustedScheduledJob,
    summarizeNotificationOperations,
} from '../src/modules/notifications/notification.ops.js';
import { utcCalendarDayMs } from '../src/modules/clients/client.subscription-attention.js';

const TESTING_HOST = 'fitlyflow-testing.skptcvb.mongodb.net';
const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
const testDatabaseName = `ffnotify-${suffix}`;
const results = [];
const sends = [];
let sendImpl = async () => ({ messageId: 'mock' });

const check = async (name, fn) => {
    try {
        await fn();
        results.push(true);
        console.log(`PASS: ${name}`);
    } catch (error) {
        results.push(false);
        console.log(`FAIL: ${name} — ${error?.message ?? error}`);
    }
};

const verifyTarget = async () => {
    if (!process.argv.includes('--target=testing')) throw new Error('Refusing without --target=testing');
    const uri = new URL(config.database.url ?? '');
    if (uri.hostname.toLowerCase() !== TESTING_HOST) throw new Error('Refusing: not Testing host');
    const records = await dns.resolveSrv(`_mongodb._tcp.${TESTING_HOST}`);
    const expected = new Set(records.map((r) => r.name.toLowerCase().replace(/\.$/, '')));
    const actual = (uri.searchParams.get('hosts') || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
    if (actual.some((h) => !expected.has(h.split(':')[0]))) throw new Error('Refusing: URI hosts mismatch');
    uri.pathname = `/${testDatabaseName}`;
    return uri.toString();
};

const utcDate = (offsetDays, now = new Date()) => {
    const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offsetDays));
    return day;
};

const tokenFor = (label) => `${label}-${'a'.repeat(32)}`;

async function main() {
    const uri = await verifyTarget();
    await mongoose.connect(uri);
    await ensureNotificationIndexes(mongoose.connection.db, { execute: true });
    setFirebaseMessagingForTests({
        send: async (message) => {
            sends.push({ token: message.token, data: message.data });
            return sendImpl(message);
        },
    });

    const server = await new Promise((resolve) => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    const api = `http://127.0.0.1:${server.address().port}${config.api.prefix}`;

    const request = async (method, path, { token, body, authorization } = {}) => {
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers.Authorization = `Bearer ${token}`;
        if (authorization) headers.Authorization = authorization;
        const res = await fetch(`${api}${path}`, {
            method,
            headers,
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const json = await res.json().catch(() => ({}));
        return { status: res.status, json };
    };

    const password = 'testpass123';
    const trainer = await User.create({
        firstName: 'Notify',
        lastName: 'Trainer',
        email: `notify-trainer-${suffix}@test.com`,
        password,
        role: 'trainer',
    });
    const other = await User.create({
        firstName: 'Other',
        lastName: 'Trainer',
        email: `notify-other-${suffix}@test.com`,
        password,
        role: 'trainer',
    });

    const login = async (email) => {
        const res = await request('POST', '/auth/login', { body: { email, password } });
        assert.equal(res.status, 200);
        return res.json.data.token;
    };
    const trainerToken = await login(trainer.email);
    const otherToken = await login(other.email);
    const deviceToken = tokenFor('device');

    await check('register token', async () => {
        const res = await request('POST', '/notifications/devices', {
            token: trainerToken,
            body: { token: deviceToken, platform: 'web' },
        });
        assert.equal(res.status, 200);
        const stored = await DeviceToken.findOne({ user: trainer._id }).select('+encryptedToken +tokenHash');
        assert.ok(stored);
        assert.notEqual(stored.encryptedToken, deviceToken);
        assert.equal(stored.tokenHash, crypto.createHash('sha256').update(deviceToken).digest('hex'));
    });

    await check('duplicate registration stays one record', async () => {
        const res = await request('POST', '/notifications/devices', {
            token: trainerToken,
            body: { token: deviceToken, platform: 'web' },
        });
        assert.equal(res.status, 200);
        assert.equal(await DeviceToken.countDocuments({ user: trainer._id }), 1);
    });

    await check('list never returns token material', async () => {
        const res = await request('GET', '/notifications/devices', { token: trainerToken });
        assert.equal(res.status, 200);
        const serialized = JSON.stringify(res.json);
        assert.equal(serialized.includes(deviceToken), false);
        assert.equal(serialized.includes('encryptedToken'), false);
        assert.equal(res.json.data[0].platform, 'web');
    });

    await check('same token moves to the new account', async () => {
        const res = await request('POST', '/notifications/devices', {
            token: otherToken,
            body: { token: deviceToken, platform: 'android' },
        });
        assert.equal(res.status, 200);
        assert.equal(await DeviceToken.countDocuments({ tokenHash: crypto.createHash('sha256').update(deviceToken).digest('hex') }), 1);
        assert.equal(await DeviceToken.countDocuments({ user: trainer._id }), 0);
        assert.equal(await DeviceToken.countDocuments({ user: other._id }), 1);
    });

    await check('cannot remove another user token', async () => {
        const res = await request('DELETE', '/notifications/devices', {
            token: trainerToken,
            body: { token: deviceToken },
        });
        assert.equal(res.status, 404);
        assert.equal(await DeviceToken.countDocuments({ user: other._id }), 1);
    });

    await check('owner can remove token', async () => {
        const res = await request('DELETE', '/notifications/devices', {
            token: otherToken,
            body: { token: deviceToken },
        });
        assert.equal(res.status, 200);
        assert.equal(await DeviceToken.countDocuments({ user: other._id }), 0);
    });

    await check('unauthenticated device registration is rejected', async () => {
        const res = await request('POST', '/notifications/devices', {
            body: { token: deviceToken, platform: 'web' },
        });
        assert.equal(res.status, 401);
    });

    const makeInvite = async (label) => {
        const raw = crypto.randomBytes(24).toString('hex');
        await ClientProspectInvitation.create({
            trainerId: trainer._id,
            clientName: `Prospect ${label}`,
            phone: '15550001991',
            tokenHash: hashInvitationToken(raw),
            status: CLIENT_PROSPECT_INVITATION_STATUS.PENDING,
            expiresAt: new Date(Date.now() + 86400000),
        });
        return raw;
    };

    await check('successful registration creates one outbox event', async () => {
        const raw = await makeInvite('ok');
        const created = await clientProspectInvitationService.registerFromProspectInvitation(raw, {
            firstName: 'Pat',
            lastName: 'Prospect',
            email: `notify-prospect-${suffix}@test.com`,
            primaryFitnessGoal: 'general_fitness',
        });
        const rows = await NotificationOutbox.find({ registrationRequestId: created.registrationRequestId });
        assert.equal(rows.length, 1);
        assert.equal(String(rows[0].recipientUserId), String(trainer._id));
        assert.equal(rows[0].recipientRole, 'trainer');
        assert.equal(rows[0].type, 'registration_submitted');
        assert.equal(rows[0].idempotencyKey, `registration_submitted:${created.registrationRequestId}`);
    });

    await check('duplicate prospect claim creates no second event', async () => {
        const before = await NotificationOutbox.countDocuments({ type: 'registration_submitted' });
        const raw = await makeInvite('dup');
        await clientProspectInvitationService.registerFromProspectInvitation(raw, {
            firstName: 'Dup',
            lastName: 'Prospect',
            email: `notify-dup-${suffix}@test.com`,
            primaryFitnessGoal: 'general_fitness',
        });
        await assert.rejects(() =>
            clientProspectInvitationService.registerFromProspectInvitation(raw, {
                firstName: 'Dup',
                lastName: 'Again',
                email: `notify-dup2-${suffix}@test.com`,
                primaryFitnessGoal: 'general_fitness',
            })
        );
        const after = await NotificationOutbox.countDocuments({ type: 'registration_submitted' });
        assert.equal(after, before + 1);
    });

    await check('failed registration creates no event', async () => {
        const before = await NotificationOutbox.countDocuments();
        const raw = await makeInvite('fail');
        await assert.rejects(() =>
            clientProspectInvitationService.registerFromProspectInvitation(raw, {
                firstName: 'Fail',
                lastName: 'Prospect',
                email: `notify-fail-${suffix}@test.com`,
                primaryFitnessGoal: 'general_fitness',
                injuryAreaOptionIds: [new mongoose.Types.ObjectId().toString()],
            })
        );
        assert.equal(await NotificationOutbox.countDocuments(), before);
    });

    await check('approval resume does not enqueue another submission', async () => {
        const requestDoc = await NotificationOutbox.findOne({ type: 'registration_submitted' }).sort({ createdAt: 1 });
        const before = await NotificationOutbox.countDocuments({
            registrationRequestId: requestDoc.registrationRequestId,
        });
        await clientRegistrationRequestService.approve(
            String(requestDoc.registrationRequestId),
            String(trainer._id)
        );
        await clientRegistrationRequestService.approve(
            String(requestDoc.registrationRequestId),
            String(trainer._id)
        );
        const after = await NotificationOutbox.countDocuments({
            registrationRequestId: requestDoc.registrationRequestId,
        });
        assert.equal(before, 1);
        assert.equal(after, 1);
    });

    const makeClient = async (label, endOffset, extra = {}) => {
        const endDate = extra.endDate === undefined ? utcDate(endOffset) : extra.endDate;
        const ongoing = extra.packageDuration === 'ongoing' || endDate == null;
        const client = await User.create({
            firstName: label,
            lastName: 'Client',
            email: `notify-${label}-${suffix}@test.com`,
            password,
            role: 'client',
            trainer: trainer._id,
            isActive: extra.isActive ?? true,
            startDate: extra.startDate ?? utcDate(-30),
            ...(extra.packageDuration ? { packageDuration: extra.packageDuration } : {}),
            endDate,
        });
        const subscription = await ClientSubscription.create({
            trainerId: trainer._id,
            clientId: client._id,
            packageDuration: ongoing ? 'ongoing' : '1_month',
            startDate: extra.startDate ?? utcDate(-30),
            endDate: ongoing ? null : endDate,
            status: 'active',
        });
        await syncSubscriptionSchedule(subscription);
        client.subscriptionId = subscription._id;
        return client;
    };

    const now = new Date();
    const cases = [
        ['soon7', 7, 'subscription_expiring_soon'],
        ['soon1', 1, 'subscription_expiring_soon'],
        ['today', 0, 'subscription_expires_today'],
        ['expired1', -1, 'subscription_expired'],
        ['expired7', -7, 'subscription_expired'],
    ];
    const createdClients = {};
    for (const [label, offset] of cases) {
        createdClients[label] = await makeClient(label, offset);
    }
    const expired8 = await makeClient('expired8', -8);
    const ongoing = await makeClient('ongoing', 0, { packageDuration: 'ongoing', endDate: null });
    const inactive = await makeClient('inactive', 0, { isActive: false });

    await check('subscription categories enqueue once per UTC day', async () => {
        await enqueueDueSubscriptionNotifications(now);
        await enqueueDueSubscriptionNotifications(now);
        for (const [label, , type] of cases) {
            const rows = await NotificationOutbox.find({
                clientId: createdClients[label]._id,
                type,
            });
            assert.equal(rows.length, 1, label);
            assert.equal(rows[0].recipientRole, 'trainer');
            assert.equal(String(rows[0].recipientUserId), String(trainer._id));
            assert.equal(
                rows[0].idempotencyKey,
                subscriptionIdempotencyKey(
                    createdClients[label].subscriptionId,
                    type,
                    now.toISOString().slice(0, 10)
                )
            );
            assert.equal(String(rows[0].subscriptionId), String(createdClients[label].subscriptionId));
        }
        assert.equal(await NotificationOutbox.countDocuments({ clientId: expired8._id }), 0);
        assert.equal(await NotificationOutbox.countDocuments({ clientId: ongoing._id }), 0);
        assert.equal(await NotificationOutbox.countDocuments({ clientId: inactive._id }), 0);
    });

    await check('package change before processing skips delivery', async () => {
        const client = createdClients.soon1;
        client.endDate = utcDate(20);
        await client.save();
        await ClientSubscription.updateOne(
            { _id: client.subscriptionId },
            { $set: { endDate: utcDate(20) }, $inc: { __v: 1 } }
        );
        sends.length = 0;
        await DeviceToken.deleteMany({});
        await request('POST', '/notifications/devices', {
            token: trainerToken,
            body: { token: tokenFor('skip'), platform: 'web' },
        });
        await NotificationOutbox.updateMany(
            { status: { $ne: OUTBOX_STATUSES.SENT } },
            { $set: { status: OUTBOX_STATUSES.SKIPPED } }
        );
        await NotificationOutbox.updateOne(
            { clientId: client._id, type: 'subscription_expiring_soon' },
            { $set: { status: OUTBOX_STATUSES.PENDING, nextRetryAt: new Date(), attempts: 0 } }
        );
        await processOutboxBatch({ now, limit: 5 });
        const row = await NotificationOutbox.findOne({ clientId: client._id });
        assert.equal(row.status, OUTBOX_STATUSES.SKIPPED);
        assert.equal(sends.length, 0);
    });

    await check('transient failure retries and invalid token is removed', async () => {
        await DeviceToken.deleteMany({});
        const good = tokenFor('good');
        const bad = tokenFor('bad1');
        await request('POST', '/notifications/devices', {
            token: trainerToken,
            body: { token: good, platform: 'web' },
        });
        await request('POST', '/notifications/devices', {
            token: trainerToken,
            body: { token: bad, platform: 'ios' },
        });
        await NotificationOutbox.updateMany(
            { status: { $in: [OUTBOX_STATUSES.PENDING, OUTBOX_STATUSES.FAILED, OUTBOX_STATUSES.PROCESSING] } },
            { $set: { status: OUTBOX_STATUSES.SKIPPED } }
        );
        const row = await NotificationOutbox.findOne({
            clientId: createdClients.today._id,
            type: 'subscription_expires_today',
        });
        row.status = OUTBOX_STATUSES.PENDING;
        row.nextRetryAt = new Date();
        row.attempts = 0;
        await row.save();

        sendImpl = async (message) => {
            if (message.token === bad) {
                const error = new Error('unregistered');
                error.code = 'messaging/registration-token-not-registered';
                throw error;
            }
            const error = new Error('unavailable');
            error.code = 'messaging/server-unavailable';
            throw error;
        };
        sends.length = 0;
        await processOutboxBatch({ now, limit: 1 });
        const afterFail = await NotificationOutbox.findById(row._id);
        assert.equal(afterFail.status, OUTBOX_STATUSES.FAILED);
        assert.equal(
            await DeviceToken.countDocuments({
                tokenHash: crypto.createHash('sha256').update(bad).digest('hex'),
            }),
            0
        );

        sendImpl = async () => ({ messageId: 'mock' });
        afterFail.nextRetryAt = new Date(Date.now() - 1000);
        await afterFail.save();
        sends.length = 0;
        await processOutboxBatch({ now, limit: 1 });
        const afterRetry = await NotificationOutbox.findById(row._id);
        assert.equal(afterRetry.status, OUTBOX_STATUSES.SENT);
        assert.equal(sends.length, 1);
        assert.equal(sends[0].token, good);
    });

    await check('concurrent workers claim one outbox row once', async () => {
        const row = await NotificationOutbox.findOne({
            clientId: createdClients.expired1._id,
        });
        row.status = OUTBOX_STATUSES.PENDING;
        row.nextRetryAt = new Date();
        row.attempts = 0;
        await row.save();
        await NotificationOutbox.updateMany(
            { _id: { $ne: row._id }, status: { $in: [OUTBOX_STATUSES.PENDING, OUTBOX_STATUSES.FAILED] } },
            { $set: { status: OUTBOX_STATUSES.SKIPPED } }
        );
        sendImpl = async () => ({ messageId: 'mock' });
        sends.length = 0;
        await Promise.all([
            processOutboxBatch({ now, limit: 1, owner: 'worker-a' }),
            processOutboxBatch({ now, limit: 1, owner: 'worker-b' }),
        ]);
        const fresh = await NotificationOutbox.findById(row._id);
        assert.equal(fresh.status, OUTBOX_STATUSES.SENT);
        assert.equal(fresh.attempts, 1);
        assert.equal(sends.length, 1);
    });

    await check('stale processing row is recovered', async () => {
        const row = await NotificationOutbox.findOne({
            clientId: createdClients.expired7._id,
        });
        row.status = OUTBOX_STATUSES.PROCESSING;
        row.claimedAt = new Date(Date.now() - 10 * 60 * 1000);
        row.attempts = 1;
        await row.save();
        sendImpl = async () => ({ messageId: 'mock' });
        sends.length = 0;
        await processOutboxBatch({ now, limit: 1 });
        const fresh = await NotificationOutbox.findById(row._id);
        assert.equal(fresh.status, OUTBOX_STATUSES.SENT);
        assert.equal(sends.length, 1);
    });

    await check('scheduler endpoint rejects a missing secret', async () => {
        const previousCron = process.env.CRON_SECRET;
        const previousLegacy = process.env.NOTIFICATION_CRON_SECRET;
        delete process.env.CRON_SECRET;
        delete process.env.NOTIFICATION_CRON_SECRET;
        try {
            const res = await request('POST', '/internal/notifications/run');
            assert.equal(res.status, 503);
        } finally {
            if (previousCron === undefined) delete process.env.CRON_SECRET;
            else process.env.CRON_SECRET = previousCron;
            if (previousLegacy === undefined) delete process.env.NOTIFICATION_CRON_SECRET;
            else process.env.NOTIFICATION_CRON_SECRET = previousLegacy;
        }
    });

    await check('cron secret authentication accepts the canonical secret', async () => {
        const previousCron = process.env.CRON_SECRET;
        const previousLegacy = process.env.NOTIFICATION_CRON_SECRET;
        process.env.CRON_SECRET = 'test-cron-secret-phase3';
        delete process.env.NOTIFICATION_CRON_SECRET;
        try {
            const missing = await request('GET', '/internal/notifications/run');
            assert.equal(missing.status, 401);
            const invalid = await request('GET', '/internal/notifications/run', {
                authorization: 'Bearer wrong-secret',
            });
            assert.equal(invalid.status, 401);
            const accepted = await request('GET', '/internal/notifications/run', {
                authorization: 'Bearer test-cron-secret-phase3',
            });
            assert.equal(accepted.status, 200);
            assert.equal(accepted.json.data.ok, true);
            const posted = await request('POST', '/internal/notifications/run', {
                authorization: 'Bearer test-cron-secret-phase3',
            });
            assert.equal(posted.status, 200);
        } finally {
            if (previousCron === undefined) delete process.env.CRON_SECRET;
            else process.env.CRON_SECRET = previousCron;
            if (previousLegacy === undefined) delete process.env.NOTIFICATION_CRON_SECRET;
            else process.env.NOTIFICATION_CRON_SECRET = previousLegacy;
        }
    });

    await check('conflicting legacy cron secret disables the endpoint', async () => {
        const previousCron = process.env.CRON_SECRET;
        const previousLegacy = process.env.NOTIFICATION_CRON_SECRET;
        process.env.CRON_SECRET = 'test-cron-secret-phase3';
        process.env.NOTIFICATION_CRON_SECRET = 'different-legacy-secret';
        try {
            const res = await request('GET', '/internal/notifications/run', {
                authorization: 'Bearer test-cron-secret-phase3',
            });
            assert.equal(res.status, 503);
            assert.equal(JSON.stringify(res.json).includes('test-cron-secret-phase3'), false);
            assert.equal(JSON.stringify(res.json).includes('different-legacy-secret'), false);
        } finally {
            if (previousCron === undefined) delete process.env.CRON_SECRET;
            else process.env.CRON_SECRET = previousCron;
            if (previousLegacy === undefined) delete process.env.NOTIFICATION_CRON_SECRET;
            else process.env.NOTIFICATION_CRON_SECRET = previousLegacy;
        }
    });

    await check('vercel cron path and node engine match the worker', async () => {
        const vercel = JSON.parse(await readFile(new URL('../vercel.json', import.meta.url), 'utf8'));
        const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
        assert.equal(vercel.crons.length, 1);
        assert.equal(vercel.crons[0].path, '/api/v1/internal/notifications/run');
        assert.equal(vercel.crons[0].schedule, '0 8 * * *');
        assert.equal(vercel.builds[0].config.maxDuration, 60);
        assert.equal(pkg.engines.node, '>=22');
    });

    await check('legacy outbox records without recipientRole are treated as trainer', async () => {
        assert.equal(resolveRecipientRole({}), 'trainer');
        assert.equal(resolveRecipientRole({ recipientRole: null }), 'trainer');
        const client = await makeClient('legacyrole', 0);
        await NotificationOutbox.collection.insertOne({
            idempotencyKey: `legacy:${client._id}`,
            type: 'subscription_expires_today',
            recipientUserId: trainer._id,
            clientId: client._id,
            utcDate: now.toISOString().slice(0, 10),
            status: OUTBOX_STATUSES.PENDING,
            attempts: 0,
            nextRetryAt: new Date(),
            createdAt: new Date(),
            updatedAt: new Date(),
        });
        await DeviceToken.deleteMany({});
        await request('POST', '/notifications/devices', {
            token: trainerToken,
            body: { token: tokenFor('legacy'), platform: 'web' },
        });
        await NotificationOutbox.updateMany(
            { idempotencyKey: { $ne: `legacy:${client._id}` }, status: { $in: [OUTBOX_STATUSES.PENDING, OUTBOX_STATUSES.FAILED, OUTBOX_STATUSES.PROCESSING] } },
            { $set: { status: OUTBOX_STATUSES.SKIPPED } }
        );
        sendImpl = async () => ({ messageId: 'mock' });
        sends.length = 0;
        await processOutboxBatch({ now, limit: 1 });
        const row = await NotificationOutbox.findOne({ idempotencyKey: `legacy:${client._id}` });
        assert.equal(row.status, OUTBOX_STATUSES.SENT);
        assert.equal(sends.length, 1);
        assert.equal(sends[0].data.clickAction, '/trainer/clients');
    });

    await check('client delivery stays disabled and is not marked sent', async () => {
        assert.equal(config.notifications.clientPushDeliveryEnabled, false);
        const client = createdClients.today;
        await NotificationOutbox.updateMany(
            { status: { $in: [OUTBOX_STATUSES.PENDING, OUTBOX_STATUSES.FAILED, OUTBOX_STATUSES.PROCESSING] } },
            { $set: { status: OUTBOX_STATUSES.SKIPPED } }
        );
        await NotificationOutbox.create({
            idempotencyKey: `client-disabled:${client._id}`,
            type: 'subscription_expires_today',
            recipientUserId: client._id,
            recipientRole: 'client',
            clientId: client._id,
            utcDate: now.toISOString().slice(0, 10),
            status: OUTBOX_STATUSES.PENDING,
            nextRetryAt: new Date(),
        });
        sends.length = 0;
        await processOutboxDrain({ now, timeBudgetMs: 5000, batchSize: 10 });
        const row = await NotificationOutbox.findOne({ idempotencyKey: `client-disabled:${client._id}` });
        assert.notEqual(row.status, OUTBOX_STATUSES.SENT);
        assert.equal(row.status, OUTBOX_STATUSES.PENDING);
        assert.equal(row.lastError, 'client_delivery_disabled');
        assert.equal(sends.length, 0);
    });

    await check('drain processes more than 25 eligible rows across batches', async () => {
        await DeviceToken.deleteMany({});
        await request('POST', '/notifications/devices', {
            token: trainerToken,
            body: { token: tokenFor('drain'), platform: 'web' },
        });
        await NotificationOutbox.updateMany(
            { status: { $in: [OUTBOX_STATUSES.PENDING, OUTBOX_STATUSES.FAILED, OUTBOX_STATUSES.PROCESSING] } },
            { $set: { status: OUTBOX_STATUSES.SKIPPED } }
        );
        const drainClients = [];
        for (let index = 0; index < 26; index += 1) {
            const client = await makeClient(`drain${index}`, 0);
            drainClients.push(client);
            await NotificationOutbox.create({
                idempotencyKey: subscriptionIdempotencyKey(
                    client._id,
                    'subscription_expires_today',
                    now.toISOString().slice(0, 10)
                ),
                type: 'subscription_expires_today',
                recipientUserId: trainer._id,
                recipientRole: 'trainer',
                clientId: client._id,
                utcDate: now.toISOString().slice(0, 10),
                status: OUTBOX_STATUSES.PENDING,
                nextRetryAt: new Date(),
            });
        }
        sendImpl = async () => ({ messageId: 'mock' });
        sends.length = 0;
        const summary = await processOutboxDrain({ now, batchSize: 25, timeBudgetMs: 20000 });
        assert.equal(summary.sent, 26);
        assert.equal(sends.length, 26);
        assert.equal(
            await NotificationOutbox.countDocuments({
                clientId: { $in: drainClients.map((client) => client._id) },
                status: OUTBOX_STATUSES.SENT,
            }),
            26
        );
    });

    await check('drain respects its execution budget and leaves remaining rows recoverable', async () => {
        await NotificationOutbox.updateMany(
            { status: { $in: [OUTBOX_STATUSES.PENDING, OUTBOX_STATUSES.FAILED, OUTBOX_STATUSES.PROCESSING] } },
            { $set: { status: OUTBOX_STATUSES.SKIPPED } }
        );
        const client = await makeClient('budget', 0);
        await NotificationOutbox.create({
            idempotencyKey: `budget:${client._id}`,
            type: 'subscription_expires_today',
            recipientUserId: trainer._id,
            recipientRole: 'trainer',
            clientId: client._id,
            utcDate: now.toISOString().slice(0, 10),
            status: OUTBOX_STATUSES.PENDING,
            nextRetryAt: new Date(),
        });
        const summary = await processOutboxDrain({ now, batchSize: 25, timeBudgetMs: 0 });
        assert.equal(summary.claimed, 0);
        const pending = await NotificationOutbox.findOne({ idempotencyKey: `budget:${client._id}` });
        assert.equal(pending.status, OUTBOX_STATUSES.PENDING);
        sendImpl = async () => ({ messageId: 'mock' });
        sends.length = 0;
        await processOutboxDrain({ now, batchSize: 25, timeBudgetMs: 5000 });
        const recovered = await NotificationOutbox.findOne({ idempotencyKey: `budget:${client._id}` });
        assert.equal(recovered.status, OUTBOX_STATUSES.SENT);
        assert.equal(sends.length, 1);
    });

    await check('delayed subscription events are revalidated against current package state', async () => {
        const stillDue = await makeClient('delayedok', 0);
        const changed = await makeClient('delayedskip', 0);
        const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
        await NotificationOutbox.updateMany(
            { status: { $in: [OUTBOX_STATUSES.PENDING, OUTBOX_STATUSES.FAILED, OUTBOX_STATUSES.PROCESSING] } },
            { $set: { status: OUTBOX_STATUSES.SKIPPED } }
        );
        await NotificationOutbox.create({
            idempotencyKey: `delayed-ok:${stillDue._id}`,
            type: 'subscription_expires_today',
            recipientUserId: trainer._id,
            recipientRole: 'trainer',
            clientId: stillDue._id,
            utcDate: yesterday,
            status: OUTBOX_STATUSES.PENDING,
            nextRetryAt: new Date(),
        });
        await NotificationOutbox.create({
            idempotencyKey: `delayed-skip:${changed._id}`,
            type: 'subscription_expires_today',
            recipientUserId: trainer._id,
            recipientRole: 'trainer',
            clientId: changed._id,
            utcDate: yesterday,
            status: OUTBOX_STATUSES.PENDING,
            nextRetryAt: new Date(),
        });
        changed.endDate = utcDate(20);
        await changed.save();
        await ClientSubscription.updateOne(
            { _id: changed.subscriptionId },
            { $set: { endDate: utcDate(20) }, $inc: { __v: 1 } }
        );
        sendImpl = async () => ({ messageId: 'mock' });
        sends.length = 0;
        await processOutboxDrain({ now, batchSize: 10, timeBudgetMs: 5000 });
        const delivered = await NotificationOutbox.findOne({ idempotencyKey: `delayed-ok:${stillDue._id}` });
        const skipped = await NotificationOutbox.findOne({ idempotencyKey: `delayed-skip:${changed._id}` });
        assert.equal(delivered.status, OUTBOX_STATUSES.SENT);
        assert.equal(skipped.status, OUTBOX_STATUSES.SKIPPED);
        assert.equal(skipped.lastError, 'package_state_changed');
        assert.equal(sends.length, 1);
    });

    await check('stale workers cannot complete or retry rows owned by another worker', async () => {
        const client = await makeClient('claimowner', 0);
        const row = await NotificationOutbox.create({
            idempotencyKey: `claim:${client._id}`,
            type: 'subscription_expires_today',
            recipientUserId: trainer._id,
            recipientRole: 'trainer',
            clientId: client._id,
            utcDate: now.toISOString().slice(0, 10),
            status: OUTBOX_STATUSES.PROCESSING,
            attempts: 1,
            claimedAt: new Date(),
            claimOwner: 'worker-b',
            nextRetryAt: new Date(),
        });
        const sentResult = await markSent(row._id, 'worker-a');
        const retryResult = await markRetryOrFailed(row, 'worker-a', 'stale_worker');
        assert.equal(sentResult.matchedCount, 0);
        assert.equal(retryResult.matchedCount, 0);
        const fresh = await NotificationOutbox.findById(row._id);
        assert.equal(fresh.status, OUTBOX_STATUSES.PROCESSING);
        assert.equal(fresh.claimOwner, 'worker-b');
    });

    await check('decryption failure does not mark sent and does not block valid devices', async () => {
        await DeviceToken.deleteMany({});
        const good = tokenFor('decrypt-good');
        const bad = tokenFor('decrypt-bad');
        await request('POST', '/notifications/devices', {
            token: trainerToken,
            body: { token: good, platform: 'web' },
        });
        await request('POST', '/notifications/devices', {
            token: trainerToken,
            body: { token: bad, platform: 'ios' },
        });
        await DeviceToken.updateOne(
            { tokenHash: crypto.createHash('sha256').update(bad).digest('hex') },
            { $set: { encryptedToken: 'aaaa', tokenAuthTag: 'bbbb' } }
        );
        await NotificationOutbox.updateMany(
            { status: { $in: [OUTBOX_STATUSES.PENDING, OUTBOX_STATUSES.FAILED, OUTBOX_STATUSES.PROCESSING] } },
            { $set: { status: OUTBOX_STATUSES.SKIPPED } }
        );
        const mixed = await makeClient('decryptmix', 0);
        await NotificationOutbox.create({
            idempotencyKey: `decrypt-mix:${mixed._id}`,
            type: 'subscription_expires_today',
            recipientUserId: trainer._id,
            recipientRole: 'trainer',
            clientId: mixed._id,
            utcDate: now.toISOString().slice(0, 10),
            status: OUTBOX_STATUSES.PENDING,
            nextRetryAt: new Date(),
        });
        sendImpl = async () => ({ messageId: 'mock' });
        sends.length = 0;
        await processOutboxBatch({ now, limit: 1 });
        const mixedRow = await NotificationOutbox.findOne({ idempotencyKey: `decrypt-mix:${mixed._id}` });
        assert.equal(mixedRow.status, OUTBOX_STATUSES.SENT);
        assert.equal(sends.length, 1);
        assert.equal(sends[0].token, good);
        assert.equal(
            await DeviceToken.countDocuments({
                tokenHash: crypto.createHash('sha256').update(bad).digest('hex'),
            }),
            0
        );

        await DeviceToken.deleteMany({});
        const onlyBad = tokenFor('decrypt-only');
        await request('POST', '/notifications/devices', {
            token: trainerToken,
            body: { token: onlyBad, platform: 'web' },
        });
        await DeviceToken.updateOne(
            { tokenHash: crypto.createHash('sha256').update(onlyBad).digest('hex') },
            { $set: { encryptedToken: 'cccc', tokenAuthTag: 'dddd' } }
        );
        const onlyClient = await makeClient('decryptonly', 0);
        await NotificationOutbox.create({
            idempotencyKey: `decrypt-only:${onlyClient._id}`,
            type: 'subscription_expires_today',
            recipientUserId: trainer._id,
            recipientRole: 'trainer',
            clientId: onlyClient._id,
            utcDate: now.toISOString().slice(0, 10),
            status: OUTBOX_STATUSES.PENDING,
            nextRetryAt: new Date(),
        });
        sends.length = 0;
        await processOutboxBatch({ now, limit: 1 });
        const onlyRow = await NotificationOutbox.findOne({ idempotencyKey: `decrypt-only:${onlyClient._id}` });
        assert.notEqual(onlyRow.status, OUTBOX_STATUSES.SENT);
        assert.equal(onlyRow.status, OUTBOX_STATUSES.FAILED);
        assert.equal(sends.length, 0);
    });

    const registerPending = async (label) => {
        const raw = await makeInvite(label);
        return clientProspectInvitationService.registerFromProspectInvitation(raw, {
            firstName: 'Rec',
            lastName: label.slice(0, 20),
            email: `notify-rec-${label}-${suffix}@test.com`,
            primaryFitnessGoal: 'general_fitness',
        });
    };

    await check('index migration is safe to run repeatedly', async () => {
        const first = await ensureNotificationIndexes(mongoose.connection.db, { execute: true });
        assert.equal(first.duplicates.length, 0);
        assert.equal(first.indexes.every((entry) => entry.state === 'created' || entry.state === 'already-existing'), true);
        const second = await ensureNotificationIndexes(mongoose.connection.db, { execute: true });
        assert.equal(second.indexes.every((entry) => entry.state === 'already-existing'), true);
        const outboxIndexes = await NotificationOutbox.collection.indexes();
        assert.equal(outboxIndexes.some((entry) => entry.name === 'notification_outbox_idempotency_unique' && entry.unique), true);
    });

    await check('duplicate token hashes prevent unique index creation without cleanup', async () => {
        await DeviceToken.collection.dropIndex('fcm_token_hash_unique').catch(() => {});
        const hash = crypto.createHash('sha256').update(tokenFor('dup-hash')).digest('hex');
        await DeviceToken.collection.insertMany([
            { user: trainer._id, tokenHash: hash, encryptedToken: 'x', tokenIv: 'y', tokenAuthTag: 'z', platform: 'web' },
            { user: other._id, tokenHash: hash, encryptedToken: 'x', tokenIv: 'y', tokenAuthTag: 'z', platform: 'web' },
        ]);
        const before = await DeviceToken.collection.countDocuments({ tokenHash: hash });
        const result = await ensureNotificationIndexes(mongoose.connection.db, { execute: true });
        assert.equal(result.executed, false);
        assert.equal(result.duplicates.some((entry) => entry.field === 'tokenHash'), true);
        assert.equal(await DeviceToken.collection.countDocuments({ tokenHash: hash }), before);
        await DeviceToken.collection.deleteMany({ tokenHash: hash });
        const restored = await ensureNotificationIndexes(mongoose.connection.db, { execute: true });
        assert.equal(restored.indexes.find((entry) => entry.name === 'fcm_token_hash_unique').state, 'created');
    });

    await check('duplicate lock keys are detected safely', async () => {
        await NotificationSchedulerLock.collection.dropIndex('notification_scheduler_lock_key_unique').catch(() => {});
        await NotificationSchedulerLock.collection.insertMany([
            { key: 'dup-lock', owner: 'a', lockedUntil: new Date() },
            { key: 'dup-lock', owner: 'b', lockedUntil: new Date() },
        ]);
        const before = await NotificationSchedulerLock.collection.countDocuments({ key: 'dup-lock' });
        const result = await ensureNotificationIndexes(mongoose.connection.db, { execute: true });
        assert.equal(result.executed, false);
        assert.equal(result.duplicates.some((entry) => entry.field === 'key' && entry.collection.includes('lock')), true);
        assert.equal(await NotificationSchedulerLock.collection.countDocuments({ key: 'dup-lock' }), before);
        await NotificationSchedulerLock.collection.deleteMany({ key: 'dup-lock' });
        await ensureNotificationIndexes(mongoose.connection.db, { execute: true });
    });

    await check('successful pending registration without an outbox row is recovered', async () => {
        const created = await registerPending('recover1');
        await NotificationOutbox.deleteMany({ registrationRequestId: created.registrationRequestId });
        await NotificationRecoveryCursor.deleteMany({});
        const summary = await recoverMissingRegistrationNotifications({ batchSize: 20 });
        assert.equal(summary.recovered >= 1, true);
        const rows = await NotificationOutbox.find({ registrationRequestId: created.registrationRequestId });
        assert.equal(rows.length, 1);
        assert.equal(rows[0].idempotencyKey, `registration_submitted:${created.registrationRequestId}`);
        assert.equal(rows[0].recipientRole, 'trainer');
        assert.equal(String(rows[0].recipientUserId), String(trainer._id));
    });

    await check('registration with an existing event is not duplicated', async () => {
        const created = await registerPending('recover2');
        await NotificationRecoveryCursor.deleteMany({});
        await recoverMissingRegistrationNotifications({ batchSize: 50 });
        const count = await NotificationOutbox.countDocuments({
            registrationRequestId: created.registrationRequestId,
        });
        assert.equal(count, 1);
    });

    await check('failed registration is not recovered', async () => {
        const beforeRequests = await ClientRegistrationRequest.countDocuments();
        const beforeEvents = await NotificationOutbox.countDocuments({ type: 'registration_submitted' });
        const raw = await makeInvite('recoverfail');
        await assert.rejects(() =>
            clientProspectInvitationService.registerFromProspectInvitation(raw, {
                firstName: 'Fail',
                lastName: 'Recover',
                email: `notify-rec-fail-${suffix}@test.com`,
                primaryFitnessGoal: 'general_fitness',
                injuryAreaOptionIds: [new mongoose.Types.ObjectId().toString()],
            })
        );
        await NotificationRecoveryCursor.deleteMany({});
        await recoverMissingRegistrationNotifications({ batchSize: 50 });
        assert.equal(await ClientRegistrationRequest.countDocuments(), beforeRequests);
        assert.equal(await NotificationOutbox.countDocuments({ type: 'registration_submitted' }), beforeEvents);
    });

    await check('approved registration is not recovered', async () => {
        const created = await registerPending('recoverappr');
        await NotificationOutbox.deleteMany({ registrationRequestId: created.registrationRequestId });
        await clientRegistrationRequestService.approve(
            String(created.registrationRequestId),
            String(trainer._id)
        );
        const request = await ClientRegistrationRequest.findById(created.registrationRequestId);
        assert.equal(request.approvalStatus, CLIENT_REGISTRATION_REQUEST_STATUS.APPROVED);
        await NotificationRecoveryCursor.deleteMany({});
        await recoverMissingRegistrationNotifications({ batchSize: 50 });
        assert.equal(
            await NotificationOutbox.countDocuments({ registrationRequestId: created.registrationRequestId }),
            0
        );
    });

    await check('normal registration and recovery racing still create one event', async () => {
        const raw = await makeInvite('recoverrace');
        const created = await clientProspectInvitationService.registerFromProspectInvitation(raw, {
            firstName: 'Race',
            lastName: 'Recover',
            email: `notify-rec-race-${suffix}@test.com`,
            primaryFitnessGoal: 'general_fitness',
        });
        await NotificationOutbox.deleteMany({ registrationRequestId: created.registrationRequestId });
        const request = await ClientRegistrationRequest.findById(created.registrationRequestId);
        await NotificationRecoveryCursor.deleteMany({});
        await Promise.all([
            recoverMissingRegistrationNotifications({ batchSize: 50 }),
            recoverMissingRegistrationNotifications({ batchSize: 50 }),
        ]);
        const { enqueueRegistrationSubmitted } = await import('../src/modules/notifications/notification.outbox.service.js');
        await enqueueRegistrationSubmitted(request);
        assert.equal(
            await NotificationOutbox.countDocuments({ registrationRequestId: created.registrationRequestId }),
            1
        );
    });

    await check('recovery handles more records than one batch', async () => {
        const created = [];
        for (let index = 0; index < 5; index += 1) {
            const row = await registerPending(`batch${index}`);
            created.push(row.registrationRequestId);
            await NotificationOutbox.deleteMany({ registrationRequestId: row.registrationRequestId });
        }
        await NotificationRecoveryCursor.deleteMany({});
        const summary = await recoverMissingRegistrationNotifications({ batchSize: 2 });
        assert.equal(summary.batches > 1, true);
        for (const requestId of created) {
            assert.equal(await NotificationOutbox.countDocuments({ registrationRequestId: requestId }), 1);
        }
    });

    await check('recovery can resume after interruption', async () => {
        const created = [];
        for (let index = 0; index < 3; index += 1) {
            const row = await registerPending(`resume${index}`);
            created.push(row.registrationRequestId);
            await NotificationOutbox.deleteMany({ registrationRequestId: row.registrationRequestId });
        }
        await NotificationRecoveryCursor.deleteMany({});
        const first = await recoverMissingRegistrationNotifications({ batchSize: 1, maxBatches: 1 });
        assert.equal(first.scanned, 1);
        const cursor = await NotificationRecoveryCursor.findOne({ key: 'registration-submitted-recovery' });
        assert.ok(cursor?.lastRequestId);
        await recoverMissingRegistrationNotifications({ batchSize: 2 });
        for (const requestId of created) {
            assert.equal(await NotificationOutbox.countDocuments({ registrationRequestId: requestId }), 1);
        }
    });

    await check('recovery respects the execution budget', async () => {
        const created = await registerPending('budgetrec');
        await NotificationOutbox.deleteMany({ registrationRequestId: created.registrationRequestId });
        await NotificationRecoveryCursor.deleteMany({});
        const summary = await recoverMissingRegistrationNotifications({
            batchSize: 10,
            deadlineAt: Date.now() - 1,
        });
        assert.equal(summary.stoppedForBudget, true);
        assert.equal(summary.recovered, 0);
        assert.equal(
            await NotificationOutbox.countDocuments({ registrationRequestId: created.registrationRequestId }),
            0
        );
        await recoverMissingRegistrationNotifications({ batchSize: 10 });
        assert.equal(
            await NotificationOutbox.countDocuments({ registrationRequestId: created.registrationRequestId }),
            1
        );
    });

    await check('worker runs recovery before drain and reports stage failures', async () => {
        const order = [];
        const success = await runNotificationJobs({
            recoverFn: async () => {
                order.push('recovery');
                return { recovered: 0, stoppedForBudget: false };
            },
            enqueueFn: async () => {
                order.push('subscription');
                return { scanned: 0, enqueued: 0, stoppedForBudget: false };
            },
            drainFn: async () => {
                order.push('drain');
                return { claimed: 0, stoppedForBudget: false };
            },
        });
        assert.deepEqual(order, ['recovery', 'subscription', 'drain']);
        assert.equal(success.ok, true);

        const recoveryFailed = await runNotificationJobs({
            recoverFn: async () => {
                throw new Error('recovery boom');
            },
            enqueueFn: async () => ({ scanned: 0, enqueued: 0, stoppedForBudget: false }),
            drainFn: async () => ({ claimed: 0, stoppedForBudget: false }),
        });
        assert.equal(recoveryFailed.ok, false);
        assert.deepEqual(recoveryFailed.failures, ['recovery']);
        assert.equal(recoveryFailed.stages.includes('drain'), true);

        const drainFailed = await runNotificationJobs({
            recoverFn: async () => ({ recovered: 0, stoppedForBudget: false }),
            enqueueFn: async () => ({ scanned: 0, enqueued: 0, stoppedForBudget: false }),
            drainFn: async () => {
                throw new Error('drain boom');
            },
        });
        assert.equal(drainFailed.ok, false);
        assert.deepEqual(drainFailed.failures, ['drain']);
    });

    await check('subscription scan stops when the execution budget is exhausted', async () => {
        const summary = await enqueueDueSubscriptionNotifications(now, { deadlineAt: Date.now() - 1 });
        assert.equal(summary.stoppedForBudget, true);
        assert.equal(summary.scanned, 0);
    });

    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const spinUntil = async (deadlineAt) => {
        while (Date.now() < deadlineAt) await sleep(5);
    };

    await check('recovery budget does not prevent subscription scanning', async () => {
        const order = [];
        const result = await runNotificationJobs({
            timeBudgetMs: 400,
            recoverFn: async ({ deadlineAt }) => {
                order.push('recovery');
                await spinUntil(deadlineAt);
                return { recovered: 0, scanned: 0, stoppedForBudget: true, completedPass: false };
            },
            enqueueFn: async (_now, { deadlineAt }) => {
                order.push('subscription');
                assert.equal(Date.now() < deadlineAt, true);
                return { scanned: 1, enqueued: 1, stoppedForBudget: false, completedPass: true };
            },
            drainFn: async () => {
                order.push('drain');
                return { claimed: 0, sent: 0, skipped: 0, retried: 0, stoppedForBudget: false };
            },
        });
        assert.deepEqual(order, ['recovery', 'subscription', 'drain']);
        assert.equal(result.subscription.scanned, 1);
        assert.equal(result.recovery.stoppedForBudget, true);
    });

    await check('subscription budget does not prevent outbox draining', async () => {
        const order = [];
        const result = await runNotificationJobs({
            timeBudgetMs: 400,
            recoverFn: async () => ({ recovered: 0, stoppedForBudget: false, completedPass: true }),
            enqueueFn: async (_now, { deadlineAt }) => {
                order.push('subscription');
                await spinUntil(deadlineAt);
                return { scanned: 1, enqueued: 0, stoppedForBudget: true, completedPass: false };
            },
            drainFn: async ({ timeBudgetMs }) => {
                order.push('drain');
                assert.equal(timeBudgetMs > 0, true);
                return { claimed: 1, sent: 1, skipped: 0, retried: 0, stoppedForBudget: false };
            },
        });
        assert.deepEqual(order, ['subscription', 'drain']);
        assert.equal(result.delivery.claimed, 1);
        assert.equal(result.subscription.stoppedForBudget, true);
    });

    await check('worker respects its maximum execution budget', async () => {
        const started = Date.now();
        await runNotificationJobs({
            timeBudgetMs: 250,
            recoverFn: async ({ deadlineAt }) => {
                await spinUntil(deadlineAt);
                return { recovered: 0, stoppedForBudget: true, completedPass: false };
            },
            enqueueFn: async (_now, { deadlineAt }) => {
                await spinUntil(deadlineAt);
                return { scanned: 0, enqueued: 0, stoppedForBudget: true, completedPass: false };
            },
            drainFn: async ({ timeBudgetMs }) => {
                await sleep(Math.min(timeBudgetMs, 250));
                return { claimed: 0, stoppedForBudget: timeBudgetMs <= 0 };
            },
        });
        assert.equal(Date.now() - started < 2000, true);
        assert.equal(allocateStageBudgets(20000).drainReserveMs > 0, true);
        assert.equal(allocateStageBudgets(20000).scanReserveMs > 0, true);
        assert.equal(allocateStageBudgets(20000).recoveryMaxMs < 20000, true);
    });

    await check('unused stage time can be reused by later stages', async () => {
        let scanWindowMs = 0;
        let drainBudgetMs = 0;
        const budgets = allocateStageBudgets(1000);
        await runNotificationJobs({
            timeBudgetMs: 1000,
            recoverFn: async () => ({ recovered: 0, stoppedForBudget: false, completedPass: true }),
            enqueueFn: async (_now, { deadlineAt }) => {
                scanWindowMs = deadlineAt - Date.now();
                return { scanned: 0, enqueued: 0, stoppedForBudget: false, completedPass: true };
            },
            drainFn: async ({ timeBudgetMs }) => {
                drainBudgetMs = timeBudgetMs;
                return { claimed: 0, stoppedForBudget: false };
            },
            repairFn: async () => ({ scanned: 0, repaired: 0, stoppedForBudget: false }),
        });
        assert.equal(scanWindowMs > budgets.scanReserveMs, true);
        assert.equal(drainBudgetMs >= budgets.drainReserveMs, true);
    });

    await check('due worker claims only due jobs and leaves future jobs pending', async () => {
        await NotificationScheduledSubscription.updateMany(
            { status: { $in: [SCHEDULED_JOB_STATUSES.PENDING, SCHEDULED_JOB_STATUSES.FAILED] } },
            { $set: { status: SCHEDULED_JOB_STATUSES.CANCELLED } }
        );
        const client = await makeClient('dueonly', 3);
        await NotificationOutbox.deleteMany({ clientId: client._id });
        const future = await NotificationScheduledSubscription.countDocuments({
            subscriptionId: client.subscriptionId,
            status: SCHEDULED_JOB_STATUSES.PENDING,
            scheduledAt: { $gt: now },
        });
        assert.equal(future > 0, true);
        const summary = await processDueScheduledNotifications({ now, maxJobs: 50 });
        assert.equal(summary.claimed >= 1, true);
        const today = await NotificationOutbox.countDocuments({
            clientId: client._id,
            utcDate: now.toISOString().slice(0, 10),
        });
        assert.equal(today, 1);
        const stillFuture = await NotificationScheduledSubscription.countDocuments({
            subscriptionId: client.subscriptionId,
            status: SCHEDULED_JOB_STATUSES.PENDING,
            scheduledAt: { $gt: now },
        });
        assert.equal(stillFuture, future);
    });

    await check('repeated due processing does not duplicate outbox rows', async () => {
        await NotificationScheduledSubscription.updateMany(
            { status: { $in: [SCHEDULED_JOB_STATUSES.PENDING, SCHEDULED_JOB_STATUSES.FAILED] } },
            { $set: { status: SCHEDULED_JOB_STATUSES.CANCELLED } }
        );
        const client = await makeClient('duecrash', 0);
        await NotificationOutbox.deleteMany({ clientId: client._id });
        await processDueScheduledNotifications({ now, maxJobs: 20 });
        await processDueScheduledNotifications({ now, maxJobs: 20 });
        assert.equal(
            await NotificationOutbox.countDocuments({
                clientId: client._id,
                utcDate: now.toISOString().slice(0, 10),
            }),
            1
        );
    });

    await check('cancelled or missing subscriptions do not produce notifications', async () => {
        await NotificationScheduledSubscription.updateMany(
            { status: { $in: [SCHEDULED_JOB_STATUSES.PENDING, SCHEDULED_JOB_STATUSES.FAILED] } },
            { $set: { status: SCHEDULED_JOB_STATUSES.CANCELLED } }
        );
        const client = await makeClient('duecancelled', 0);
        await ClientSubscription.updateOne(
            { _id: client.subscriptionId },
            { $set: { status: 'cancelled' } }
        );
        await NotificationOutbox.deleteMany({ clientId: client._id });
        await processDueScheduledNotifications({ now, maxJobs: 20 });
        assert.equal(await NotificationOutbox.countDocuments({ clientId: client._id }), 0);
        const job = await NotificationScheduledSubscription.findOne({
            subscriptionId: client.subscriptionId,
            scheduledUtcDate: now.toISOString().slice(0, 10),
        });
        assert.equal(job.status, SCHEDULED_JOB_STATUSES.CANCELLED);
    });

    await check('updated subscription end dates invalidate obsolete jobs', async () => {
        const client = await makeClient('dueupdated', 0);
        const subscription = await ClientSubscription.findById(client.subscriptionId);
        subscription.endDate = utcDate(10);
        await subscription.save();
        await syncSubscriptionSchedule(subscription);
        await NotificationOutbox.deleteMany({ clientId: client._id });
        await processDueScheduledNotifications({ now, maxJobs: 50 });
        assert.equal(
            await NotificationOutbox.countDocuments({
                clientId: client._id,
                type: 'subscription_expires_today',
            }),
            0
        );
        const obsolete = await NotificationScheduledSubscription.findOne({
            subscriptionId: client.subscriptionId,
            type: 'subscription_expires_today',
            scheduledUtcDate: now.toISOString().slice(0, 10),
        });
        assert.equal(obsolete.status, SCHEDULED_JOB_STATUSES.CANCELLED);
    });

    await check('concurrent due workers do not process the same job twice', async () => {
        await NotificationScheduledSubscription.updateMany(
            { status: { $in: [SCHEDULED_JOB_STATUSES.PENDING, SCHEDULED_JOB_STATUSES.FAILED] } },
            { $set: { status: SCHEDULED_JOB_STATUSES.CANCELLED } }
        );
        const client = await makeClient('duerace', 0);
        await NotificationOutbox.deleteMany({ clientId: client._id });
        await Promise.all([
            processDueScheduledNotifications({ now, maxJobs: 20 }),
            processDueScheduledNotifications({ now, maxJobs: 20 }),
        ]);
        assert.equal(
            await NotificationOutbox.countDocuments({
                clientId: client._id,
                utcDate: now.toISOString().slice(0, 10),
            }),
            1
        );
    });

    await check('stale subscription worker cannot overwrite newer progress', async () => {
        const newerId = new mongoose.Types.ObjectId();
        await NotificationSubscriptionCursor.updateOne(
            { key: SUBSCRIPTION_SCAN_CURSOR_KEY },
            {
                $set: {
                    lastClientId: newerId,
                    owner: 'newer-owner',
                    lockedUntil: new Date(Date.now() + 60000),
                },
            },
            { upsert: true }
        );
        const saved = await saveSubscriptionScanCursor(new mongoose.Types.ObjectId(), 'stale-owner');
        assert.equal(saved, false);
        const cursor = await NotificationSubscriptionCursor.findOne({ key: SUBSCRIPTION_SCAN_CURSOR_KEY });
        assert.equal(String(cursor.lastClientId), String(newerId));
        await NotificationSubscriptionCursor.deleteMany({});
    });

    await check('concurrent recovery attempts keep one owner and one event', async () => {
        const created = await registerPending('recoverlease');
        await NotificationOutbox.deleteMany({ registrationRequestId: created.registrationRequestId });
        await NotificationRecoveryCursor.deleteMany({});
        const results = await Promise.all([
            recoverMissingRegistrationNotifications({ batchSize: 50 }),
            recoverMissingRegistrationNotifications({ batchSize: 50 }),
        ]);
        assert.equal(results.filter((entry) => entry.acquired).length >= 1, true);
        assert.equal(
            await NotificationOutbox.countDocuments({ registrationRequestId: created.registrationRequestId }),
            1
        );
    });

    await check('recovery lease expiry allows a later worker to resume', async () => {
        const created = await registerPending('recoverexpiry');
        await NotificationOutbox.deleteMany({ registrationRequestId: created.registrationRequestId });
        await NotificationRecoveryCursor.updateOne(
            { key: REGISTRATION_RECOVERY_CURSOR_KEY },
            {
                $set: {
                    lastRequestId: null,
                    owner: 'held-owner',
                    lockedUntil: new Date(Date.now() + 60000),
                },
            },
            { upsert: true }
        );
        const blocked = await recoverMissingRegistrationNotifications({ batchSize: 20 });
        assert.equal(blocked.acquired, false);
        assert.equal(
            await NotificationOutbox.countDocuments({ registrationRequestId: created.registrationRequestId }),
            0
        );
        await NotificationRecoveryCursor.updateOne(
            { key: REGISTRATION_RECOVERY_CURSOR_KEY },
            { $set: { lockedUntil: new Date(0), owner: 'held-owner' } }
        );
        const resumed = await recoverMissingRegistrationNotifications({ batchSize: 20 });
        assert.equal(resumed.acquired, true);
        assert.equal(
            await NotificationOutbox.countDocuments({ registrationRequestId: created.registrationRequestId }),
            1
        );
    });

    await check('stale recovery owner cannot update cursor progress', async () => {
        const newerId = new mongoose.Types.ObjectId();
        await NotificationRecoveryCursor.updateOne(
            { key: REGISTRATION_RECOVERY_CURSOR_KEY },
            {
                $set: {
                    lastRequestId: newerId,
                    owner: 'newer-recovery',
                    lockedUntil: new Date(Date.now() + 60000),
                },
            },
            { upsert: true }
        );
        const saved = await saveRegistrationRecoveryCursor(null, 'stale-recovery');
        assert.equal(saved, false);
        const cursor = await NotificationRecoveryCursor.findOne({ key: REGISTRATION_RECOVERY_CURSOR_KEY });
        assert.equal(String(cursor.lastRequestId), String(newerId));
        await NotificationRecoveryCursor.deleteMany({});
    });

    await check('recovery crash after enqueue before cursor advancement stays idempotent', async () => {
        const created = await registerPending('recovercrash');
        await NotificationOutbox.deleteMany({ registrationRequestId: created.registrationRequestId });
        const request = await ClientRegistrationRequest.findById(created.registrationRequestId);
        await enqueueRegistrationSubmitted(request);
        await NotificationRecoveryCursor.deleteMany({});
        await recoverMissingRegistrationNotifications({ batchSize: 50 });
        assert.equal(
            await NotificationOutbox.countDocuments({ registrationRequestId: created.registrationRequestId }),
            1
        );
        const leased = await acquireCursorLease(
            NotificationRecoveryCursor,
            REGISTRATION_RECOVERY_CURSOR_KEY,
            'post-crash-owner'
        );
        assert.ok(leased);
        await NotificationRecoveryCursor.updateOne(
            { key: REGISTRATION_RECOVERY_CURSOR_KEY, owner: 'post-crash-owner' },
            { $set: { owner: null, lockedUntil: new Date(0) } }
        );
    });

    await check('outbox drain still runs after earlier stages exhaust their budgets', async () => {
        const client = await makeClient('drainfair', 0);
        await NotificationOutbox.deleteMany({ clientId: client._id });
        await NotificationOutbox.create({
            idempotencyKey: `drain-fair:${client._id}`,
            type: 'subscription_expires_today',
            recipientUserId: trainer._id,
            recipientRole: 'trainer',
            clientId: client._id,
            utcDate: now.toISOString().slice(0, 10),
            status: OUTBOX_STATUSES.PENDING,
            nextRetryAt: new Date(),
        });
        const result = await runNotificationJobs({
            timeBudgetMs: 800,
            recoverFn: async ({ deadlineAt }) => {
                await spinUntil(deadlineAt);
                return { recovered: 0, stoppedForBudget: true, completedPass: false };
            },
            enqueueFn: async (_now, { deadlineAt }) => {
                await spinUntil(deadlineAt);
                return { scanned: 0, enqueued: 0, stoppedForBudget: true, completedPass: false };
            },
        });
        assert.equal(result.stages.includes('drain'), true);
        assert.equal(result.delivery.claimed >= 1, true);
        const row = await NotificationOutbox.findOne({ idempotencyKey: `drain-fair:${client._id}` });
        assert.notEqual(row.status, OUTBOX_STATUSES.PENDING);
        assert.equal(result.ok, true);
    });

    await check('retry rows still wait for nextRetryAt and claim ownership remains enforced', async () => {
        const client = await makeClient('retrykeep', 0);
        const row = await NotificationOutbox.create({
            idempotencyKey: `retry-keep:${client._id}`,
            type: 'subscription_expires_today',
            recipientUserId: trainer._id,
            recipientRole: 'trainer',
            clientId: client._id,
            utcDate: now.toISOString().slice(0, 10),
            status: OUTBOX_STATUSES.FAILED,
            attempts: 1,
            nextRetryAt: new Date(Date.now() + 60 * 60 * 1000),
        });
        await processOutboxDrain({ now, batchSize: 10, timeBudgetMs: 2000 });
        const waiting = await NotificationOutbox.findById(row._id);
        assert.equal(waiting.status, OUTBOX_STATUSES.FAILED);
        waiting.nextRetryAt = new Date(Date.now() - 1000);
        waiting.status = OUTBOX_STATUSES.PROCESSING;
        waiting.claimOwner = 'owner-a';
        waiting.claimedAt = new Date();
        waiting.attempts = 1;
        await waiting.save();
        const lost = await markSent(row._id, 'owner-b');
        assert.equal(lost.matchedCount, 0);
        const stillOwned = await NotificationOutbox.findById(row._id);
        assert.equal(stillOwned.status, OUTBOX_STATUSES.PROCESSING);
        assert.equal(stillOwned.claimOwner, 'owner-a');
    });

    await check('failed scheduled enqueue remains retryable and is not completed', async () => {
        await NotificationScheduledSubscription.updateMany(
            { status: { $in: [SCHEDULED_JOB_STATUSES.PENDING, SCHEDULED_JOB_STATUSES.FAILED] } },
            { $set: { status: SCHEDULED_JOB_STATUSES.CANCELLED } }
        );
        const client = await makeClient('duefail', 0);
        await NotificationOutbox.deleteMany({ clientId: client._id });
        const failed = await processDueScheduledNotifications({
            now,
            maxJobs: 1,
            enqueueFn: async () => {
                throw new Error('enqueue failed');
            },
        });
        assert.equal(failed.retried, 1);
        const job = await NotificationScheduledSubscription.findOne({
            subscriptionId: client.subscriptionId,
            scheduledUtcDate: now.toISOString().slice(0, 10),
        });
        assert.equal(job.status, SCHEDULED_JOB_STATUSES.FAILED);
        assert.equal(await NotificationOutbox.countDocuments({ clientId: client._id }), 0);
        job.nextRetryAt = new Date(now.getTime() - 1000);
        await job.save();
        const retried = await processDueScheduledNotifications({ now, maxJobs: 20 });
        assert.equal(retried.completed >= 1, true);
        assert.equal(
            await NotificationOutbox.countDocuments({
                clientId: client._id,
                utcDate: now.toISOString().slice(0, 10),
            }),
            1
        );
    });

    await check('stale processing scheduled jobs can be recovered', async () => {
        await NotificationScheduledSubscription.updateMany(
            { status: { $in: [SCHEDULED_JOB_STATUSES.PENDING, SCHEDULED_JOB_STATUSES.FAILED] } },
            { $set: { status: SCHEDULED_JOB_STATUSES.CANCELLED } }
        );
        const client = await makeClient('duestale', 0);
        await NotificationOutbox.deleteMany({ clientId: client._id });
        await NotificationScheduledSubscription.updateOne(
            {
                subscriptionId: client.subscriptionId,
                scheduledUtcDate: now.toISOString().slice(0, 10),
            },
            {
                $set: {
                    status: SCHEDULED_JOB_STATUSES.PROCESSING,
                    claimedAt: new Date(now.getTime() - 6 * 60 * 1000),
                    claimOwner: 'stale-owner',
                },
            }
        );
        await processDueScheduledNotifications({ now, maxJobs: 20 });
        const job = await NotificationScheduledSubscription.findOne({
            subscriptionId: client.subscriptionId,
            scheduledUtcDate: now.toISOString().slice(0, 10),
        });
        assert.equal(job.status, SCHEDULED_JOB_STATUSES.COMPLETED);
        assert.equal(
            await NotificationOutbox.countDocuments({
                clientId: client._id,
                utcDate: now.toISOString().slice(0, 10),
            }),
            1
        );
    });

    await check('due worker uses a bounded batch and the due-job index', async () => {
        await NotificationScheduledSubscription.updateMany(
            { status: { $in: [SCHEDULED_JOB_STATUSES.PENDING, SCHEDULED_JOB_STATUSES.FAILED] } },
            { $set: { status: SCHEDULED_JOB_STATUSES.CANCELLED } }
        );
        const client = await makeClient('duebatch', 0);
        const explained = await NotificationScheduledSubscription.find({
            status: { $in: [SCHEDULED_JOB_STATUSES.PENDING, SCHEDULED_JOB_STATUSES.FAILED] },
            scheduledAt: { $lte: now },
            nextRetryAt: { $lte: now },
        })
            .sort({ scheduledAt: 1, createdAt: 1 })
            .limit(25)
            .explain('executionStats');
        const plan = JSON.stringify(explained.queryPlanner?.winningPlan || explained);
        assert.equal(plan.includes('notification_scheduled_subscription_due') || plan.includes('IXSCAN'), true);
        const summary = await processDueScheduledNotifications({ now, batchSize: 1, maxJobs: 1 });
        assert.equal(summary.claimed <= 1, true);
        assert.equal(summary.scanned <= 1, true);
        assert.ok(client.subscriptionId);
    });

    await check('subscription cursor save and reset require the current lease owner', async () => {
        const owner = 'scan-owner-current';
        await NotificationSubscriptionCursor.deleteMany({});
        const leased = await acquireCursorLease(
            NotificationSubscriptionCursor,
            SUBSCRIPTION_SCAN_CURSOR_KEY,
            owner
        );
        assert.ok(leased);
        const saved = await saveSubscriptionScanCursor(new mongoose.Types.ObjectId(), owner, '2026-12-18');
        assert.equal(saved, true);
        const staleSave = await saveSubscriptionScanCursor(null, 'scan-owner-stale', null);
        assert.equal(staleSave, false);
        const cursor = await NotificationSubscriptionCursor.findOne({ key: SUBSCRIPTION_SCAN_CURSOR_KEY });
        assert.equal(cursor.scanDate, '2026-12-18');
        await releaseCursorLease(NotificationSubscriptionCursor, SUBSCRIPTION_SCAN_CURSOR_KEY, owner);
    });

    await check('successful recovery enqueue advances the cursor', async () => {
        const created = await registerPending('recoveradvance');
        await NotificationOutbox.deleteMany({ registrationRequestId: created.registrationRequestId });
        const previous = await ClientRegistrationRequest.findOne({
            _id: { $lt: created.registrationRequestId },
            approvalStatus: CLIENT_REGISTRATION_REQUEST_STATUS.PENDING,
            trainerId: { $ne: null },
        })
            .sort({ _id: -1 })
            .select('_id')
            .lean();
        await NotificationRecoveryCursor.deleteMany({});
        if (previous) {
            await NotificationRecoveryCursor.create({
                key: REGISTRATION_RECOVERY_CURSOR_KEY,
                lastRequestId: previous._id,
            });
        }
        const summary = await recoverMissingRegistrationNotifications({ batchSize: 1, maxBatches: 1 });
        assert.equal(summary.recovered, 1);
        const cursor = await NotificationRecoveryCursor.findOne({ key: REGISTRATION_RECOVERY_CURSOR_KEY });
        assert.equal(String(cursor?.lastRequestId), String(created.registrationRequestId));
        assert.equal(
            await NotificationOutbox.countDocuments({ registrationRequestId: created.registrationRequestId }),
            1
        );
    });

    await check('existing recovery row allows safe cursor advancement', async () => {
        const created = await registerPending('recoverexisting');
        await NotificationRecoveryCursor.deleteMany({});
        const before = await NotificationOutbox.countDocuments({
            registrationRequestId: created.registrationRequestId,
        });
        assert.equal(before, 1);
        const summary = await recoverMissingRegistrationNotifications({ batchSize: 50 });
        assert.equal(summary.existing >= 1, true);
        assert.equal(
            await NotificationOutbox.countDocuments({ registrationRequestId: created.registrationRequestId }),
            1
        );
    });

    await check('recovery enqueue failure leaves the cursor before the failed registration', async () => {
        const first = await registerPending('recoverfail1');
        const second = await registerPending('recoverfail2');
        await NotificationOutbox.deleteMany({
            registrationRequestId: { $in: [first.registrationRequestId, second.registrationRequestId] },
        });
        await NotificationRecoveryCursor.deleteMany({});
        let calls = 0;
        const failed = await recoverMissingRegistrationNotifications({
            batchSize: 50,
            enqueueFn: async (request) => {
                calls += 1;
                if (String(request._id) === String(second.registrationRequestId) || calls > 20) {
                    throw new Error('enqueue failed');
                }
                return enqueueRegistrationSubmitted(request);
            },
        });
        assert.equal(failed.enqueueFailed, true);
        const cursor = await NotificationRecoveryCursor.findOne({ key: REGISTRATION_RECOVERY_CURSOR_KEY });
        assert.notEqual(String(cursor?.lastRequestId || ''), String(second.registrationRequestId));
        assert.equal(
            await NotificationOutbox.countDocuments({ registrationRequestId: second.registrationRequestId }),
            0
        );

        const retried = await recoverMissingRegistrationNotifications({ batchSize: 50 });
        assert.equal(retried.enqueueFailed, false);
        assert.equal(
            await NotificationOutbox.countDocuments({ registrationRequestId: second.registrationRequestId }),
            1
        );
        assert.equal(
            await NotificationOutbox.countDocuments({ registrationRequestId: first.registrationRequestId }),
            1
        );
    });

    await check('concurrent recovery retries still create one outbox row', async () => {
        const created = await registerPending('recoverretryrace');
        await NotificationOutbox.deleteMany({ registrationRequestId: created.registrationRequestId });
        await NotificationRecoveryCursor.deleteMany({});
        await Promise.all([
            recoverMissingRegistrationNotifications({ batchSize: 50 }),
            recoverMissingRegistrationNotifications({ batchSize: 50 }),
        ]);
        assert.equal(
            await NotificationOutbox.countDocuments({ registrationRequestId: created.registrationRequestId }),
            1
        );
    });

    await check('subscription creation schedules the expected notification jobs', async () => {
        const client = await User.create({
            firstName: 'Life',
            lastName: 'Create',
            email: `notify-lifecreate-${suffix}@test.com`,
            password,
            role: 'client',
            trainer: trainer._id,
            isActive: true,
        });
        const created = await clientSubscriptionService.createSubscription({
            trainerId: String(trainer._id),
            clientId: String(client._id),
            packageDuration: '1_month',
        });
        const subscription = await ClientSubscription.findById(created.id || created._id);
        const jobs = await NotificationScheduledSubscription.find({ subscriptionId: subscription._id });
        const desired = buildDesiredSubscriptionJobs(subscription);
        assert.equal(jobs.length, desired.length);
        assert.equal(desired.length > 0, true);
        assert.equal(desired.every((job) => job.scheduledUtcDate >= now.toISOString().slice(0, 10)), true);
        assert.equal(jobs.every((job) => job.status === SCHEDULED_JOB_STATUSES.PENDING), true);
        assert.equal(await NotificationOutbox.countDocuments({ subscriptionId: subscription._id }), 0);
    });

    await check('duration update cancels obsolete pending jobs and writes the new schedule', async () => {
        const client = await User.create({
            firstName: 'Life',
            lastName: 'Update',
            email: `notify-lifeupdate-${suffix}@test.com`,
            password,
            role: 'client',
            trainer: trainer._id,
            isActive: true,
        });
        const created = await clientSubscriptionService.createSubscription({
            trainerId: String(trainer._id),
            clientId: String(client._id),
            packageDuration: '1_month',
        });
        const subscriptionId = created.id || created._id;
        const before = await NotificationScheduledSubscription.find({
            subscriptionId,
            status: SCHEDULED_JOB_STATUSES.PENDING,
        });
        const completed = before[0];
        completed.status = SCHEDULED_JOB_STATUSES.COMPLETED;
        await completed.save();
        await clientSubscriptionService.updateSubscription({
            trainerId: String(trainer._id),
            clientId: String(client._id),
            packageDuration: '3_months',
        });
        const afterCompleted = await NotificationScheduledSubscription.findById(completed._id);
        assert.equal(afterCompleted.status, SCHEDULED_JOB_STATUSES.COMPLETED);
        const updated = await ClientSubscription.findById(subscriptionId);
        const desired = buildDesiredSubscriptionJobs(updated);
        const pending = await NotificationScheduledSubscription.find({
            subscriptionId,
            status: SCHEDULED_JOB_STATUSES.PENDING,
        });
        const desiredPending = desired.filter(
            (job) =>
                job.scheduledUtcDate !== completed.scheduledUtcDate || job.type !== completed.type
        );
        assert.equal(pending.length, desiredPending.length);
        assert.equal(
            pending.every(
                (job) =>
                    new Date(job.expectedEndDate).toISOString().slice(0, 10) ===
                    new Date(updated.endDate).toISOString().slice(0, 10)
            ),
            true
        );
        const beforeCount = await NotificationScheduledSubscription.countDocuments({ subscriptionId });
        await syncSubscriptionSchedule(updated);
        assert.equal(
            await NotificationScheduledSubscription.countDocuments({ subscriptionId }),
            beforeCount
        );
    });

    await check('cancellation cancels pending jobs and keeps completed history', async () => {
        const client = await User.create({
            firstName: 'Life',
            lastName: 'Cancel',
            email: `notify-lifecancel-${suffix}@test.com`,
            password,
            role: 'client',
            trainer: trainer._id,
            isActive: true,
        });
        const created = await clientSubscriptionService.createSubscription({
            trainerId: String(trainer._id),
            clientId: String(client._id),
            packageDuration: '1_month',
        });
        const subscriptionId = created.id || created._id;
        const first = await NotificationScheduledSubscription.findOne({ subscriptionId }).sort({ scheduledAt: 1 });
        first.status = SCHEDULED_JOB_STATUSES.COMPLETED;
        await first.save();
        await clientSubscriptionService.cancelSubscription({
            trainerId: String(trainer._id),
            clientId: String(client._id),
        });
        assert.equal(
            (await NotificationScheduledSubscription.findById(first._id)).status,
            SCHEDULED_JOB_STATUSES.COMPLETED
        );
        assert.equal(
            await NotificationScheduledSubscription.countDocuments({
                subscriptionId,
                status: { $in: [SCHEDULED_JOB_STATUSES.PENDING, SCHEDULED_JOB_STATUSES.FAILED] },
            }),
            0
        );
    });

    await check('first seven days modification restriction remains enforced', async () => {
        const client = await User.create({
            firstName: 'Life',
            lastName: 'Window',
            email: `notify-lifewindow-${suffix}@test.com`,
            password,
            role: 'client',
            trainer: trainer._id,
            isActive: true,
        });
        const startDate = utcDate(-8);
        const subscription = await ClientSubscription.create({
            trainerId: trainer._id,
            clientId: client._id,
            packageDuration: '1_month',
            startDate,
            endDate: utcDate(20),
            status: 'active',
        });
        await syncSubscriptionSchedule(subscription);
        await assert.rejects(
            () =>
                clientSubscriptionService.updateSubscription({
                    trainerId: String(trainer._id),
                    clientId: String(client._id),
                    packageDuration: '3_months',
                    now,
                }),
            (error) => error?.statusCode === 409
        );
        const pending = await NotificationScheduledSubscription.countDocuments({
            subscriptionId: subscription._id,
            status: SCHEDULED_JOB_STATUSES.PENDING,
        });
        assert.equal(pending > 0, true);
    });

    const resetRepairCursors = () =>
        NotificationRecoveryCursor.deleteMany({
            key: {
                $in: [
                    SUBSCRIPTION_SCHEDULE_REPAIR_CURSOR_KEY,
                    SUBSCRIPTION_SCHEDULE_JOB_REPAIR_CURSOR_KEY,
                ],
            },
        });

    const seedRepairCursor = async (key, lastRequestId = null) => {
        await NotificationRecoveryCursor.updateOne(
            { key },
            { $set: { lastRequestId, owner: null, lockedUntil: new Date(0) } },
            { upsert: true }
        );
    };

    const activeSubscriptionBefore = (subscriptionId) =>
        ClientSubscription.findOne({ status: 'active', _id: { $lt: subscriptionId } })
            .sort({ _id: -1 })
            .select('_id')
            .lean();

    const sealRepairJobPassCursor = async () => {
        const latestJob = await NotificationScheduledSubscription.findOne({
            status: {
                $in: [SCHEDULED_JOB_STATUSES.PENDING, SCHEDULED_JOB_STATUSES.FAILED],
            },
        })
            .sort({ _id: -1 })
            .select('_id')
            .lean();
        if (latestJob) {
            await seedRepairCursor(SUBSCRIPTION_SCHEDULE_JOB_REPAIR_CURSOR_KEY, latestJob._id);
        }
    };

    const sealRepairSubscriptionPassCursor = async () => {
        const latestSub = await ClientSubscription.findOne({ status: 'active' })
            .sort({ _id: -1 })
            .select('_id')
            .lean();
        if (latestSub) {
            await seedRepairCursor(SUBSCRIPTION_SCHEDULE_REPAIR_CURSOR_KEY, latestSub._id);
        }
    };

    await check('repair restores a missing schedule without duplicating jobs', async () => {
        const client = await makeClient('repairmiss', 4);
        await NotificationScheduledSubscription.deleteMany({ subscriptionId: client.subscriptionId });
        await resetRepairCursors();
        const previous = await activeSubscriptionBefore(client.subscriptionId);
        if (previous) {
            await seedRepairCursor(SUBSCRIPTION_SCHEDULE_REPAIR_CURSOR_KEY, previous._id);
        }
        await sealRepairJobPassCursor();
        const first = await repairSubscriptionSchedules({ batchSize: 5, maxBatches: 4 });
        assert.equal(first.repaired >= 1, true);
        const count = await NotificationScheduledSubscription.countDocuments({
            subscriptionId: client.subscriptionId,
        });
        assert.equal(count > 0, true);
        await sealRepairSubscriptionPassCursor();
        await sealRepairJobPassCursor();
        await repairSubscriptionSchedules({ batchSize: 5, maxBatches: 4 });
        assert.equal(
            await NotificationScheduledSubscription.countDocuments({
                subscriptionId: client.subscriptionId,
            }),
            count
        );
    });

    await check('repair indexes are declared for pagination and lease ownership', async () => {
        const result = await ensureNotificationIndexes(mongoose.connection.db, { execute: true });
        for (const name of [
            'client_subscription_status_id',
            'notification_scheduled_subscription_status_id',
            'notification_recovery_cursor_lease',
            'notification_scheduled_subscription_due',
            'notification_scheduled_subscription_stale',
        ]) {
            assert.equal(
                result.indexes.some(
                    (entry) => entry.name === name && ['created', 'already-existing'].includes(entry.state)
                ),
                true,
                name
            );
        }
    });

    await check('large multi-batch repair resumes from the stored cursor', async () => {
        await resetRepairCursors();
        const clients = [];
        for (let index = 0; index < 3; index += 1) {
            const client = await makeClient(`repairbatch${index}`, 5);
            await NotificationScheduledSubscription.deleteMany({ subscriptionId: client.subscriptionId });
            clients.push(client);
        }
        const previous = await activeSubscriptionBefore(clients[0].subscriptionId);
        if (previous) {
            await seedRepairCursor(SUBSCRIPTION_SCHEDULE_REPAIR_CURSOR_KEY, previous._id);
        }
        await sealRepairJobPassCursor();
        const paused = await repairSubscriptionSchedules({ batchSize: 1, maxBatches: 2 });
        assert.equal(paused.acquired, true);
        assert.equal(paused.batches >= 2, true);
        assert.equal(paused.completedPass, false);
        const cursor = await NotificationRecoveryCursor.findOne({
            key: SUBSCRIPTION_SCHEDULE_REPAIR_CURSOR_KEY,
        });
        assert.ok(cursor?.lastRequestId);
        const resumed = await repairSubscriptionSchedules({ batchSize: 1, maxBatches: 12 });
        assert.equal(resumed.completedPass, true);
        for (const client of clients) {
            assert.equal(
                await NotificationScheduledSubscription.countDocuments({
                    subscriptionId: client.subscriptionId,
                    status: SCHEDULED_JOB_STATUSES.PENDING,
                }) > 0,
                true
            );
        }
    });

    await check('expired repair lease can be recovered by a later worker', async () => {
        await sealRepairJobPassCursor();
        await NotificationRecoveryCursor.updateOne(
            { key: SUBSCRIPTION_SCHEDULE_REPAIR_CURSOR_KEY },
            {
                $set: {
                    owner: 'expired-repair-owner',
                    lockedUntil: new Date(0),
                    lastRequestId: null,
                },
            },
            { upsert: true }
        );
        const summary = await repairSubscriptionSchedules({ batchSize: 5, maxBatches: 1 });
        assert.equal(summary.acquired, true);
        const cursor = await NotificationRecoveryCursor.findOne({
            key: SUBSCRIPTION_SCHEDULE_REPAIR_CURSOR_KEY,
        });
        assert.notEqual(cursor.owner, 'expired-repair-owner');
    });

    await check('concurrent repair invocations keep one lease owner', async () => {
        await resetRepairCursors();
        const client = await makeClient('repairlock', 4);
        await NotificationScheduledSubscription.deleteMany({ subscriptionId: client.subscriptionId });
        const previous = await ClientSubscription.findOne({
            status: 'active',
            _id: { $lt: client.subscriptionId },
        })
            .sort({ _id: -1 })
            .select('_id')
            .lean();
        if (previous) {
            await seedRepairCursor(SUBSCRIPTION_SCHEDULE_REPAIR_CURSOR_KEY, previous._id);
        }
        await sealRepairJobPassCursor();
        let releaseHold;
        const hold = new Promise((resolve) => {
            releaseHold = resolve;
        });
        let enteredHold;
        const entered = new Promise((resolve) => {
            enteredHold = resolve;
        });
        const firstRun = repairSubscriptionSchedules({
            batchSize: 1,
            maxBatches: 1,
            owner: 'repair-owner-a',
            beforeWrite: async (latest) => {
                if (String(latest._id) !== String(client.subscriptionId)) return;
                enteredHold();
                await hold;
            },
        });
        await entered;
        const second = await repairSubscriptionSchedules({
            batchSize: 1,
            maxBatches: 1,
            owner: 'repair-owner-b',
        });
        assert.equal(second.acquired, false);
        releaseHold();
        const first = await firstRun;
        assert.equal(first.acquired, true);
    });

    await check('repair crash before cursor save leaves the cursor before the failed subscription', async () => {
        await resetRepairCursors();
        const client = await makeClient('repaircrash', 4);
        await NotificationScheduledSubscription.deleteMany({ subscriptionId: client.subscriptionId });
        const previous = await ClientSubscription.findOne({
            status: 'active',
            _id: { $lt: client.subscriptionId },
        })
            .sort({ _id: -1 })
            .select('_id')
            .lean();
        if (previous) {
            await seedRepairCursor(SUBSCRIPTION_SCHEDULE_REPAIR_CURSOR_KEY, previous._id);
        }
        await sealRepairJobPassCursor();
        await assert.rejects(() =>
            repairSubscriptionSchedules({
                batchSize: 1,
                maxBatches: 1,
                beforeWrite: async (latest) => {
                    if (String(latest._id) === String(client.subscriptionId)) {
                        throw new Error('repair crash');
                    }
                },
            })
        );
        const cursor = await NotificationRecoveryCursor.findOne({
            key: SUBSCRIPTION_SCHEDULE_REPAIR_CURSOR_KEY,
        });
        assert.notEqual(String(cursor?.lastRequestId || ''), String(client.subscriptionId));
        await sealRepairJobPassCursor();
        const retried = await repairSubscriptionSchedules({ batchSize: 1, maxBatches: 8 });
        assert.equal(retried.repaired >= 1, true);
        assert.equal(
            await NotificationScheduledSubscription.countDocuments({
                subscriptionId: client.subscriptionId,
                status: SCHEDULED_JOB_STATUSES.PENDING,
            }) > 0,
            true
        );
    });

    await check('concurrent duration update is not overwritten by a stale repair snapshot', async () => {
        await resetRepairCursors();
        const client = await makeClient('repairrace', 4);
        await NotificationScheduledSubscription.deleteMany({ subscriptionId: client.subscriptionId });
        const previous = await activeSubscriptionBefore(client.subscriptionId);
        if (previous) {
            await seedRepairCursor(SUBSCRIPTION_SCHEDULE_REPAIR_CURSOR_KEY, previous._id);
        }
        await sealRepairJobPassCursor();
        let updated = false;
        await repairSubscriptionSchedules({
            batchSize: 1,
            maxBatches: 8,
            beforeWrite: async (latest) => {
                if (updated || String(latest._id) !== String(client.subscriptionId)) return;
                updated = true;
                await ClientSubscription.updateOne(
                    { _id: latest._id },
                    {
                        $set: {
                            packageDuration: '3_months',
                            endDate: utcDate(20),
                        },
                        $inc: { __v: 1 },
                    }
                );
            },
        });
        assert.equal(updated, true);
        const subscription = await ClientSubscription.findById(client.subscriptionId);
        const desired = buildDesiredSubscriptionJobs(subscription);
        const pending = await NotificationScheduledSubscription.find({
            subscriptionId: client.subscriptionId,
            status: SCHEDULED_JOB_STATUSES.PENDING,
        });
        assert.equal(pending.length, desired.length);
        assert.equal(
            pending.every(
                (job) =>
                    new Date(job.expectedEndDate).toISOString().slice(0, 10) ===
                    new Date(subscription.endDate).toISOString().slice(0, 10)
            ),
            true
        );
    });

    await check('orphaned scheduled jobs are cancelled by repair', async () => {
        await resetRepairCursors();
        const orphanId = new mongoose.Types.ObjectId();
        const orphan = await NotificationScheduledSubscription.create({
            idempotencyKey: `scheduled-subscription:${orphanId}:subscription_expires_today:2099-01-01`,
            subscriptionId: orphanId,
            clientId: trainer._id,
            trainerId: trainer._id,
            type: 'subscription_expires_today',
            scheduledAt: utcDate(1),
            scheduledUtcDate: '2099-01-01',
            expectedEndDate: utcDate(1),
            status: SCHEDULED_JOB_STATUSES.PENDING,
            attempts: 0,
            nextRetryAt: utcDate(1),
        });
        const latestSubscription = await ClientSubscription.findOne().sort({ _id: -1 }).select('_id');
        const previousJob = await NotificationScheduledSubscription.findOne({ _id: { $lt: orphan._id } })
            .sort({ _id: -1 })
            .select('_id');
        await seedRepairCursor(SUBSCRIPTION_SCHEDULE_REPAIR_CURSOR_KEY, latestSubscription._id);
        if (previousJob) {
            await seedRepairCursor(SUBSCRIPTION_SCHEDULE_JOB_REPAIR_CURSOR_KEY, previousJob._id);
        }
        await repairSubscriptionSchedules({ batchSize: 1, maxBatches: 2 });
        const stored = await NotificationScheduledSubscription.findById(orphan._id);
        assert.equal(stored.status, SCHEDULED_JOB_STATUSES.CANCELLED);
    });

    await check('single subscription inspect is dry and repair is idempotent', async () => {
        const client = await makeClient('repairone', 6);
        await NotificationScheduledSubscription.deleteMany({ subscriptionId: client.subscriptionId });
        const before = await inspectSubscriptionSchedule(client.subscriptionId);
        assert.equal(before.needsRepair, true);
        assert.equal(before.jobs.length, 0);
        assert.equal(
            await NotificationScheduledSubscription.countDocuments({
                subscriptionId: client.subscriptionId,
            }),
            0
        );
        const repaired = await reconcileSubscriptionSchedule(client.subscriptionId);
        assert.equal(repaired.repaired, true);
        const after = await inspectSubscriptionSchedule(client.subscriptionId);
        assert.equal(after.needsRepair, false);
        assert.equal(after.jobs.length, after.expected.length);
        const again = await reconcileSubscriptionSchedule(client.subscriptionId);
        assert.equal(again.repaired, false);
        assert.equal(
            await NotificationScheduledSubscription.countDocuments({
                subscriptionId: client.subscriptionId,
            }),
            after.jobs.length
        );
    });

    const isolateDueJobs = () =>
        NotificationScheduledSubscription.updateMany(
            {
                status: {
                    $in: [
                        SCHEDULED_JOB_STATUSES.PENDING,
                        SCHEDULED_JOB_STATUSES.FAILED,
                        SCHEDULED_JOB_STATUSES.PROCESSING,
                    ],
                },
            },
            { $set: { status: SCHEDULED_JOB_STATUSES.CANCELLED, claimOwner: null } }
        );

    const executableJobCount = (subscriptionId) =>
        NotificationScheduledSubscription.countDocuments({
            subscriptionId,
            status: {
                $in: [
                    SCHEDULED_JOB_STATUSES.PENDING,
                    SCHEDULED_JOB_STATUSES.FAILED,
                    SCHEDULED_JOB_STATUSES.PROCESSING,
                ],
            },
        });

    await check('two concurrent subscription creates keep one active schedule', async () => {
        const client = await User.create({
            firstName: 'Race',
            lastName: 'Create',
            email: `notify-racecreate-${suffix}@test.com`,
            password,
            role: 'client',
            trainer: trainer._id,
            isActive: true,
        });
        const results = await Promise.allSettled([
            clientSubscriptionService.createSubscription({
                trainerId: String(trainer._id),
                clientId: String(client._id),
                packageDuration: '1_month',
            }),
            clientSubscriptionService.createSubscription({
                trainerId: String(trainer._id),
                clientId: String(client._id),
                packageDuration: '1_month',
            }),
        ]);
        const fulfilled = results.filter((entry) => entry.status === 'fulfilled');
        const rejected = results.filter((entry) => entry.status === 'rejected');
        assert.equal(fulfilled.length, 1);
        assert.equal(rejected.length, 1);
        assert.equal(rejected[0].reason?.statusCode, 409);
        const active = await ClientSubscription.find({ clientId: client._id, status: 'active' });
        assert.equal(active.length, 1);
        const desired = buildDesiredSubscriptionJobs(active[0]);
        assert.equal(
            await NotificationScheduledSubscription.countDocuments({ subscriptionId: active[0]._id }),
            desired.length
        );
    });

    await check('create versus cancel leaves no executable jobs for a cancelled subscription', async () => {
        const client = await User.create({
            firstName: 'Race',
            lastName: 'Cancel',
            email: `notify-racecancel-${suffix}@test.com`,
            password,
            role: 'client',
            trainer: trainer._id,
            isActive: true,
        });
        await clientSubscriptionService.createSubscription({
            trainerId: String(trainer._id),
            clientId: String(client._id),
            packageDuration: '1_month',
        });
        await Promise.allSettled([
            clientSubscriptionService.cancelSubscription({
                trainerId: String(trainer._id),
                clientId: String(client._id),
            }),
            clientSubscriptionService.createSubscription({
                trainerId: String(trainer._id),
                clientId: String(client._id),
                packageDuration: '3_months',
            }),
        ]);
        const active = await ClientSubscription.findOne({ clientId: client._id, status: 'active' });
        const cancelled = await ClientSubscription.find({
            clientId: client._id,
            status: { $in: ['cancelled', 'completed'] },
        });
        for (const row of cancelled) {
            assert.equal(await executableJobCount(row._id), 0);
        }
        if (active) {
            const desired = buildDesiredSubscriptionJobs(active);
            assert.equal(await executableJobCount(active._id), desired.length);
        }
    });

    await check('duration update during due-job claim does not enqueue the obsolete notification', async () => {
        await isolateDueJobs();
        const client = await User.create({
            firstName: 'Up',
            lastName: 'Claim',
            email: `notify-upclaim-${suffix}@test.com`,
            password,
            role: 'client',
            trainer: trainer._id,
            isActive: true,
            startDate: utcDate(-2),
            endDate: utcDate(0),
        });
        const subscription = await ClientSubscription.create({
            trainerId: trainer._id,
            clientId: client._id,
            packageDuration: '1_month',
            startDate: utcDate(-2),
            endDate: utcDate(0),
            status: 'active',
        });
        client.subscriptionId = subscription._id;
        await syncSubscriptionSchedule(subscription);
        await NotificationOutbox.deleteMany({ clientId: client._id });
        await processDueScheduledNotifications({
            now,
            maxJobs: 1,
            beforeEnqueue: async () => {
                await clientSubscriptionService.updateSubscription({
                    trainerId: String(trainer._id),
                    clientId: String(client._id),
                    packageDuration: '3_months',
                });
            },
        });
        assert.equal(
            await NotificationOutbox.countDocuments({
                clientId: client._id,
                type: 'subscription_expires_today',
            }),
            0
        );
        const updated = await ClientSubscription.findById(client.subscriptionId);
        const desired = buildDesiredSubscriptionJobs(updated);
        assert.equal(await executableJobCount(client.subscriptionId), desired.length);
    });

    await check('cancel after claim but before enqueue does not create an outbox row', async () => {
        await isolateDueJobs();
        const client = await makeClient('cancelclaim', 0);
        await NotificationOutbox.deleteMany({ clientId: client._id });
        await processDueScheduledNotifications({
            now,
            maxJobs: 1,
            beforeEnqueue: async () => {
                await clientSubscriptionService.cancelSubscription({
                    trainerId: String(trainer._id),
                    clientId: String(client._id),
                });
            },
        });
        assert.equal(await NotificationOutbox.countDocuments({ clientId: client._id }), 0);
        assert.equal(await executableJobCount(client.subscriptionId), 0);
        const completed = await NotificationScheduledSubscription.countDocuments({
            subscriptionId: client.subscriptionId,
            status: SCHEDULED_JOB_STATUSES.COMPLETED,
        });
        assert.equal(completed, 0);
    });

    await check('deactivation after claim but before enqueue does not create an outbox row', async () => {
        await isolateDueJobs();
        const client = await makeClient('deactclaim', 0);
        await NotificationOutbox.deleteMany({ clientId: client._id });
        await processDueScheduledNotifications({
            now,
            maxJobs: 1,
            beforeEnqueue: async () => {
                await clientService.deleteClient(String(client._id), String(trainer._id));
            },
        });
        assert.equal(await NotificationOutbox.countDocuments({ clientId: client._id }), 0);
        assert.equal(await executableJobCount(client.subscriptionId), 0);
    });

    await check('failed reactivation schedule sync rolls back client activation', async () => {
        const client = await makeClient('reactfail', 4);
        await clientService.deleteClient(String(client._id), String(trainer._id));
        assert.equal(await executableJobCount(client.subscriptionId), 0);
        const original = NotificationScheduledSubscription.updateOne.bind(
            NotificationScheduledSubscription
        );
        NotificationScheduledSubscription.updateOne = async () => {
            throw new Error('schedule sync failed');
        };
        try {
            await assert.rejects(() =>
                clientService.reactivateClient(String(client._id), String(trainer._id))
            );
        } finally {
            NotificationScheduledSubscription.updateOne = original;
        }
        const stored = await User.findById(client._id);
        assert.equal(stored.isActive, false);
        assert.equal(await executableJobCount(client.subscriptionId), 0);
        await clientService.reactivateClient(String(client._id), String(trainer._id));
        const restored = await User.findById(client._id);
        assert.equal(restored.isActive, true);
        const subscription = await ClientSubscription.findById(client.subscriptionId);
        const desired = buildDesiredSubscriptionJobs(subscription);
        assert.equal(await executableJobCount(client.subscriptionId), desired.length);
    });

    await check('registration rollback cancels executable jobs and keeps completed history', async () => {
        const created = await registerPending('rollpkg');
        await ClientRegistrationRequest.updateOne(
            { _id: created.registrationRequestId },
            { $set: { packageDuration: '1_month' } }
        );
        await clientRegistrationRequestService.approve(
            String(created.registrationRequestId),
            String(trainer._id)
        );
        const user = await User.findOne({ registrationRequestId: created.registrationRequestId });
        const subscription = await ClientSubscription.findOne({ clientId: user._id, status: 'active' });
        const completed = await NotificationScheduledSubscription.findOne({
            subscriptionId: subscription._id,
        }).sort({ scheduledAt: 1 });
        completed.status = SCHEDULED_JOB_STATUSES.COMPLETED;
        await completed.save();
        const outbox = await NotificationOutbox.create({
            idempotencyKey: `rollback-history:${subscription._id}`,
            type: 'subscription_expires_today',
            recipientUserId: trainer._id,
            recipientRole: 'trainer',
            clientId: user._id,
            subscriptionId: subscription._id,
            utcDate: now.toISOString().slice(0, 10),
            status: OUTBOX_STATUSES.SENT,
            nextRetryAt: new Date(),
        });
        await rollbackNewClient(created.registrationRequestId, user._id);
        assert.equal(await User.findById(user._id), null);
        assert.equal(await ClientSubscription.findById(subscription._id), null);
        assert.equal(await executableJobCount(subscription._id), 0);
        assert.equal(
            (await NotificationScheduledSubscription.findById(completed._id)).status,
            SCHEDULED_JOB_STATUSES.COMPLETED
        );
        assert.equal((await NotificationOutbox.findById(outbox._id)).status, OUTBOX_STATUSES.SENT);
    });

    await check('partial registration approval failure rolls back scheduled jobs', async () => {
        const created = await registerPending('rollpartial');
        await ClientRegistrationRequest.updateOne(
            { _id: created.registrationRequestId },
            { $set: { packageDuration: '1_month' } }
        );
        const original = clientSubscriptionService.createSubscription.bind(clientSubscriptionService);
        let createdClientId = null;
        clientSubscriptionService.createSubscription = async (args) => {
            createdClientId = args.clientId;
            await original(args);
            throw new Error('partial approval failure');
        };
        try {
            await assert.rejects(() =>
                clientRegistrationRequestService.approve(
                    String(created.registrationRequestId),
                    String(trainer._id)
                )
            );
        } finally {
            clientSubscriptionService.createSubscription = original;
        }
        assert.equal(
            await User.findOne({ registrationRequestId: created.registrationRequestId }),
            null
        );
        assert.equal(await ClientSubscription.countDocuments({ clientId: createdClientId }), 0);
        assert.equal(
            await NotificationScheduledSubscription.countDocuments({
                clientId: createdClientId,
                status: {
                    $in: [
                        SCHEDULED_JOB_STATUSES.PENDING,
                        SCHEDULED_JOB_STATUSES.FAILED,
                        SCHEDULED_JOB_STATUSES.PROCESSING,
                    ],
                },
            }),
            0
        );
        const request = await ClientRegistrationRequest.findById(created.registrationRequestId);
        assert.equal(request.approvalStatus, CLIENT_REGISTRATION_REQUEST_STATUS.PENDING);
    });

    await check('worker crash between validation and enqueue leaves a reclaimable processing job', async () => {
        await isolateDueJobs();
        const client = await makeClient('duecrashfence', 0);
        await NotificationOutbox.deleteMany({ clientId: client._id });
        await assert.rejects(() =>
            processDueScheduledNotifications({
                now,
                maxJobs: 1,
                beforeEnqueue: async () => {
                    throw new Error('worker crash');
                },
            })
        );
        const crashed = await NotificationScheduledSubscription.findOne({
            subscriptionId: client.subscriptionId,
            scheduledUtcDate: now.toISOString().slice(0, 10),
        });
        assert.equal(crashed.status, SCHEDULED_JOB_STATUSES.PROCESSING);
        assert.equal(await NotificationOutbox.countDocuments({ clientId: client._id }), 0);
        crashed.claimedAt = new Date(now.getTime() - 6 * 60 * 1000);
        await crashed.save();
        await processDueScheduledNotifications({ now, maxJobs: 5 });
        const recovered = await NotificationScheduledSubscription.findById(crashed._id);
        assert.equal(recovered.status, SCHEDULED_JOB_STATUSES.COMPLETED);
        assert.equal(
            await NotificationOutbox.countDocuments({
                clientId: client._id,
                utcDate: now.toISOString().slice(0, 10),
            }),
            1
        );
    });

    await check('fresh processing lease is not reclaimed before expiry', async () => {
        await isolateDueJobs();
        const client = await makeClient('dulease', 0);
        await NotificationOutbox.deleteMany({ clientId: client._id });
        await NotificationScheduledSubscription.updateOne(
            {
                subscriptionId: client.subscriptionId,
                scheduledUtcDate: now.toISOString().slice(0, 10),
            },
            {
                $set: {
                    status: SCHEDULED_JOB_STATUSES.PROCESSING,
                    claimedAt: now,
                    claimOwner: 'live-owner',
                },
            }
        );
        await processDueScheduledNotifications({ now, maxJobs: 5 });
        const held = await NotificationScheduledSubscription.findOne({
            subscriptionId: client.subscriptionId,
            scheduledUtcDate: now.toISOString().slice(0, 10),
        });
        assert.equal(held.status, SCHEDULED_JOB_STATUSES.PROCESSING);
        assert.equal(held.claimOwner, 'live-owner');
        held.claimedAt = new Date(now.getTime() - 6 * 60 * 1000);
        await held.save();
        await processDueScheduledNotifications({ now, maxJobs: 5 });
        const reclaimed = await NotificationScheduledSubscription.findById(held._id);
        assert.equal(reclaimed.status, SCHEDULED_JOB_STATUSES.COMPLETED);
    });

    await check('retry after missing schedule restores jobs without duplicating them', async () => {
        const client = await User.create({
            firstName: 'Retry',
            lastName: 'Schedule',
            email: `notify-retrysched-${suffix}@test.com`,
            password,
            role: 'client',
            trainer: trainer._id,
            isActive: true,
        });
        const created = await clientSubscriptionService.createSubscription({
            trainerId: String(trainer._id),
            clientId: String(client._id),
            packageDuration: '1_month',
        });
        const subscriptionId = created.id || created._id;
        await NotificationScheduledSubscription.deleteMany({ subscriptionId });
        await assert.rejects(
            () =>
                clientSubscriptionService.createSubscription({
                    trainerId: String(trainer._id),
                    clientId: String(client._id),
                    packageDuration: '1_month',
                }),
            (error) => error?.statusCode === 409
        );
        const repaired = await reconcileSubscriptionSchedule(subscriptionId);
        assert.equal(repaired.repaired, true);
        const count = await NotificationScheduledSubscription.countDocuments({ subscriptionId });
        const again = await reconcileSubscriptionSchedule(subscriptionId);
        assert.equal(again.repaired, false);
        assert.equal(
            await NotificationScheduledSubscription.countDocuments({ subscriptionId }),
            count
        );
    });

    await check('repeated cancellation is rejected and keeps completed history', async () => {
        const client = await User.create({
            firstName: 'Idem',
            lastName: 'Cancel',
            email: `notify-idemcancel-${suffix}@test.com`,
            password,
            role: 'client',
            trainer: trainer._id,
            isActive: true,
        });
        const created = await clientSubscriptionService.createSubscription({
            trainerId: String(trainer._id),
            clientId: String(client._id),
            packageDuration: '1_month',
        });
        const subscriptionId = created.id || created._id;
        const first = await NotificationScheduledSubscription.findOne({ subscriptionId }).sort({
            scheduledAt: 1,
        });
        first.status = SCHEDULED_JOB_STATUSES.COMPLETED;
        await first.save();
        await clientSubscriptionService.cancelSubscription({
            trainerId: String(trainer._id),
            clientId: String(client._id),
        });
        await assert.rejects(
            () =>
                clientSubscriptionService.cancelSubscription({
                    trainerId: String(trainer._id),
                    clientId: String(client._id),
                }),
            (error) => error?.statusCode === 404
        );
        assert.equal(
            (await NotificationScheduledSubscription.findById(first._id)).status,
            SCHEDULED_JOB_STATUSES.COMPLETED
        );
        assert.equal(await executableJobCount(subscriptionId), 0);
    });

    await check('normal due processing does not query the client roster', async () => {
        const source = await readFile(
            new URL('../src/modules/notifications/notification.subscription-due.service.js', import.meta.url),
            'utf8'
        );
        assert.equal(source.includes("role: 'client'"), true);
        assert.equal(source.includes('User.find('), false);
        assert.equal(source.includes('User.findOne'), true);
        const scheduler = await readFile(
            new URL('../src/modules/notifications/notification.scheduler.js', import.meta.url),
            'utf8'
        );
        assert.equal(scheduler.includes('enqueueDueSubscriptionNotifications'), true);
        assert.equal(scheduler.includes("role: 'client'"), false);
        assert.equal(scheduler.includes('User.find'), false);
    });

    await check('stale owner cannot advance reset or release a newer lease', async () => {
        await NotificationSubscriptionCursor.updateOne(
            { key: SUBSCRIPTION_SCAN_CURSOR_KEY },
            {
                $set: {
                    lastClientId: new mongoose.Types.ObjectId(),
                    scanDate: '2026-12-18',
                    owner: 'newer-scan-owner',
                    lockedUntil: new Date(Date.now() + 60000),
                },
            },
            { upsert: true }
        );
        assert.equal(await saveSubscriptionScanCursor(null, 'stale-scan-owner', null), false);
        assert.equal(
            await holdsCursorLease(
                NotificationSubscriptionCursor,
                SUBSCRIPTION_SCAN_CURSOR_KEY,
                'stale-scan-owner'
            ),
            false
        );
        const release = await releaseCursorLease(
            NotificationSubscriptionCursor,
            SUBSCRIPTION_SCAN_CURSOR_KEY,
            'stale-scan-owner'
        );
        assert.equal(release.matchedCount, 0);
        const cursor = await NotificationSubscriptionCursor.findOne({ key: SUBSCRIPTION_SCAN_CURSOR_KEY });
        assert.equal(cursor.owner, 'newer-scan-owner');
        assert.equal(cursor.scanDate, '2026-12-18');
        await NotificationSubscriptionCursor.deleteMany({});
    });

    await check('one successful device marks the row sent', async () => {
        await DeviceToken.deleteMany({});
        const token = tokenFor('onesuccess');
        await request('POST', '/notifications/devices', {
            token: trainerToken,
            body: { token, platform: 'web' },
        });
        await NotificationOutbox.updateMany(
            { status: { $in: [OUTBOX_STATUSES.PENDING, OUTBOX_STATUSES.FAILED, OUTBOX_STATUSES.PROCESSING] } },
            { $set: { status: OUTBOX_STATUSES.SKIPPED } }
        );
        const client = await makeClient('onesuccess', 0);
        const row = await NotificationOutbox.create({
            idempotencyKey: `one-success:${client._id}`,
            type: 'subscription_expires_today',
            recipientUserId: trainer._id,
            recipientRole: 'trainer',
            clientId: client._id,
            utcDate: now.toISOString().slice(0, 10),
            status: OUTBOX_STATUSES.PENDING,
            nextRetryAt: new Date(),
        });
        sendImpl = async () => ({ messageId: 'mock' });
        sends.length = 0;
        await processOutboxBatch({ now, limit: 1 });
        const after = await NotificationOutbox.findById(row._id);
        assert.equal(after.status, OUTBOX_STATUSES.SENT);
        assert.equal(sends.length, 1);
    });

    await check('all invalid tokens do not mark the row sent and are removed', async () => {
        await DeviceToken.deleteMany({});
        const badA = tokenFor('allbad-a');
        const badB = tokenFor('allbad-b');
        await request('POST', '/notifications/devices', {
            token: trainerToken,
            body: { token: badA, platform: 'web' },
        });
        await request('POST', '/notifications/devices', {
            token: trainerToken,
            body: { token: badB, platform: 'ios' },
        });
        await NotificationOutbox.updateMany(
            { status: { $in: [OUTBOX_STATUSES.PENDING, OUTBOX_STATUSES.FAILED, OUTBOX_STATUSES.PROCESSING] } },
            { $set: { status: OUTBOX_STATUSES.SKIPPED } }
        );
        const client = await makeClient('allinvalid', 0);
        const row = await NotificationOutbox.create({
            idempotencyKey: `all-invalid:${client._id}`,
            type: 'subscription_expires_today',
            recipientUserId: trainer._id,
            recipientRole: 'trainer',
            clientId: client._id,
            utcDate: now.toISOString().slice(0, 10),
            status: OUTBOX_STATUSES.PENDING,
            nextRetryAt: new Date(),
        });
        sendImpl = async () => {
            const error = new Error('unregistered');
            error.code = 'messaging/registration-token-not-registered';
            throw error;
        };
        sends.length = 0;
        await processOutboxBatch({ now, limit: 1 });
        const after = await NotificationOutbox.findById(row._id);
        assert.notEqual(after.status, OUTBOX_STATUSES.SENT);
        assert.equal(after.status, OUTBOX_STATUSES.FAILED);
        assert.equal(await DeviceToken.countDocuments({ user: trainer._id }), 0);
        sendImpl = async () => ({ messageId: 'mock' });
    });

    await check('no-device behavior remains unchanged and partial success stays terminal', async () => {
        await DeviceToken.deleteMany({});
        await NotificationOutbox.updateMany(
            { status: { $in: [OUTBOX_STATUSES.PENDING, OUTBOX_STATUSES.FAILED, OUTBOX_STATUSES.PROCESSING] } },
            { $set: { status: OUTBOX_STATUSES.SKIPPED } }
        );
        const none = await makeClient('nodevicekeep', 0);
        const noneRow = await NotificationOutbox.create({
            idempotencyKey: `no-device-keep:${none._id}`,
            type: 'subscription_expires_today',
            recipientUserId: trainer._id,
            recipientRole: 'trainer',
            clientId: none._id,
            utcDate: now.toISOString().slice(0, 10),
            status: OUTBOX_STATUSES.PENDING,
            nextRetryAt: new Date(),
        });
        await processOutboxBatch({ now, limit: 1 });
        assert.equal((await NotificationOutbox.findById(noneRow._id)).status, OUTBOX_STATUSES.SENT);

        const good = tokenFor('partial-good');
        const bad = tokenFor('partial-bad');
        await request('POST', '/notifications/devices', {
            token: trainerToken,
            body: { token: good, platform: 'web' },
        });
        await request('POST', '/notifications/devices', {
            token: trainerToken,
            body: { token: bad, platform: 'ios' },
        });
        const partial = await makeClient('partialkeep', 0);
        const partialRow = await NotificationOutbox.create({
            idempotencyKey: `partial-keep:${partial._id}`,
            type: 'subscription_expires_today',
            recipientUserId: trainer._id,
            recipientRole: 'trainer',
            clientId: partial._id,
            utcDate: now.toISOString().slice(0, 10),
            status: OUTBOX_STATUSES.PENDING,
            nextRetryAt: new Date(),
        });
        sendImpl = async (message) => {
            if (message.token === bad) {
                const error = new Error('unregistered');
                error.code = 'messaging/invalid-registration-token';
                throw error;
            }
            return { messageId: 'mock' };
        };
        await processOutboxBatch({ now, limit: 1 });
        assert.equal((await NotificationOutbox.findById(partialRow._id)).status, OUTBOX_STATUSES.SENT);
        sendImpl = async () => ({ messageId: 'mock' });
    });

    const isolateOutbox = () =>
        NotificationOutbox.updateMany(
            { status: { $in: [OUTBOX_STATUSES.PENDING, OUTBOX_STATUSES.FAILED, OUTBOX_STATUSES.PROCESSING] } },
            { $set: { status: OUTBOX_STATUSES.SKIPPED } }
        );

    const registerTrainerDevice = async (label) => {
        await DeviceToken.deleteMany({});
        await request('POST', '/notifications/devices', {
            token: trainerToken,
            body: { token: tokenFor(label), platform: 'web' },
        });
    };

    await check('delivery uses ClientSubscription when the User snapshot differs', async () => {
        await isolateOutbox();
        await registerTrainerDevice('snapdiff');
        const client = await makeClient('snapdiff', 0);
        await User.updateOne({ _id: client._id }, { $set: { endDate: utcDate(20) } });
        await NotificationOutbox.create({
            idempotencyKey: `snapdiff:${client.subscriptionId}`,
            type: 'subscription_expires_today',
            recipientUserId: trainer._id,
            recipientRole: 'trainer',
            clientId: client._id,
            subscriptionId: client.subscriptionId,
            utcDate: now.toISOString().slice(0, 10),
            status: OUTBOX_STATUSES.PENDING,
            nextRetryAt: new Date(),
        });
        sendImpl = async () => ({ messageId: 'mock' });
        sends.length = 0;
        await processOutboxBatch({ now, limit: 5 });
        const row = await NotificationOutbox.findOne({ idempotencyKey: `snapdiff:${client.subscriptionId}` });
        assert.equal(row.status, OUTBOX_STATUSES.SENT);
        assert.equal(sends.length, 1);
    });

    await check('subscription end date change before delivery skips FCM', async () => {
        await isolateOutbox();
        await registerTrainerDevice('endchange');
        const client = await makeClient('endchange', 0);
        await ClientSubscription.updateOne(
            { _id: client.subscriptionId },
            { $set: { endDate: utcDate(12) }, $inc: { __v: 1 } }
        );
        await NotificationOutbox.create({
            idempotencyKey: `endchange:${client.subscriptionId}`,
            type: 'subscription_expires_today',
            recipientUserId: trainer._id,
            recipientRole: 'trainer',
            clientId: client._id,
            subscriptionId: client.subscriptionId,
            utcDate: now.toISOString().slice(0, 10),
            status: OUTBOX_STATUSES.PENDING,
            nextRetryAt: new Date(),
        });
        sends.length = 0;
        await processOutboxBatch({ now, limit: 5 });
        const row = await NotificationOutbox.findOne({ idempotencyKey: `endchange:${client.subscriptionId}` });
        assert.equal(row.status, OUTBOX_STATUSES.SKIPPED);
        assert.equal(row.lastError, 'package_state_changed');
        assert.equal(sends.length, 0);
    });

    await check('subscription cancellation before delivery skips FCM', async () => {
        await isolateOutbox();
        await registerTrainerDevice('delcancel');
        const client = await makeClient('delcancel', 0);
        await clientSubscriptionService.cancelSubscription({
            trainerId: String(trainer._id),
            clientId: String(client._id),
        });
        await NotificationOutbox.create({
            idempotencyKey: `delcancel:${client.subscriptionId}`,
            type: 'subscription_expires_today',
            recipientUserId: trainer._id,
            recipientRole: 'trainer',
            clientId: client._id,
            subscriptionId: client.subscriptionId,
            utcDate: now.toISOString().slice(0, 10),
            status: OUTBOX_STATUSES.PENDING,
            nextRetryAt: new Date(),
        });
        sends.length = 0;
        await processOutboxBatch({ now, limit: 5 });
        const row = await NotificationOutbox.findOne({ idempotencyKey: `delcancel:${client.subscriptionId}` });
        assert.equal(row.status, OUTBOX_STATUSES.SKIPPED);
        assert.equal(row.lastError, 'subscription_not_active');
        assert.equal(sends.length, 0);
    });

    await check('client deactivation before delivery skips FCM', async () => {
        await isolateOutbox();
        await registerTrainerDevice('deldeact');
        const client = await makeClient('deldeact', 0);
        await clientService.deleteClient(String(client._id), String(trainer._id));
        await NotificationOutbox.create({
            idempotencyKey: `deldeact:${client.subscriptionId}`,
            type: 'subscription_expires_today',
            recipientUserId: trainer._id,
            recipientRole: 'trainer',
            clientId: client._id,
            subscriptionId: client.subscriptionId,
            utcDate: now.toISOString().slice(0, 10),
            status: OUTBOX_STATUSES.PENDING,
            nextRetryAt: new Date(),
        });
        sends.length = 0;
        await processOutboxBatch({ now, limit: 5 });
        const row = await NotificationOutbox.findOne({ idempotencyKey: `deldeact:${client.subscriptionId}` });
        assert.equal(row.status, OUTBOX_STATUSES.SKIPPED);
        assert.equal(row.lastError, 'client_inactive');
        assert.equal(sends.length, 0);
    });

    await check('trainer ownership change before delivery skips FCM', async () => {
        await isolateOutbox();
        await registerTrainerDevice('delowner');
        const client = await makeClient('delowner', 0);
        await User.updateOne({ _id: client._id }, { $set: { trainer: other._id } });
        await NotificationOutbox.create({
            idempotencyKey: `delowner:${client.subscriptionId}`,
            type: 'subscription_expires_today',
            recipientUserId: trainer._id,
            recipientRole: 'trainer',
            clientId: client._id,
            subscriptionId: client.subscriptionId,
            utcDate: now.toISOString().slice(0, 10),
            status: OUTBOX_STATUSES.PENDING,
            nextRetryAt: new Date(),
        });
        sends.length = 0;
        await processOutboxBatch({ now, limit: 5 });
        const row = await NotificationOutbox.findOne({ idempotencyKey: `delowner:${client.subscriptionId}` });
        assert.equal(row.status, OUTBOX_STATUSES.SKIPPED);
        assert.equal(row.lastError, 'client_ownership_changed');
        assert.equal(sends.length, 0);
        await User.updateOne({ _id: client._id }, { $set: { trainer: trainer._id } });
    });

    await check('historical subscription events stay bound to their own subscription id', async () => {
        await isolateOutbox();
        await registerTrainerDevice('histsub');
        const client = await makeClient('histsub', 0);
        const currentId = client.subscriptionId;
        await ClientSubscription.updateOne(
            { _id: currentId },
            { $set: { status: 'completed' }, $inc: { __v: 1 } }
        );
        const newer = await ClientSubscription.create({
            trainerId: trainer._id,
            clientId: client._id,
            packageDuration: '1_month',
            startDate: utcDate(-2),
            endDate: utcDate(0),
            status: 'active',
        });
        await NotificationOutbox.create({
            idempotencyKey: `hist-old:${currentId}`,
            type: 'subscription_expires_today',
            recipientUserId: trainer._id,
            recipientRole: 'trainer',
            clientId: client._id,
            subscriptionId: currentId,
            utcDate: now.toISOString().slice(0, 10),
            status: OUTBOX_STATUSES.PENDING,
            nextRetryAt: new Date(),
        });
        await NotificationOutbox.create({
            idempotencyKey: `hist-new:${newer._id}`,
            type: 'subscription_expires_today',
            recipientUserId: trainer._id,
            recipientRole: 'trainer',
            clientId: client._id,
            subscriptionId: newer._id,
            utcDate: now.toISOString().slice(0, 10),
            status: OUTBOX_STATUSES.PENDING,
            nextRetryAt: new Date(),
        });
        sends.length = 0;
        await processOutboxBatch({ now, limit: 5 });
        const oldRow = await NotificationOutbox.findOne({ idempotencyKey: `hist-old:${currentId}` });
        const newRow = await NotificationOutbox.findOne({ idempotencyKey: `hist-new:${newer._id}` });
        assert.equal(oldRow.status, OUTBOX_STATUSES.SKIPPED);
        assert.equal(oldRow.lastError, 'subscription_not_active');
        assert.equal(newRow.status, OUTBOX_STATUSES.SENT);
        assert.equal(sends.length, 1);
    });

    await check('legacy events without subscriptionId resolve only when unambiguous', async () => {
        await isolateOutbox();
        await registerTrainerDevice('legacyno');
        const client = await makeClient('legacyno', 0);
        await NotificationOutbox.create({
            idempotencyKey: subscriptionIdempotencyKey(
                client._id,
                'subscription_expires_today',
                now.toISOString().slice(0, 10)
            ),
            type: 'subscription_expires_today',
            recipientUserId: trainer._id,
            recipientRole: 'trainer',
            clientId: client._id,
            utcDate: now.toISOString().slice(0, 10),
            status: OUTBOX_STATUSES.PENDING,
            nextRetryAt: new Date(),
        });
        sends.length = 0;
        await processOutboxBatch({ now, limit: 5 });
        const row = await NotificationOutbox.findOne({
            idempotencyKey: subscriptionIdempotencyKey(
                client._id,
                'subscription_expires_today',
                now.toISOString().slice(0, 10)
            ),
        });
        assert.equal(row.status, OUTBOX_STATUSES.SENT);
        assert.equal(row.subscriptionId, null);
        assert.equal(sends.length, 1);
    });

    await check('legacy events without subscriptionVersion skip the version check', async () => {
        await isolateOutbox();
        await registerTrainerDevice('legacyno');
        const client = await makeClient('legacyver', 0);
        await ClientSubscription.updateOne({ _id: client.subscriptionId }, { $inc: { __v: 1 } });
        await NotificationOutbox.create({
            idempotencyKey: `legacy-ver:${client.subscriptionId}`,
            type: 'subscription_expires_today',
            recipientUserId: trainer._id,
            recipientRole: 'trainer',
            clientId: client._id,
            subscriptionId: client.subscriptionId,
            utcDate: now.toISOString().slice(0, 10),
            status: OUTBOX_STATUSES.PENDING,
            nextRetryAt: new Date(),
        });
        sends.length = 0;
        await processOutboxBatch({ now, limit: 5 });
        const row = await NotificationOutbox.findOne({ idempotencyKey: `legacy-ver:${client.subscriptionId}` });
        assert.equal(row.subscriptionVersion, null);
        assert.equal(row.status, OUTBOX_STATUSES.SENT);
        assert.equal(sends.length, 1);
    });

    await check('invalid subscription event is skipped without an FCM call', async () => {
        await isolateOutbox();
        await registerTrainerDevice('invalidskip');
        const client = await makeClient('invalidskip', 0);
        await NotificationOutbox.create({
            idempotencyKey: `invalid-skip:${client._id}`,
            type: 'subscription_expires_today',
            recipientUserId: trainer._id,
            recipientRole: 'trainer',
            clientId: client._id,
            subscriptionId: new mongoose.Types.ObjectId(),
            utcDate: now.toISOString().slice(0, 10),
            status: OUTBOX_STATUSES.PENDING,
            nextRetryAt: new Date(),
        });
        sends.length = 0;
        await processOutboxBatch({ now, limit: 5 });
        const row = await NotificationOutbox.findOne({ idempotencyKey: `invalid-skip:${client._id}` });
        assert.equal(row.status, OUTBOX_STATUSES.SKIPPED);
        assert.equal(row.lastError, 'subscription_missing');
        assert.equal(sends.length, 0);
    });

    await check('valid subscription event sends to all eligible devices', async () => {
        await isolateOutbox();
        await DeviceToken.deleteMany({});
        await request('POST', '/notifications/devices', {
            token: trainerToken,
            body: { token: tokenFor('alldev-a'), platform: 'web' },
        });
        await request('POST', '/notifications/devices', {
            token: trainerToken,
            body: { token: tokenFor('alldev-b'), platform: 'ios' },
        });
        const client = await makeClient('alldev', 0);
        await NotificationOutbox.create({
            idempotencyKey: `alldev:${client.subscriptionId}`,
            type: 'subscription_expires_today',
            recipientUserId: trainer._id,
            recipientRole: 'trainer',
            clientId: client._id,
            subscriptionId: client.subscriptionId,
            utcDate: now.toISOString().slice(0, 10),
            status: OUTBOX_STATUSES.PENDING,
            nextRetryAt: new Date(),
        });
        sendImpl = async () => ({ messageId: 'mock' });
        sends.length = 0;
        await processOutboxBatch({ now, limit: 5 });
        const row = await NotificationOutbox.findOne({ idempotencyKey: `alldev:${client.subscriptionId}` });
        assert.equal(row.status, OUTBOX_STATUSES.SENT);
        assert.equal(sends.length, 2);
    });

    await check('delivery retry after a transient failure remains unchanged', async () => {
        await isolateOutbox();
        await registerTrainerDevice('delretry');
        const client = await makeClient('delretry', 0);
        await NotificationOutbox.create({
            idempotencyKey: `delretry:${client.subscriptionId}`,
            type: 'subscription_expires_today',
            recipientUserId: trainer._id,
            recipientRole: 'trainer',
            clientId: client._id,
            subscriptionId: client.subscriptionId,
            utcDate: now.toISOString().slice(0, 10),
            status: OUTBOX_STATUSES.PENDING,
            nextRetryAt: new Date(),
        });
        sendImpl = async () => {
            const error = new Error('unavailable');
            error.code = 'messaging/server-unavailable';
            throw error;
        };
        await processOutboxBatch({ now, limit: 5 });
        const failed = await NotificationOutbox.findOne({ idempotencyKey: `delretry:${client.subscriptionId}` });
        assert.equal(failed.status, OUTBOX_STATUSES.FAILED);
        failed.nextRetryAt = new Date(Date.now() - 1000);
        await failed.save();
        sendImpl = async () => ({ messageId: 'mock' });
        sends.length = 0;
        await processOutboxBatch({ now, limit: 5 });
        const sent = await NotificationOutbox.findById(failed._id);
        assert.equal(sent.status, OUTBOX_STATUSES.SENT);
        assert.equal(sends.length, 1);
    });

    await check('lifecycle change during delivery validation skips FCM', async () => {
        await isolateOutbox();
        await registerTrainerDevice('delrace');
        const client = await makeClient('delrace', 0);
        await NotificationOutbox.create({
            idempotencyKey: `delrace:${client.subscriptionId}`,
            type: 'subscription_expires_today',
            recipientUserId: trainer._id,
            recipientRole: 'trainer',
            clientId: client._id,
            subscriptionId: client.subscriptionId,
            utcDate: now.toISOString().slice(0, 10),
            status: OUTBOX_STATUSES.PENDING,
            nextRetryAt: new Date(),
        });
        sends.length = 0;
        await processOutboxBatch({
            now,
            limit: 5,
            beforeDeliver: async () => {
                await clientSubscriptionService.cancelSubscription({
                    trainerId: String(trainer._id),
                    clientId: String(client._id),
                });
            },
        });
        const row = await NotificationOutbox.findOne({ idempotencyKey: `delrace:${client.subscriptionId}` });
        assert.equal(row.status, OUTBOX_STATUSES.SKIPPED);
        assert.equal(row.lastError, 'subscription_not_active');
        assert.equal(sends.length, 0);
    });

    const stubIdleStage = async () => ({
        recovered: 0,
        scanned: 0,
        enqueued: 0,
        repaired: 0,
        stoppedForBudget: false,
        completedPass: true,
    });

    await check('frequent scheduler invocations resume remaining due work without duplicating outbox rows', async () => {
        await isolateDueJobs();
        await isolateOutbox();
        const first = await makeClient('freq1', 0);
        const second = await makeClient('freq2', 0);
        await NotificationOutbox.deleteMany({ clientId: { $in: [first._id, second._id] } });
        const firstPass = await processDueScheduledNotifications({ now, maxJobs: 1 });
        assert.equal(firstPass.claimed, 1);
        const secondPass = await processDueScheduledNotifications({ now, maxJobs: 5 });
        assert.equal(secondPass.claimed >= 1, true);
        assert.equal(
            await NotificationScheduledSubscription.countDocuments({
                subscriptionId: { $in: [first.subscriptionId, second.subscriptionId] },
                scheduledUtcDate: now.toISOString().slice(0, 10),
                status: SCHEDULED_JOB_STATUSES.COMPLETED,
            }),
            2
        );
        assert.equal(
            await NotificationOutbox.countDocuments({
                clientId: { $in: [first._id, second._id] },
                type: 'subscription_expires_today',
            }),
            2
        );
        const again = await processDueScheduledNotifications({ now, maxJobs: 5 });
        assert.equal(again.claimed, 0);
        assert.equal(TARGET_SCHEDULER_INTERVAL_MS, 60 * 1000);
    });

    await check('a missed invocation still processes overdue scheduled jobs', async () => {
        await isolateDueJobs();
        const client = await makeClient('missed', 0);
        await NotificationOutbox.deleteMany({ clientId: client._id });
        await NotificationScheduledSubscription.updateOne(
            {
                subscriptionId: client.subscriptionId,
                scheduledUtcDate: now.toISOString().slice(0, 10),
            },
            {
                $set: {
                    scheduledAt: new Date(now.getTime() - 2 * 60 * 60 * 1000),
                    nextRetryAt: new Date(now.getTime() - 2 * 60 * 60 * 1000),
                    status: SCHEDULED_JOB_STATUSES.PENDING,
                },
            }
        );
        await processDueScheduledNotifications({ now, maxJobs: 5 });
        const job = await NotificationScheduledSubscription.findOne({
            subscriptionId: client.subscriptionId,
            scheduledUtcDate: now.toISOString().slice(0, 10),
        });
        assert.equal(job.status, SCHEDULED_JOB_STATUSES.COMPLETED);
        assert.equal(await NotificationOutbox.countDocuments({ clientId: client._id }), 1);
    });

    await check('same-day expiry delay inside the grace window is still delivered', async () => {
        await isolateOutbox();
        await registerTrainerDevice('graceok');
        const client = await makeClient('graceok', -1);
        const eventDate = utcDate(-1).toISOString().slice(0, 10);
        const graceNow = new Date(utcCalendarDayMs(utcDate(-1)) + 24 * 60 * 60 * 1000 + 2 * 60 * 60 * 1000);
        await NotificationOutbox.create({
            idempotencyKey: `grace-ok:${client.subscriptionId}`,
            type: 'subscription_expires_today',
            recipientUserId: trainer._id,
            recipientRole: 'trainer',
            clientId: client._id,
            subscriptionId: client.subscriptionId,
            utcDate: eventDate,
            status: OUTBOX_STATUSES.PENDING,
            nextRetryAt: new Date(),
        });
        sendImpl = async () => ({ messageId: 'mock' });
        sends.length = 0;
        await processOutboxBatch({ now: graceNow, limit: 5 });
        const row = await NotificationOutbox.findOne({ idempotencyKey: `grace-ok:${client.subscriptionId}` });
        assert.equal(row.status, OUTBOX_STATUSES.SENT);
        assert.equal(sends.length, 1);
        assert.equal(sends[0].data.title, 'Subscription expires today');
        assert.equal(EXPIRES_TODAY_DELIVERY_GRACE_MS, 6 * 60 * 60 * 1000);
    });

    await check('same-day expiry after the grace window is skipped and not sent', async () => {
        await isolateOutbox();
        await registerTrainerDevice('graceend');
        const client = await makeClient('graceend', -1);
        const eventDate = utcDate(-1).toISOString().slice(0, 10);
        const elapsedNow = new Date(
            utcCalendarDayMs(utcDate(-1)) + 24 * 60 * 60 * 1000 + EXPIRES_TODAY_DELIVERY_GRACE_MS
        );
        await NotificationOutbox.create({
            idempotencyKey: `grace-end:${client.subscriptionId}`,
            type: 'subscription_expires_today',
            recipientUserId: trainer._id,
            recipientRole: 'trainer',
            clientId: client._id,
            subscriptionId: client.subscriptionId,
            utcDate: eventDate,
            status: OUTBOX_STATUSES.PENDING,
            nextRetryAt: new Date(),
        });
        sends.length = 0;
        await processOutboxBatch({ now: elapsedNow, limit: 5 });
        const row = await NotificationOutbox.findOne({ idempotencyKey: `grace-end:${client.subscriptionId}` });
        assert.equal(row.status, OUTBOX_STATUSES.SKIPPED);
        assert.equal(row.lastError, 'expires_today_grace_elapsed');
        assert.equal(sends.length, 0);
    });

    await check('a changed end date during the grace window is not delivered', async () => {
        await isolateOutbox();
        await registerTrainerDevice('gracechg');
        const client = await makeClient('gracechg', -1);
        const eventDate = utcDate(-1).toISOString().slice(0, 10);
        const graceNow = new Date(utcCalendarDayMs(utcDate(-1)) + 24 * 60 * 60 * 1000 + 2 * 60 * 60 * 1000);
        await ClientSubscription.updateOne(
            { _id: client.subscriptionId },
            { $set: { endDate: utcDate(20) }, $inc: { __v: 1 } }
        );
        await NotificationOutbox.create({
            idempotencyKey: `grace-chg:${client.subscriptionId}`,
            type: 'subscription_expires_today',
            recipientUserId: trainer._id,
            recipientRole: 'trainer',
            clientId: client._id,
            subscriptionId: client.subscriptionId,
            utcDate: eventDate,
            status: OUTBOX_STATUSES.PENDING,
            nextRetryAt: new Date(),
        });
        sends.length = 0;
        await processOutboxBatch({ now: graceNow, limit: 5 });
        const row = await NotificationOutbox.findOne({ idempotencyKey: `grace-chg:${client.subscriptionId}` });
        assert.equal(row.status, OUTBOX_STATUSES.SKIPPED);
        assert.equal(row.lastError, 'package_state_changed');
        assert.equal(sends.length, 0);
    });

    await check('scheduled-job retry waits 30 seconds and honors longer backoff', async () => {
        await isolateDueJobs();
        const client = await makeClient('jobretry', 0);
        const job = await NotificationScheduledSubscription.findOne({
            subscriptionId: client.subscriptionId,
            scheduledUtcDate: now.toISOString().slice(0, 10),
        });
        await NotificationScheduledSubscription.updateOne(
            { _id: job._id },
            {
                $set: {
                    status: SCHEDULED_JOB_STATUSES.FAILED,
                    attempts: 1,
                    nextRetryAt: new Date(now.getTime() + 30 * 1000),
                },
            }
        );
        const early = await processDueScheduledNotifications({ now, maxJobs: 5 });
        assert.equal(early.claimed, 0);
        await NotificationScheduledSubscription.updateOne(
            { _id: job._id },
            { $set: { nextRetryAt: new Date(now.getTime() - 1) } }
        );
        await processDueScheduledNotifications({
            now,
            maxJobs: 5,
            enqueueFn: async () => {
                throw new Error('enqueue_failed');
            },
        });
        const failed = await NotificationScheduledSubscription.findById(job._id);
        assert.equal(failed.status, SCHEDULED_JOB_STATUSES.FAILED);
        assert.equal(failed.attempts, 2);
        assert.equal(failed.nextRetryAt.getTime() >= now.getTime() + 55 * 1000, true);
        assert.equal(failed.nextRetryAt.getTime() <= now.getTime() + 65 * 1000, true);
        const blocked = await processDueScheduledNotifications({ now, maxJobs: 5 });
        assert.equal(blocked.claimed, 0);

        const firstFailClient = await makeClient('jobretry30', 0);
        const firstFailJob = await NotificationScheduledSubscription.findOne({
            subscriptionId: firstFailClient.subscriptionId,
            scheduledUtcDate: now.toISOString().slice(0, 10),
        });
        const firstFailNow = new Date();
        await processDueScheduledNotifications({
            now: firstFailNow,
            maxJobs: 5,
            enqueueFn: async () => {
                throw new Error('enqueue_failed');
            },
        });
        const firstFailed = await NotificationScheduledSubscription.findById(firstFailJob._id);
        assert.equal(firstFailed.status, SCHEDULED_JOB_STATUSES.FAILED);
        assert.equal(firstFailed.attempts, 1);
        assert.equal(firstFailed.nextRetryAt.getTime() >= firstFailNow.getTime() + 25 * 1000, true);
        assert.equal(firstFailed.nextRetryAt.getTime() <= firstFailNow.getTime() + 35 * 1000, true);
        const stillWaiting = await processDueScheduledNotifications({ now: firstFailNow, maxJobs: 5 });
        assert.equal(stillWaiting.claimed, 0);
    });

    await check('overlapping scheduler invocations skip due processing and still drain', async () => {
        await NotificationSchedulerLock.updateOne(
            { key: SCHEDULER_LOCK_KEY },
            {
                $set: {
                    owner: 'held-scheduler',
                    lockedUntil: new Date(Date.now() + 60 * 1000),
                },
            },
            { upsert: true }
        );
        let dueStarted = false;
        let drainStarted = false;
        const result = await runNotificationJobs({
            recoverFn: stubIdleStage,
            enqueueFn: async () => {
                dueStarted = true;
                return stubIdleStage();
            },
            drainFn: async () => {
                drainStarted = true;
                return { claimed: 0, sent: 0, skipped: 0, retried: 0, stoppedForBudget: false };
            },
            repairFn: stubIdleStage,
        });
        assert.equal(result.locked, false);
        assert.equal(dueStarted, false);
        assert.equal(drainStarted, true);
        assert.equal(result.subscription.status, 'skipped');
        assert.equal(result.stages.at(-1), 'drain');
        await NotificationSchedulerLock.updateOne(
            { key: SCHEDULER_LOCK_KEY },
            { $set: { lockedUntil: new Date(0) } }
        );
    });

    await check('an expired scheduler lock is reclaimed by the next invocation', async () => {
        await NotificationSchedulerLock.updateOne(
            { key: SCHEDULER_LOCK_KEY },
            {
                $set: {
                    owner: 'expired-scheduler',
                    lockedUntil: new Date(0),
                },
            },
            { upsert: true }
        );
        let dueStarted = false;
        const result = await runNotificationJobs({
            recoverFn: stubIdleStage,
            enqueueFn: async () => {
                dueStarted = true;
                return stubIdleStage();
            },
            drainFn: async () => ({ claimed: 0, sent: 0, skipped: 0, retried: 0, stoppedForBudget: false }),
            repairFn: stubIdleStage,
        });
        assert.equal(result.locked, true);
        assert.equal(dueStarted, true);
    });

    await check('worker budget exhaustion leaves due jobs recoverable on the next run', async () => {
        await isolateDueJobs();
        const client = await makeClient('jobbudget', 0);
        await NotificationOutbox.deleteMany({ clientId: client._id });
        const paused = await processDueScheduledNotifications({
            now,
            deadlineAt: Date.now() - 1,
            maxJobs: 5,
        });
        assert.equal(paused.stoppedForBudget, true);
        assert.equal(paused.claimed, 0);
        const pending = await NotificationScheduledSubscription.findOne({
            subscriptionId: client.subscriptionId,
            scheduledUtcDate: now.toISOString().slice(0, 10),
        });
        assert.equal(pending.status, SCHEDULED_JOB_STATUSES.PENDING);
        await processDueScheduledNotifications({ now, maxJobs: 5 });
        const completed = await NotificationScheduledSubscription.findById(pending._id);
        assert.equal(completed.status, SCHEDULED_JOB_STATUSES.COMPLETED);
    });

    await check('a large due queue is processed across multiple bounded runs', async () => {
        await isolateDueJobs();
        const clients = [];
        for (let index = 0; index < 6; index += 1) {
            clients.push(await makeClient(`queue${index}`, 0));
        }
        await NotificationOutbox.deleteMany({ clientId: { $in: clients.map((client) => client._id) } });
        const first = await processDueScheduledNotifications({ now, maxJobs: 2 });
        assert.equal(first.claimed, 2);
        assert.equal(first.completedPass, false);
        const remainingAfterFirst = await NotificationScheduledSubscription.countDocuments({
            subscriptionId: { $in: clients.map((client) => client.subscriptionId) },
            scheduledUtcDate: now.toISOString().slice(0, 10),
            status: SCHEDULED_JOB_STATUSES.PENDING,
        });
        assert.equal(remainingAfterFirst, 4);
        await processDueScheduledNotifications({ now, maxJobs: 2 });
        await processDueScheduledNotifications({ now, maxJobs: 5 });
        assert.equal(
            await NotificationScheduledSubscription.countDocuments({
                subscriptionId: { $in: clients.map((client) => client.subscriptionId) },
                scheduledUtcDate: now.toISOString().slice(0, 10),
                status: SCHEDULED_JOB_STATUSES.COMPLETED,
            }),
            6
        );
    });

    await check('exhausted scheduled jobs stay visible and require an explicit retry', async () => {
        await isolateDueJobs();
        const client = await makeClient('exhausted', 0);
        const job = await NotificationScheduledSubscription.findOne({
            subscriptionId: client.subscriptionId,
            scheduledUtcDate: now.toISOString().slice(0, 10),
        });
        await NotificationScheduledSubscription.updateOne(
            { _id: job._id },
            {
                $set: {
                    status: SCHEDULED_JOB_STATUSES.FAILED,
                    attempts: SCHEDULED_JOB_MAX_ATTEMPTS,
                    nextRetryAt: new Date(EXHAUSTED_RETRY_AT),
                    lastError: 'enqueue_failed',
                },
            }
        );
        const summary = await summarizeNotificationOperations(now);
        assert.equal(
            summary.exhaustedScheduledJobs.some((item) => item.id === String(job._id)),
            true
        );
        const ignored = await processDueScheduledNotifications({ now, maxJobs: 5 });
        assert.equal(ignored.claimed, 0);
        const refused = await retryExhaustedScheduledJob(new mongoose.Types.ObjectId());
        assert.equal(refused.matched, false);
        const retried = await retryExhaustedScheduledJob(job._id, now);
        assert.equal(retried.matched, true);
        await processDueScheduledNotifications({ now, maxJobs: 5 });
        const recovered = await NotificationScheduledSubscription.findById(job._id);
        assert.equal(recovered.status, SCHEDULED_JOB_STATUSES.COMPLETED);
        const inspectSource = await readFile(
            new URL('./inspect-notification-ops.mjs', import.meta.url),
            'utf8'
        );
        assert.equal(inspectSource.includes('--confirm-retry'), true);
        assert.equal(inspectSource.includes('--confirm-production-ops'), true);
    });

    await check('outbox drain runs after due-job processing in the same invocation', async () => {
        await isolateDueJobs();
        await isolateOutbox();
        await registerTrainerDevice('drainafter');
        const client = await makeClient('drainafter', 0);
        await NotificationOutbox.deleteMany({ clientId: client._id });
        sendImpl = async () => ({ messageId: 'mock' });
        sends.length = 0;
        const result = await runNotificationJobs({
            recoverFn: stubIdleStage,
            repairFn: stubIdleStage,
        });
        assert.equal(result.stages.at(-1), 'drain');
        assert.equal(result.stages.indexOf('subscription') < result.stages.indexOf('drain'), true);
        const job = await NotificationScheduledSubscription.findOne({
            subscriptionId: client.subscriptionId,
            scheduledUtcDate: now.toISOString().slice(0, 10),
        });
        assert.equal(job.status, SCHEDULED_JOB_STATUSES.COMPLETED);
        const row = await NotificationOutbox.findOne({
            clientId: client._id,
            type: 'subscription_expires_today',
            utcDate: now.toISOString().slice(0, 10),
        });
        assert.equal(row.status, OUTBOX_STATUSES.SENT);
        assert.equal(sends.length >= 1, true);
    });

    await check('cron authentication remains fail-closed after scheduler changes', async () => {
        const previousCron = process.env.CRON_SECRET;
        const previousLegacy = process.env.NOTIFICATION_CRON_SECRET;
        delete process.env.CRON_SECRET;
        delete process.env.NOTIFICATION_CRON_SECRET;
        try {
            const missingConfig = await request('GET', '/internal/notifications/run', {
                authorization: 'Bearer anything',
            });
            assert.equal(missingConfig.status, 503);
        } finally {
            if (previousCron === undefined) delete process.env.CRON_SECRET;
            else process.env.CRON_SECRET = previousCron;
            if (previousLegacy === undefined) delete process.env.NOTIFICATION_CRON_SECRET;
            else process.env.NOTIFICATION_CRON_SECRET = previousLegacy;
        }
        const vercel = JSON.parse(await readFile(new URL('../vercel.json', import.meta.url), 'utf8'));
        assert.equal(vercel.crons[0].schedule, '0 8 * * *');
    });

    await check('worker budget stays below the external scheduler timeout', async () => {
        assert.equal(SAFE_WORKER_BUDGET_MS, 20 * 1000);
        assert.equal(EXTERNAL_SCHEDULER_TIMEOUT_MS, 30 * 1000);
        assert.equal(SAFE_WORKER_BUDGET_MS < EXTERNAL_SCHEDULER_TIMEOUT_MS, true);
        const capped = await runNotificationJobs({
            timeBudgetMs: 40 * 1000,
            recoverFn: stubIdleStage,
            enqueueFn: stubIdleStage,
            drainFn: async () => ({ claimed: 0, sent: 0, skipped: 0, retried: 0, stoppedForBudget: false }),
            repairFn: stubIdleStage,
        });
        assert.equal(capped.budgets.totalMs, SAFE_WORKER_BUDGET_MS);
        const defaults = await runNotificationJobs({
            recoverFn: stubIdleStage,
            enqueueFn: stubIdleStage,
            drainFn: async () => ({ claimed: 0, sent: 0, skipped: 0, retried: 0, stoppedForBudget: false }),
            repairFn: stubIdleStage,
        });
        assert.equal(defaults.budgets.totalMs <= SAFE_WORKER_BUDGET_MS, true);
        assert.equal(defaults.budgets.totalMs < EXTERNAL_SCHEDULER_TIMEOUT_MS, true);
    });

    await check('budget exhaustion leaves due jobs for the next invocation', async () => {
        await isolateDueJobs();
        const first = await makeClient('budgetnext1', 0);
        const second = await makeClient('budgetnext2', 0);
        await NotificationOutbox.deleteMany({ clientId: { $in: [first._id, second._id] } });
        const paused = await runNotificationJobs({
            timeBudgetMs: 1,
            recoverFn: stubIdleStage,
            repairFn: stubIdleStage,
            drainFn: async () => ({ claimed: 0, sent: 0, skipped: 0, retried: 0, stoppedForBudget: true }),
        });
        assert.equal(paused.ok, true);
        assert.equal(paused.subscription.stoppedForBudget, true);
        assert.equal(
            await NotificationScheduledSubscription.countDocuments({
                subscriptionId: { $in: [first.subscriptionId, second.subscriptionId] },
                scheduledUtcDate: now.toISOString().slice(0, 10),
                status: SCHEDULED_JOB_STATUSES.PENDING,
            }),
            2
        );
        const resumed = await runNotificationJobs({
            recoverFn: stubIdleStage,
            repairFn: stubIdleStage,
            drainFn: async () => ({ claimed: 0, sent: 0, skipped: 0, retried: 0, stoppedForBudget: false }),
        });
        assert.equal(resumed.ok, true);
        assert.equal(
            await NotificationScheduledSubscription.countDocuments({
                subscriptionId: { $in: [first.subscriptionId, second.subscriptionId] },
                scheduledUtcDate: now.toISOString().slice(0, 10),
                status: SCHEDULED_JOB_STATUSES.COMPLETED,
            }),
            2
        );
    });

    await check('partial due processing resumes on the following run', async () => {
        await isolateDueJobs();
        const clients = [];
        for (let index = 0; index < 4; index += 1) {
            clients.push(await makeClient(`partialdue${index}`, 0));
        }
        await NotificationOutbox.deleteMany({ clientId: { $in: clients.map((client) => client._id) } });
        const first = await processDueScheduledNotifications({ now, maxJobs: 1 });
        assert.equal(first.claimed, 1);
        assert.equal(
            await NotificationScheduledSubscription.countDocuments({
                subscriptionId: { $in: clients.map((client) => client.subscriptionId) },
                scheduledUtcDate: now.toISOString().slice(0, 10),
                status: SCHEDULED_JOB_STATUSES.PENDING,
            }),
            3
        );
        await processDueScheduledNotifications({ now, maxJobs: 10 });
        assert.equal(
            await NotificationScheduledSubscription.countDocuments({
                subscriptionId: { $in: clients.map((client) => client.subscriptionId) },
                scheduledUtcDate: now.toISOString().slice(0, 10),
                status: SCHEDULED_JOB_STATUSES.COMPLETED,
            }),
            4
        );
    });

    await check('scheduler lock is released after a paused run', async () => {
        const result = await runNotificationJobs({
            timeBudgetMs: 1,
            recoverFn: stubIdleStage,
            enqueueFn: async () => ({ scanned: 0, enqueued: 0, stoppedForBudget: true, completedPass: false }),
            drainFn: async () => ({ claimed: 0, sent: 0, skipped: 0, retried: 0, stoppedForBudget: true }),
            repairFn: stubIdleStage,
        });
        assert.equal(result.locked, true);
        const lock = await NotificationSchedulerLock.findOne({ key: SCHEDULER_LOCK_KEY });
        assert.equal(Boolean(lock), true);
        assert.equal(new Date(lock.lockedUntil).getTime() <= Date.now(), true);
        const next = await runNotificationJobs({
            recoverFn: stubIdleStage,
            enqueueFn: stubIdleStage,
            drainFn: async () => ({ claimed: 0, sent: 0, skipped: 0, retried: 0, stoppedForBudget: false }),
            repairFn: stubIdleStage,
        });
        assert.equal(next.locked, true);
    });

    await check('authenticated scheduler endpoint returns while work may remain', async () => {
        await isolateDueJobs();
        await isolateOutbox();
        const previousCron = process.env.CRON_SECRET;
        const previousLegacy = process.env.NOTIFICATION_CRON_SECRET;
        process.env.CRON_SECRET = 'test-cron-secret-phase3';
        delete process.env.NOTIFICATION_CRON_SECRET;
        try {
            const started = Date.now();
            const res = await request('GET', '/internal/notifications/run', {
                authorization: 'Bearer test-cron-secret-phase3',
            });
            const elapsedMs = Date.now() - started;
            assert.equal(res.status, 200);
            assert.equal(res.json.data.ok, true);
            assert.equal(elapsedMs < EXTERNAL_SCHEDULER_TIMEOUT_MS, true);
            assert.equal(res.json.data.budgets.totalMs <= SAFE_WORKER_BUDGET_MS, true);
            const lock = await NotificationSchedulerLock.findOne({ key: SCHEDULER_LOCK_KEY });
            if (lock) {
                assert.equal(new Date(lock.lockedUntil).getTime() <= Date.now(), true);
            }
        } finally {
            if (previousCron === undefined) delete process.env.CRON_SECRET;
            else process.env.CRON_SECRET = previousCron;
            if (previousLegacy === undefined) delete process.env.NOTIFICATION_CRON_SECRET;
            else process.env.NOTIFICATION_CRON_SECRET = previousLegacy;
        }
    });

    server.close();
    resetFirebaseMessagingForTests();
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();

    const failed = results.filter((item) => !item).length;
    console.log(`\n${results.length - failed}/${results.length} passed`);
    if (failed) process.exitCode = 1;
}

main().catch(async (error) => {
    console.error(error);
    process.exitCode = 1;
    if (mongoose.connection.readyState) {
        await mongoose.connection.dropDatabase().catch(() => {});
        await mongoose.disconnect().catch(() => {});
    }
});
