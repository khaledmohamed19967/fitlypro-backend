/**
 * Testing-cluster integration checks for subscription update.
 * Run explicitly with: node scripts/test-client-subscription-update.mjs --target=testing
 * Creates and removes only the temporary users/subscriptions created here.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import mongoose from 'mongoose';
import config from '../src/config/index.js';
import app from '../src/app.js';
import User from '../src/modules/users/user.model.js';
import ClientSubscription from '../src/modules/client-subscriptions/client-subscription.model.js';
import ClientSubscriptionAudit from '../src/modules/client-subscriptions/client-subscription-audit.model.js';
import clientSubscriptionService from '../src/modules/client-subscriptions/client-subscription.service.js';
import { buildSubscriptionEndDate } from '../src/modules/client-subscriptions/client-subscription.helpers.js';
import { ApiError } from '../src/utils/ApiError.js';

const TESTING_HOST = 'fitlyflow-testing.skptcvb.mongodb.net';
const FIXED_NOW = new Date('2026-12-03T23:59:59.999Z');
const password = 'UpdateTestPass123';
const suffix = crypto.randomUUID();
const createdUserIds = [];
const createdSubscriptionIds = [];
const results = [];
let server;
const originalAuditCreate = ClientSubscriptionAudit.create;
const originalUserUpdateOne = User.updateOne;

const check = (name, callback) => callback.then(
    () => {
        results.push({ name, ok: true });
        console.log(`PASS: ${name}`);
    },
    (error) => {
        results.push({ name, ok: false });
        console.log(`FAIL: ${name} — ${error.message}`);
    }
);

const assertCode = async (name, fn, code, statusCode) => {
    await assert.rejects(fn, (error) => {
        assert.ok(error instanceof ApiError);
        assert.equal(error.statusCode, statusCode);
        assert.equal(error.errors?.[0]?.code, code);
        return true;
    }, name);
};

const createUser = async (role, ownerId = undefined) => {
    const user = await User.create({
        firstName: 'Subscription',
        lastName: `Update ${role}`,
        email: `sub-update-${role}-${crypto.randomUUID()}@example.com`,
        password,
        role,
        ...(ownerId ? { trainer: ownerId } : {}),
    });
    createdUserIds.push(user._id);
    return user;
};

const createSubscription = async (trainerId, clientId, {
    status = 'active',
    packageDuration = '1_month',
    startOffsetDays = 6,
    now = FIXED_NOW,
} = {}) => {
    const startDate = packageDuration === 'ongoing'
        ? new Date('2026-01-03T00:00:00.000Z')
        : new Date(Date.UTC(
            now.getUTCFullYear(),
            now.getUTCMonth(),
            now.getUTCDate() - startOffsetDays
        ));
    const endDate = buildSubscriptionEndDate({ packageDuration, startDate });
    const subscription = await ClientSubscription.create({
        trainerId,
        clientId,
        packageDuration,
        startDate,
        endDate,
        status,
    });
    createdSubscriptionIds.push(subscription._id);
    await User.updateOne(
        { _id: clientId },
        { $set: { startDate, endDate, packageDuration } }
    );
    return subscription;
};

const verifyTestingTarget = async () => {
    if (!process.argv.includes('--target=testing')) {
        throw new Error('Refusing to run without --target=testing');
    }
    if (
        process.env.NODE_ENV === 'production' ||
        process.env.APP_NODE_ENV === 'production' ||
        ['env:production', 'start:production'].includes(process.env.npm_lifecycle_event)
    ) {
        throw new Error('Refusing to run in production mode');
    }
    const uri = new URL(config.database.url ?? '');
    if (uri.hostname.toLowerCase() !== TESTING_HOST) {
        throw new Error('Refusing to run: active Mongo host is not the Testing host');
    }
    const srvRecords = await dns.resolveSrv(`_mongodb._tcp.${TESTING_HOST}`);
    const expectedHosts = new Set(
        srvRecords.map((record) => record.name.toLowerCase().replace(/\.$/, ''))
    );
    await mongoose.connect(config.database.url, { serverSelectionTimeoutMS: 15_000 });
    const connection = mongoose.connection;
    const actualHosts = [
        ...(connection.getClient()?.topology?.description?.servers?.keys?.() ?? []),
    ].map((host) => host.toLowerCase().replace(/:\d+$/, ''));
    if (
        !actualHosts.length ||
        !actualHosts.every((host) => expectedHosts.has(host)) ||
        !['ReplicaSetWithPrimary', 'Sharded'].includes(
            connection.getClient()?.topology?.description?.type
        ) ||
        /prod(uction)?/i.test(connection.name)
    ) {
        throw new Error('Refusing to run: Testing topology verification failed');
    }
};

const updateParams = (trainerId, clientId, packageDuration, now = FIXED_NOW) => ({
    trainerId: String(trainerId),
    actorId: String(trainerId),
    clientId: String(clientId),
    packageDuration,
    now,
});

async function main() {
    await verifyTestingTarget();
    const trainerA = await createUser('trainer');
    const trainerB = await createUser('trainer');

    const onTimeClient = await createUser('client', trainerA._id);
    const originalStart = new Date('2026-11-27T13:45:12.345Z');
    const initial = await ClientSubscription.create({
        trainerId: trainerA._id,
        clientId: onTimeClient._id,
        packageDuration: '1_month',
        startDate: originalStart,
        endDate: new Date('2026-12-27T13:45:12.345Z'),
        status: 'active',
    });
    createdSubscriptionIds.push(initial._id);
    await User.updateOne({ _id: onTimeClient._id }, { $set: {
        startDate: originalStart,
        endDate: initial.endDate,
        packageDuration: '1_month',
    } });

    await check('in-place update preserves original timestamp and computes from it', (async () => {
        const updated = await clientSubscriptionService.updateSubscription(
            updateParams(trainerA._id, onTimeClient._id, '3_months')
        );
        assert.equal(updated.id, String(initial._id));
        assert.equal(updated.startDate, originalStart.toISOString());
        assert.equal(updated.endDate, '2027-02-27T13:45:12.345Z');
        assert.equal(updated.packageDuration, '3_months');
        assert.equal(await ClientSubscription.countDocuments({ clientId: onTimeClient._id }), 1);

        const snapshot = await User.findById(onTimeClient._id).select('startDate endDate packageDuration').lean();
        assert.equal(snapshot.startDate.toISOString(), originalStart.toISOString());
        assert.equal(snapshot.endDate.toISOString(), updated.endDate);
        assert.equal(snapshot.packageDuration, '3_months');

        const audit = await ClientSubscriptionAudit.findOne({ subscriptionId: initial._id }).lean();
        assert.ok(audit);
        assert.equal(String(audit.trainerId), String(trainerA._id));
        assert.equal(String(audit.clientId), String(onTimeClient._id));
        assert.equal(String(audit.actorId), String(trainerA._id));
        assert.equal(audit.previousPackageDuration, '1_month');
        assert.equal(audit.newPackageDuration, '3_months');
        assert.equal(audit.previousEndDate.toISOString(), initial.endDate.toISOString());
        assert.equal(audit.newEndDate.toISOString(), updated.endDate);
        assert.ok(audit.modifiedAt instanceof Date);
    })());

    const todayEndClient = await createUser('client', trainerA._id);
    const todayStart = new Date('2026-11-27T13:45:12.345Z');
    const todayEndSubscription = await ClientSubscription.create({
        trainerId: trainerA._id,
        clientId: todayEndClient._id,
        packageDuration: '1_month',
        startDate: todayStart,
        endDate: new Date('2026-12-27T13:45:12.345Z'),
        status: 'active',
    });
    createdSubscriptionIds.push(todayEndSubscription._id);
    await User.updateOne({ _id: todayEndClient._id }, { $set: {
        startDate: todayStart,
        endDate: todayEndSubscription.endDate,
        packageDuration: '1_month',
    } });
    await check('sixth UTC calendar day from start remains editable', (async () => {
        const updated = await clientSubscriptionService.updateSubscription(
            updateParams(trainerA._id, todayEndClient._id, '1_month')
        );
        assert.equal(updated.startDate, todayStart.toISOString());
        assert.equal(updated.endDate, todayEndSubscription.endDate.toISOString());
        assert.equal(
            await ClientSubscriptionAudit.countDocuments({ subscriptionId: todayEndSubscription._id }),
            1
        );
    })());

    const pastWindowClient = await createUser('client', trainerA._id);
    const pastStart = new Date('2025-12-03T13:45:12.345Z');
    const pastEndSubscription = await ClientSubscription.create({
        trainerId: trainerA._id,
        clientId: pastWindowClient._id,
        packageDuration: '12_months',
        startDate: pastStart,
        endDate: new Date('2026-12-03T13:45:12.345Z'),
        status: 'active',
    });
    createdSubscriptionIds.push(pastEndSubscription._id);
    await User.updateOne({ _id: pastWindowClient._id }, { $set: {
        startDate: pastStart,
        endDate: pastEndSubscription.endDate,
        packageDuration: '12_months',
    } });
    await check('subscription outside the start-date window is rejected without writes', (async () => {
        const beforeSub = await ClientSubscription.findById(pastEndSubscription._id).lean();
        const beforeClient = await User.findById(pastWindowClient._id)
            .select('startDate endDate packageDuration').lean();
        await assertCode('outside edit window', () =>
            clientSubscriptionService.updateSubscription(
                updateParams(trainerA._id, pastWindowClient._id, '1_month')
            ), 'SUBSCRIPTION_EDIT_WINDOW_EXPIRED', 409);

        const afterSub = await ClientSubscription.findById(pastEndSubscription._id).lean();
        const afterClient = await User.findById(pastWindowClient._id)
            .select('startDate endDate packageDuration').lean();
        assert.equal(afterSub.packageDuration, beforeSub.packageDuration);
        assert.equal(afterSub.startDate.toISOString(), beforeSub.startDate.toISOString());
        assert.equal(afterSub.endDate.toISOString(), beforeSub.endDate.toISOString());
        assert.equal(afterClient.packageDuration, beforeClient.packageDuration);
        assert.equal(afterClient.startDate.toISOString(), beforeClient.startDate.toISOString());
        assert.equal(afterClient.endDate.toISOString(), beforeClient.endDate.toISOString());
        assert.equal(
            await ClientSubscriptionAudit.countDocuments({ subscriptionId: pastEndSubscription._id }),
            0
        );
    })());

    const ongoingTargetClient = await createUser('client', trainerA._id);
    const ongoingTarget = await createSubscription(
        trainerA._id,
        ongoingTargetClient._id,
        { startOffsetDays: 6 }
    );
    await check('finite subscription can be updated to ongoing with null end date', (async () => {
        const updated = await clientSubscriptionService.updateSubscription(
            updateParams(trainerA._id, ongoingTargetClient._id, 'ongoing')
        );
        assert.equal(updated.id, String(ongoingTarget._id));
        assert.equal(updated.packageDuration, 'ongoing');
        assert.equal(updated.endDate, null);
        const snapshot = await User.findById(ongoingTargetClient._id)
            .select('packageDuration endDate')
            .lean();
        assert.equal(snapshot.packageDuration, 'ongoing');
        assert.equal(snapshot.endDate, null);
        const audit = await ClientSubscriptionAudit.findOne({
            subscriptionId: ongoingTarget._id,
        }).lean();
        assert.ok(audit);
        assert.equal(audit.newEndDate, null);
    })());

    for (const [label, startOffsetDays, expectedCode] of [
        ['seven days since start', 7, 'SUBSCRIPTION_EDIT_WINDOW_EXPIRED'],
        ['eight days since start', 8, 'SUBSCRIPTION_EDIT_WINDOW_EXPIRED'],
        ['future start date', -1, 'SUBSCRIPTION_EDIT_WINDOW_EXPIRED'],
        ['expired subscription', 39, 'SUBSCRIPTION_ALREADY_EXPIRED'],
    ]) {
        const client = await createUser('client', trainerA._id);
        await createSubscription(trainerA._id, client._id, { startOffsetDays });
        await check(`${label} update rejection`,
            assertCode('eligibility', () => clientSubscriptionService.updateSubscription(
                updateParams(trainerA._id, client._id, '3_months')
            ), expectedCode, 409));
    }

    for (const [status, code] of [
        ['completed', 'SUBSCRIPTION_COMPLETED'],
        ['cancelled', 'SUBSCRIPTION_CANCELLED'],
    ]) {
        const client = await createUser('client', trainerA._id);
        await createSubscription(trainerA._id, client._id, { status, startOffsetDays: 6 });
        await check(`${status} update rejection`, assertCode(status, () =>
            clientSubscriptionService.updateSubscription(
                updateParams(trainerA._id, client._id, '3_months')
            ), code, 409));
    }

    const ongoingClient = await createUser('client', trainerA._id);
    await createSubscription(trainerA._id, ongoingClient._id, {
        packageDuration: 'ongoing',
    });
    await check('ongoing update rejection', assertCode('ongoing', () =>
        clientSubscriptionService.updateSubscription(
            updateParams(trainerA._id, ongoingClient._id, '3_months')
        ), 'ONGOING_SUBSCRIPTION_NOT_EDITABLE', 409));

    const noSubscriptionClient = await createUser('client', trainerA._id);
    await check('missing subscription returns 404', assertCode('missing', () =>
        clientSubscriptionService.updateSubscription(
            updateParams(trainerA._id, noSubscriptionClient._id, '3_months')
        ), 'SUBSCRIPTION_NOT_FOUND', 404));

    const foreignClient = await createUser('client', trainerB._id);
    await createSubscription(trainerB._id, foreignClient._id, { startOffsetDays: 6 });
    await check('trainer ownership is enforced with stable code', assertCode('ownership', () =>
        clientSubscriptionService.updateSubscription(
            updateParams(trainerA._id, foreignClient._id, '3_months')
        ), 'CLIENT_NOT_OWNED_BY_TRAINER', 403));

    const invalidClient = await createUser('client', trainerA._id);
    await createSubscription(trainerA._id, invalidClient._id, { startOffsetDays: 6 });
    await check('invalid duration returns stable code', assertCode('duration', () =>
        clientSubscriptionService.updateSubscription(
            updateParams(trainerA._id, invalidClient._id, '4_weeks')
        ), 'INVALID_PACKAGE_DURATION', 400));

    const auditFailureClient = await createUser('client', trainerA._id);
    const auditFailureSubscription = await createSubscription(
        trainerA._id,
        auditFailureClient._id,
        { startOffsetDays: 6 }
    );
    const originalCreate = ClientSubscriptionAudit.create;
    ClientSubscriptionAudit.create = async () => {
        throw new Error('simulated audit persistence failure');
    };
    await check('audit failure rolls back subscription and snapshot', (async () => {
        await assert.rejects(
            clientSubscriptionService.updateSubscription(
                updateParams(trainerA._id, auditFailureClient._id, '3_months')
            ),
            (error) => error.statusCode === 500 && !/Mongo|transaction|simulated/i.test(error.message)
        );
        const savedSubscription = await ClientSubscription.findById(auditFailureSubscription._id).lean();
        const savedClient = await User.findById(auditFailureClient._id).select('packageDuration endDate').lean();
        assert.equal(savedSubscription.packageDuration, '1_month');
        assert.equal(savedClient.packageDuration, '1_month');
        assert.equal(
            await ClientSubscriptionAudit.countDocuments({ subscriptionId: auditFailureSubscription._id }),
            0
        );
    })());
    ClientSubscriptionAudit.create = originalCreate;

    const snapshotFailureClient = await createUser('client', trainerA._id);
    const snapshotFailureSubscription = await createSubscription(
        trainerA._id,
        snapshotFailureClient._id,
        { startOffsetDays: 6 }
    );
    User.updateOne = async (filter, ...args) => {
        if (String(filter?._id) === String(snapshotFailureClient._id)) {
            throw new Error('simulated snapshot persistence failure');
        }
        return originalUserUpdateOne.call(User, filter, ...args);
    };
    await check('snapshot failure rolls back subscription and audit', (async () => {
        await assert.rejects(
            clientSubscriptionService.updateSubscription(
                updateParams(trainerA._id, snapshotFailureClient._id, '3_months')
            ),
            (error) => error.statusCode === 500 && !/Mongo|transaction|simulated/i.test(error.message)
        );
        const savedSubscription = await ClientSubscription.findById(snapshotFailureSubscription._id).lean();
        const auditCount = await ClientSubscriptionAudit.countDocuments({
            subscriptionId: snapshotFailureSubscription._id,
        });
        assert.equal(savedSubscription.packageDuration, '1_month');
        assert.equal(auditCount, 0);
    })());
    User.updateOne = originalUserUpdateOne;

    const raceClient = await createUser('client', trainerA._id);
    await createSubscription(trainerA._id, raceClient._id, { startOffsetDays: 6 });
    await check('concurrent updates cannot silently overwrite', (async () => {
        const outcomes = await Promise.allSettled([
            clientSubscriptionService.updateSubscription(
                updateParams(trainerA._id, raceClient._id, '3_months')
            ),
            clientSubscriptionService.updateSubscription(
                updateParams(trainerA._id, raceClient._id, '6_months')
            ),
        ]);
        assert.equal(outcomes.filter((item) => item.status === 'fulfilled').length, 1);
        const rejected = outcomes.find((item) => item.status === 'rejected');
        assert.ok(rejected?.reason instanceof ApiError);
        assert.equal(rejected.reason.statusCode, 409);
        const savedSub = await ClientSubscription.findOne({ clientId: raceClient._id, status: 'active' }).lean();
        const savedClient = await User.findById(raceClient._id).select('packageDuration endDate').lean();
        const audits = await ClientSubscriptionAudit.find({ subscriptionId: savedSub._id }).lean();
        assert.equal(audits.length, 1);
        assert.equal(savedClient.packageDuration, savedSub.packageDuration);
        assert.equal(savedClient.endDate.toISOString(), savedSub.endDate.toISOString());
    })());

    // Exercise the real HTTP middleware/controller path using this temporary trainer.
    const httpClient = await createUser('client', trainerA._id);
    const httpSubscription = await createSubscription(trainerA._id, httpClient._id, {
        now: new Date(),
        startOffsetDays: 6,
    });
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => {
        server.once('listening', resolve);
        server.once('error', reject);
    });
    const base = `http://127.0.0.1:${server.address().port}${config.api.prefix}`;
    const login = await fetch(`${base}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: trainerA.email, password }),
    });
    const loginJson = await login.json();
    const token = loginJson?.data?.token;
    assert.equal(login.status, 200);
    assert.ok(token);

    await check('authenticated PATCH route returns updated subscription', (async () => {
        const response = await fetch(`${base}/clients/${httpClient._id}/subscription`, {
            method: 'PATCH',
            headers: {
                authorization: `Bearer ${token}`,
                'content-type': 'application/json',
            },
            body: JSON.stringify({ packageDuration: '6_months' }),
        });
        const json = await response.json();
        assert.equal(response.status, 200);
        assert.equal(json.data.subscription.id, String(httpSubscription._id));
        assert.equal(json.data.subscription.packageDuration, '6_months');
        assert.equal(json.data.subscription.startDate, httpSubscription.startDate.toISOString());
    })());

    const outsideWindowClient = await createUser('client', trainerA._id);
    const outsideWindowSubscription = await createSubscription(
        trainerA._id,
        outsideWindowClient._id,
        { now: new Date(), startOffsetDays: 7 }
    );
    await check('authenticated PATCH rejects a subscription outside the start window', (async () => {
        const response = await fetch(
            `${base}/clients/${outsideWindowClient._id}/subscription`,
            {
                method: 'PATCH',
                headers: {
                    authorization: `Bearer ${token}`,
                    'content-type': 'application/json',
                },
                body: JSON.stringify({ packageDuration: '3_months' }),
            }
        );
        const json = await response.json();
        assert.equal(response.status, 409);
        assert.equal(json.errors?.[0]?.code, 'SUBSCRIPTION_EDIT_WINDOW_EXPIRED');
        const unchanged = await ClientSubscription.findById(outsideWindowSubscription._id).lean();
        assert.equal(unchanged.packageDuration, outsideWindowSubscription.packageDuration);
        assert.equal(unchanged.startDate.toISOString(), outsideWindowSubscription.startDate.toISOString());
        assert.equal(
            await ClientSubscriptionAudit.countDocuments({ subscriptionId: outsideWindowSubscription._id }),
            0
        );
    })());

    await check('PATCH invalid duration returns stable code', (async () => {
        const response = await fetch(`${base}/clients/${httpClient._id}/subscription`, {
            method: 'PATCH',
            headers: {
                authorization: `Bearer ${token}`,
                'content-type': 'application/json',
            },
            body: JSON.stringify({ packageDuration: '4_weeks' }),
        });
        const json = await response.json();
        assert.equal(response.status, 400);
        assert.equal(json.errors?.[0]?.code, 'INVALID_PACKAGE_DURATION');
    })());

    await check('PATCH rejects client-supplied start date', (async () => {
        const response = await fetch(`${base}/clients/${httpClient._id}/subscription`, {
            method: 'PATCH',
            headers: {
                authorization: `Bearer ${token}`,
                'content-type': 'application/json',
            },
            body: JSON.stringify({
                packageDuration: '6_months',
                startDate: '2026-11-01',
            }),
        });
        const json = await response.json();
        assert.equal(response.status, 400);
        assert.equal(json.message, 'Validation failed');
        assert.equal(json.errors?.[0]?.field, 'startDate');
    })());

    const failed = results.filter((result) => !result.ok);
    console.log(`\n${results.length - failed.length}/${results.length} integration checks passed`);
    if (failed.length) process.exitCode = 1;
}

main()
    .catch((error) => {
        console.error(error.message || 'Subscription update integration test failed');
        process.exitCode = 1;
    })
    .finally(async () => {
        ClientSubscriptionAudit.create = originalAuditCreate;
        User.updateOne = originalUserUpdateOne;
        if (server) {
            await new Promise((resolve) => server.close(resolve));
        }
        if (mongoose.connection.readyState === 1) {
            await ClientSubscriptionAudit.deleteMany({
                subscriptionId: { $in: createdSubscriptionIds },
            });
            await ClientSubscription.deleteMany({ _id: { $in: createdSubscriptionIds } });
            await User.deleteMany({ _id: { $in: createdUserIds } });
            await mongoose.disconnect();
        }
    });
