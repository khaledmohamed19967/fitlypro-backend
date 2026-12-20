/**
 * Trainer Notification Center tests. Testing MongoDB, mocked Firebase. No real pushes.
 * node scripts/test-notification-center.mjs --target=testing
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import mongoose from 'mongoose';
import config from '../src/config/index.js';
import app from '../src/app.js';
import User from '../src/modules/users/user.model.js';
import Notification from '../src/modules/notifications/notification.model.js';
import NotificationOutbox from '../src/modules/notifications/notification-outbox.model.js';
import NotificationScheduledSubscription from '../src/modules/notifications/notification-scheduled-subscription.model.js';
import ClientRegistrationRequest from '../src/modules/client-registration-requests/client-registration-request.model.js';
import ClientSubscription from '../src/modules/client-subscriptions/client-subscription.model.js';
import { CLIENT_REGISTRATION_REQUEST_STATUS } from '../src/modules/client-registration-requests/client-registration-request.constants.js';
import {
    setFirebaseMessagingForTests,
    resetFirebaseMessagingForTests,
} from '../src/integrations/firebase/admin.js';
import { ensureNotificationIndexes } from '../src/modules/notifications/notification.indexes.js';
import {
    enqueueRegistrationSubmitted,
    enqueueSubscriptionNotification,
    processOutboxBatch,
    registrationIdempotencyKey,
    subscriptionIdempotencyKey,
} from '../src/modules/notifications/notification.outbox.service.js';
import { persistTrainerInboxNotification } from '../src/modules/notifications/notification.persist.service.js';
import { recoverMissingRegistrationNotifications } from '../src/modules/notifications/notification.recovery.service.js';
import { processDueScheduledNotifications } from '../src/modules/notifications/notification.subscription-due.service.js';
import { NOTIFICATION_TYPES } from '../src/modules/notifications/notification.constants.js';
import { readFile } from 'node:fs/promises';

const TESTING_HOST = 'fitlyflow-testing.skptcvb.mongodb.net';
const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
const testDatabaseName = `ffinbox-${suffix}`;
const results = [];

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
    const actual = (uri.searchParams.get('hosts') || '')
        .split(',')
        .map((h) => h.trim().toLowerCase())
        .filter(Boolean);
    if (actual.some((h) => !expected.has(h.split(':')[0]))) {
        throw new Error('Refusing: URI hosts mismatch');
    }
    uri.pathname = `/${testDatabaseName}`;
    return uri.toString();
};

const utcDate = (offsetDays, now = new Date()) =>
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offsetDays));

async function main() {
    const uri = await verifyTarget();
    await mongoose.connect(uri, { autoIndex: false, autoCreate: false });
    await ensureNotificationIndexes(mongoose.connection.db, { execute: true });
    setFirebaseMessagingForTests({
        send: async () => {
            throw new Error('FCM should not be required for inbox persistence');
        },
    });

    const server = await new Promise((resolve) => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    const api = `http://127.0.0.1:${server.address().port}${config.api.prefix}`;
    const request = async (method, path, { token, body } = {}) => {
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers.Authorization = `Bearer ${token}`;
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
        firstName: 'Inbox',
        lastName: 'Trainer',
        email: `inbox-trainer-${suffix}@test.com`,
        password,
        role: 'trainer',
    });
    const otherTrainer = await User.create({
        firstName: 'Other',
        lastName: 'Trainer',
        email: `inbox-other-${suffix}@test.com`,
        password,
        role: 'trainer',
    });
    const clientUser = await User.create({
        firstName: 'Inbox',
        lastName: 'Client',
        email: `inbox-client-${suffix}@test.com`,
        password,
        role: 'client',
        trainer: trainer._id,
    });

    const login = async (email) => {
        const res = await request('POST', '/auth/login', { body: { email, password } });
        assert.equal(res.status, 200);
        return res.json.data.token;
    };
    const trainerToken = await login(trainer.email);
    const otherToken = await login(otherTrainer.email);
    const clientToken = await login(clientUser.email);

    const makeRequest = async (label) =>
        ClientRegistrationRequest.create({
            invitationId: new mongoose.Types.ObjectId(),
            trainerId: trainer._id,
            firstName: 'Pat',
            lastName: label,
            email: `inbox-req-${label}-${suffix}@test.com`,
            phone: '15550001991',
            primaryFitnessGoal: 'general_fitness',
            approvalStatus: CLIENT_REGISTRATION_REQUEST_STATUS.PENDING,
        });

    await check('model validation requires inbox fields', async () => {
        await assert.rejects(() => Notification.create({ title: 'Missing fields' }));
        const created = await Notification.create({
            recipientUserId: trainer._id,
            recipientRole: 'trainer',
            type: NOTIFICATION_TYPES.REGISTRATION_SUBMITTED,
            title: 'New registration request',
            body: 'Pat Model submitted a registration form.',
            entityType: 'registration_request',
            entityId: new mongoose.Types.ObjectId(),
            actionUrl: '/trainer/clients',
            dedupeKey: `model:${suffix}`,
        });
        assert.equal(created.readAt, null);
        assert.ok(created.createdAt);
        await Notification.deleteOne({ _id: created._id });
    });

    await check('unique dedupe key prevents a second inbox row', async () => {
        const requestDoc = await makeRequest('Dedupe');
        const first = await persistTrainerInboxNotification({
            type: NOTIFICATION_TYPES.REGISTRATION_SUBMITTED,
            recipientUserId: trainer._id,
            registrationRequestId: requestDoc._id,
            dedupeKey: registrationIdempotencyKey(requestDoc._id),
        });
        const second = await persistTrainerInboxNotification({
            type: NOTIFICATION_TYPES.REGISTRATION_SUBMITTED,
            recipientUserId: trainer._id,
            registrationRequestId: requestDoc._id,
            dedupeKey: registrationIdempotencyKey(requestDoc._id),
        });
        assert.equal(first, true);
        assert.equal(second, true);
        assert.equal(
            await Notification.countDocuments({
                recipientUserId: trainer._id,
                dedupeKey: registrationIdempotencyKey(requestDoc._id),
            }),
            1
        );
    });

    await check('registration enqueue creates one trainer inbox item', async () => {
        const requestDoc = await makeRequest('Enqueue');
        const created = await enqueueRegistrationSubmitted(requestDoc);
        assert.equal(created, true);
        const rows = await Notification.find({
            recipientUserId: trainer._id,
            dedupeKey: registrationIdempotencyKey(requestDoc._id),
        }).lean();
        assert.equal(rows.length, 1);
        assert.equal(rows[0].type, NOTIFICATION_TYPES.REGISTRATION_SUBMITTED);
        assert.equal(rows[0].title, 'New registration request');
        assert.equal(rows[0].entityType, 'registration_request');
        assert.equal(String(rows[0].entityId), String(requestDoc._id));
        assert.equal(rows[0].actionUrl, '/trainer/clients');
        assert.equal(rows[0].recipientRole, 'trainer');
        assert.equal(JSON.stringify(rows[0]).includes('lastError'), false);
    });

    await check('repeated registration enqueue does not duplicate the inbox item', async () => {
        const requestDoc = await makeRequest('Retry');
        await enqueueRegistrationSubmitted(requestDoc);
        const second = await enqueueRegistrationSubmitted(requestDoc);
        assert.equal(second, false);
        assert.equal(
            await Notification.countDocuments({
                dedupeKey: registrationIdempotencyKey(requestDoc._id),
            }),
            1
        );
    });

    await check('registration recovery recreates a missing inbox item without duplication', async () => {
        const requestDoc = await makeRequest('Recover');
        await enqueueRegistrationSubmitted(requestDoc);
        await Notification.deleteMany({
            dedupeKey: registrationIdempotencyKey(requestDoc._id),
        });
        const summary = await recoverMissingRegistrationNotifications({ batchSize: 50 });
        assert.equal(summary.existing >= 1, true);
        assert.equal(
            await Notification.countDocuments({
                dedupeKey: registrationIdempotencyKey(requestDoc._id),
            }),
            1
        );
        await recoverMissingRegistrationNotifications({ batchSize: 50 });
        assert.equal(
            await Notification.countDocuments({
                dedupeKey: registrationIdempotencyKey(requestDoc._id),
            }),
            1
        );
    });

    const makeClient = async (label, trainerId = trainer._id) =>
        User.create({
            firstName: 'Client',
            lastName: label,
            email: `inbox-sub-${label}-${suffix}@test.com`,
            password,
            role: 'client',
            trainer: trainerId,
        });

    const makeSubscription = async (client, endOffsetDays) =>
        ClientSubscription.create({
            clientId: client._id,
            trainerId: trainer._id,
            status: 'active',
            startDate: utcDate(-20),
            endDate: utcDate(endOffsetDays),
            packageDuration: '1_month',
        });

    await check('subscription enqueue creates inbox items for all three types', async () => {
        const cases = [
            [NOTIFICATION_TYPES.SUBSCRIPTION_EXPIRING_SOON, 3, 'Subscription expiring soon'],
            [NOTIFICATION_TYPES.SUBSCRIPTION_EXPIRES_TODAY, 0, 'Subscription expires today'],
            [NOTIFICATION_TYPES.SUBSCRIPTION_EXPIRED, -2, 'Subscription expired'],
        ];
        for (const [type, offset, title] of cases) {
            const client = await makeClient(type.slice(-6));
            const subscription = await makeSubscription(client, offset);
            const created = await enqueueSubscriptionNotification({
                clientId: client._id,
                trainerId: trainer._id,
                subscriptionId: subscription._id,
                subscriptionVersion: subscription.__v,
                type,
                now: utcDate(0),
            });
            assert.equal(created, true);
            const utc = utcDate(0).toISOString().slice(0, 10);
            const row = await Notification.findOne({
                dedupeKey: subscriptionIdempotencyKey(subscription._id, type, utc),
            }).lean();
            assert.ok(row);
            assert.equal(row.title, title);
            assert.equal(row.entityType, 'client');
            assert.equal(String(row.entityId), String(client._id));
            assert.equal(String(row.recipientUserId), String(trainer._id));
        }
    });

    await check('subscription due-job enqueue persists one inbox item', async () => {
        const client = await makeClient('DueJob');
        const subscription = await makeSubscription(client, 0);
        const utc = utcDate(0).toISOString().slice(0, 10);
        await NotificationScheduledSubscription.create({
            idempotencyKey: `job:${subscription._id}:today`,
            subscriptionId: subscription._id,
            clientId: client._id,
            trainerId: trainer._id,
            type: NOTIFICATION_TYPES.SUBSCRIPTION_EXPIRES_TODAY,
            scheduledAt: utcDate(0),
            scheduledUtcDate: utc,
            expectedEndDate: subscription.endDate,
            subscriptionVersion: subscription.__v ?? 0,
            status: 'pending',
            nextRetryAt: utcDate(0),
        });
        const summary = await processDueScheduledNotifications({ maxJobs: 5 });
        assert.equal(summary.completed >= 1, true);
        const key = subscriptionIdempotencyKey(
            subscription._id,
            NOTIFICATION_TYPES.SUBSCRIPTION_EXPIRES_TODAY,
            utc
        );
        assert.equal(await NotificationOutbox.countDocuments({ idempotencyKey: key }), 1);
        assert.equal(await Notification.countDocuments({ dedupeKey: key }), 1);
        await processDueScheduledNotifications({ maxJobs: 5 });
        assert.equal(await Notification.countDocuments({ dedupeKey: key }), 1);
    });

    await check('FCM delivery failure does not remove the inbox item', async () => {
        const requestDoc = await makeRequest('FcmFail');
        await enqueueRegistrationSubmitted(requestDoc);
        const registered = await request('POST', '/notifications/devices', {
            token: trainerToken,
            body: { token: `inbox-device-${'a'.repeat(32)}`, platform: 'web' },
        });
        assert.equal(registered.status, 200);
        await processOutboxBatch({ limit: 20 });
        const outbox = await NotificationOutbox.findOne({
            registrationRequestId: requestDoc._id,
        }).lean();
        assert.ok(outbox);
        assert.notEqual(outbox.status, 'sent');
        assert.equal(
            await Notification.countDocuments({
                dedupeKey: registrationIdempotencyKey(requestDoc._id),
            }),
            1
        );
    });

    await check('list all and unread filters with deterministic pagination', async () => {
        await Notification.deleteMany({ recipientUserId: trainer._id });
        const created = [];
        for (let index = 0; index < 3; index += 1) {
            created.push(
                await Notification.create({
                    recipientUserId: trainer._id,
                    recipientRole: 'trainer',
                    type: NOTIFICATION_TYPES.SUBSCRIPTION_EXPIRED,
                    title: `Item ${index}`,
                    body: `Body ${index}`,
                    entityType: 'client',
                    entityId: clientUser._id,
                    actionUrl: '/trainer/clients',
                    dedupeKey: `page:${suffix}:${index}`,
                    createdAt: new Date(Date.UTC(2026, 11, 20, 10, index, 0)),
                })
            );
        }
        await Notification.updateOne({ _id: created[0]._id }, { $set: { readAt: new Date() } });

        const all = await request('GET', '/notifications?status=all&page=1&limit=2', {
            token: trainerToken,
        });
        assert.equal(all.status, 200);
        assert.equal(all.json.data.items.length, 2);
        assert.equal(all.json.data.total, 3);
        assert.equal(all.json.data.unreadCount, 2);
        assert.equal(all.json.data.items[0].title, 'Item 2');
        assert.equal(all.json.data.items[1].title, 'Item 1');

        const unread = await request('GET', '/notifications?status=unread&page=1&limit=20', {
            token: trainerToken,
        });
        assert.equal(unread.status, 200);
        assert.equal(unread.json.data.items.length, 2);
        assert.equal(unread.json.data.items.every((item) => item.read === false), true);
    });

    await check('unread count returns only the authenticated trainer total', async () => {
        const res = await request('GET', '/notifications/unread-count', { token: trainerToken });
        assert.equal(res.status, 200);
        assert.equal(typeof res.json.data.unreadCount, 'number');
        const other = await request('GET', '/notifications/unread-count', { token: otherToken });
        assert.equal(other.status, 200);
        assert.equal(other.json.data.unreadCount, 0);
    });

    await check('mark one read is idempotent and owner-scoped', async () => {
        const row = await Notification.findOne({
            recipientUserId: trainer._id,
            readAt: null,
        }).lean();
        const first = await request('PATCH', `/notifications/${row._id}/read`, {
            token: trainerToken,
        });
        assert.equal(first.status, 200);
        assert.equal(first.json.data.read, true);
        assert.ok(first.json.data.readAt);
        const second = await request('PATCH', `/notifications/${row._id}/read`, {
            token: trainerToken,
        });
        assert.equal(second.status, 200);
        assert.equal(second.json.data.readAt, first.json.data.readAt);

        const stolen = await request('PATCH', `/notifications/${row._id}/read`, {
            token: otherToken,
        });
        assert.equal(stolen.status, 404);
    });

    await check('mark all read updates only the authenticated trainer', async () => {
        await Notification.create({
            recipientUserId: otherTrainer._id,
            recipientRole: 'trainer',
            type: NOTIFICATION_TYPES.REGISTRATION_SUBMITTED,
            title: 'Other trainer item',
            body: 'Should stay unread.',
            entityType: 'registration_request',
            entityId: new mongoose.Types.ObjectId(),
            actionUrl: '/trainer/clients',
            dedupeKey: `other:${suffix}`,
        });
        const res = await request('POST', '/notifications/read-all', { token: trainerToken });
        assert.equal(res.status, 200);
        assert.equal(res.json.data.unreadCount, 0);
        assert.equal(
            await Notification.countDocuments({ recipientUserId: trainer._id, readAt: null }),
            0
        );
        assert.equal(
            await Notification.countDocuments({ recipientUserId: otherTrainer._id, readAt: null }),
            1
        );
    });

    await check('client role cannot access trainer notification APIs', async () => {
        const list = await request('GET', '/notifications', { token: clientToken });
        assert.equal(list.status, 403);
        const count = await request('GET', '/notifications/unread-count', { token: clientToken });
        assert.equal(count.status, 403);
        const readAll = await request('POST', '/notifications/read-all', { token: clientToken });
        assert.equal(readAll.status, 403);
        const markOne = await request(
            'PATCH',
            `/notifications/${new mongoose.Types.ObjectId()}/read`,
            { token: clientToken }
        );
        assert.equal(markOne.status, 403);
    });

    await check('invalid query parameters and ids are rejected', async () => {
        const badStatus = await request('GET', '/notifications?status=maybe', { token: trainerToken });
        assert.equal(badStatus.status, 400);
        const badLimit = await request('GET', '/notifications?limit=500', { token: trainerToken });
        assert.equal(badLimit.status, 400);
        const badId = await request('PATCH', '/notifications/not-an-id/read', { token: trainerToken });
        assert.equal(badId.status, 400);
        const missing = await request('PATCH', `/notifications/${new mongoose.Types.ObjectId()}/read`, {
            token: trainerToken,
        });
        assert.equal(missing.status, 404);
    });

    await check('unauthenticated notification list is rejected', async () => {
        const res = await request('GET', '/notifications');
        assert.equal(res.status, 401);
    });

    await check('route registration keeps static paths ahead of id params', async () => {
        const routes = (
            await readFile(
                new URL('../src/modules/notifications/notification.routes.js', import.meta.url),
                'utf8'
            )
        ).replaceAll('\r\n', '\n');
        const unreadAt = routes.indexOf("'/unread-count'");
        const listAt = routes.indexOf("router.get(\n    '/'");
        const readAllAt = routes.indexOf("'/read-all'");
        const idAt = routes.indexOf("'/:id/read'");
        assert.equal(unreadAt > 0 && listAt > unreadAt && readAllAt > listAt && idAt > readAllAt, true);
        assert.match(routes, /authorize\('trainer'\)/);
        const devices = await request('GET', '/notifications/devices', { token: trainerToken });
        assert.equal(devices.status, 200);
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
