/**
 * Testing-only fixtures for subscription expiry dashboard coverage.
 * Run explicitly with: node scripts/seed-subscription-lifecycle-testing.mjs --target=testing
 */
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import mongoose from 'mongoose';
import config from '../src/config/index.js';
import User from '../src/modules/users/user.model.js';
import ClientSubscription from '../src/modules/client-subscriptions/client-subscription.model.js';
import clientService from '../src/modules/clients/client.service.js';
import clientSubscriptionService from '../src/modules/client-subscriptions/client-subscription.service.js';
import { syncUserPackageSnapshotFromSubscription } from '../src/modules/client-subscriptions/client-subscription.helpers.js';
import { buildClientListScopeQuery } from '../src/modules/clients/client.list-scope.js';
import { summarizeClientRoster } from '../src/modules/clients/client.list-summary.js';

const TARGET_TRAINER_ID = '6b0e2548d8612f108defe7d6';
const EXPECTED_TESTING_HOST = 'fitlyflow-testing.skptcvb.mongodb.net';
const FIXTURE_MARKER = 'FITLY_TEST_FIXTURE:subscription-lifecycle';
const SPECS = [
    {
        key: 'expire-today',
        firstName: 'Subscription Test',
        lastName: 'Expire Today',
        email: 'subscription-test-expire-today@example.com',
        endDate: '2026-12-03',
    },
    {
        key: 'expired',
        firstName: 'Subscription Test',
        lastName: 'Expired',
        email: 'subscription-test-expired@example.com',
        endDate: '2026-12-02',
    },
    {
        key: 'expire-tomorrow',
        firstName: 'Subscription Test',
        lastName: 'Expire Tomorrow',
        email: 'subscription-test-expire-tomorrow@example.com',
        endDate: '2026-12-04',
    },
];

const requireExplicitTarget = () => {
    if (!process.argv.includes('--target=testing')) {
        throw new Error('Refusing to run without the explicit --target=testing flag');
    }
    if (
        process.env.NODE_ENV === 'production' ||
        process.env.APP_NODE_ENV === 'production' ||
        ['env:production', 'start:production'].includes(
            process.env.npm_lifecycle_event
        )
    ) {
        throw new Error('Refusing to seed when production mode is active');
    }
    if (!config.database.url) {
        throw new Error('APP_DB_URL is required');
    }

    const uri = new URL(config.database.url);
    if (uri.hostname.toLowerCase() !== EXPECTED_TESTING_HOST) {
        throw new Error('Refusing to seed: APP_DB_URL is not the confirmed Testing host');
    }
    const dbPath = decodeURIComponent(uri.pathname.replace(/^\//, '').split('/')[0] || 'test');
    if (/prod(uction)?/i.test(dbPath)) {
        throw new Error('Refusing to seed a production-named database');
    }
};

const normalizeTopologyHost = (value) => value.toLowerCase().replace(/:\d+$/, '');

const verifyConnectedTarget = async () => {
    const srvRecords = await dns.resolveSrv(
        `_mongodb._tcp.${EXPECTED_TESTING_HOST}`
    );
    const srvHosts = new Set(
        srvRecords.map((record) => record.name.toLowerCase().replace(/\.$/, ''))
    );

    await mongoose.connect(config.database.url, {
        serverSelectionTimeoutMS: 15_000,
        connectTimeoutMS: 15_000,
    });

    const connection = mongoose.connection;
    const topologyHosts = [
        ...(connection.getClient()?.topology?.description?.servers?.keys?.() ?? []),
    ].map(normalizeTopologyHost);
    const connectedHost = normalizeTopologyHost(connection.host ?? '');

    if (
        !topologyHosts.length ||
        !topologyHosts.every((host) => srvHosts.has(host)) ||
        !srvHosts.has(connectedHost) ||
        /prod(uction)?/i.test(connection.name)
    ) {
        throw new Error('Refusing to seed: live MongoDB target verification failed');
    }

    return connection;
};

const summaryForTrainer = async (trainerId, now) => {
    const roster = await User.find(buildClientListScopeQuery(trainerId, {}))
        .select('_id firstName lastName startDate packageDuration endDate')
        .lean();
    const summary = summarizeClientRoster(roster, now);
    return {
        allClients: summary.totalClients,
        needAttention: summary.needsAttention.count,
        expirySoon: summary.expiringSoon.count,
        expireToday: summary.expiresToday.count,
    };
};

const expectedStartDate = (endDate) => {
    const [year, month, day] = endDate.split('-').map(Number);
    return new Date(Date.UTC(year, month - 2, day));
};

const expectedEndDate = (endDate) => new Date(`${endDate}T00:00:00.000Z`);

const inspectFixtureCandidates = async (trainerId) => {
    const candidates = [];
    for (const spec of SPECS) {
        const existing = await User.findOne({ email: spec.email }).select(
            '_id firstName lastName email role trainer isActive additionalNotes'
        );
        if (existing) {
            const isOwnedTaggedFixture =
                existing.role === 'client' &&
                String(existing.trainer) === trainerId &&
                existing.additionalNotes === `${FIXTURE_MARKER}:${spec.key}` &&
                existing.firstName === spec.firstName &&
                existing.lastName === spec.lastName;
            if (!isOwnedTaggedFixture) {
                throw new Error(
                    `Fixture email conflict for ${spec.email}; no records were written`
                );
            }
        }
        candidates.push({ spec, existing });
    }
    return candidates;
};

const ensureFixture = async (trainerId, { spec, existing }) => {
    let clientId;
    let action;

    if (existing) {
        clientId = String(existing._id);
        action = 'reused';
    } else {
        const created = await clientService.createClient(
            {
                firstName: spec.firstName,
                lastName: spec.lastName,
                email: spec.email,
                // A unique random password is hashed by the normal User save hook.
                password: crypto.randomBytes(32).toString('base64url'),
                primaryFitnessGoal: 'general_fitness',
                programType: 'online_coaching',
                packageDuration: '1_month',
                additionalNotes: `${FIXTURE_MARKER}:${spec.key}`,
            },
            trainerId
        );
        clientId = created.id;
        action = 'created';
    }

    let subscription = await ClientSubscription.findOne({
        trainerId,
        clientId,
        status: 'active',
    });

    if (!subscription) {
        await clientSubscriptionService.createSubscription({
            trainerId,
            clientId,
            packageDuration: '1_month',
        });
        subscription = await ClientSubscription.findOne({
            trainerId,
            clientId,
            status: 'active',
        });
    }
    if (!subscription) {
        throw new Error(`Active subscription was not created for fixture ${spec.key}`);
    }

    subscription.packageDuration = '1_month';
    subscription.startDate = expectedStartDate(spec.endDate);
    subscription.endDate = expectedEndDate(spec.endDate);
    await subscription.save();
    await syncUserPackageSnapshotFromSubscription(clientId, subscription);

    return {
        action,
        id: clientId,
        name: `${spec.firstName} ${spec.lastName}`,
        email: spec.email,
        subscriptionId: String(subscription._id),
        status: subscription.status,
        startDate: subscription.startDate.toISOString(),
        endDate: subscription.endDate.toISOString(),
    };
};

async function main() {
    requireExplicitTarget();
    const connection = await verifyConnectedTarget();
    try {
        const trainer = await User.findById(TARGET_TRAINER_ID).select('_id role');
        if (!trainer || trainer.role !== 'trainer') {
            throw new Error('Target trainer is missing or does not have trainer role');
        }

        const candidates = await inspectFixtureCandidates(TARGET_TRAINER_ID);
        const now = new Date();
        const before = await summaryForTrainer(TARGET_TRAINER_ID, now);
        const fixtures = [];
        for (const candidate of candidates) {
            fixtures.push(await ensureFixture(TARGET_TRAINER_ID, candidate));
        }
        const after = await summaryForTrainer(TARGET_TRAINER_ID, new Date());

        console.log(
            JSON.stringify(
                {
                    target: 'Testing',
                    host: connection.host,
                    database: connection.name,
                    trainerId: TARGET_TRAINER_ID,
                    before,
                    fixtures,
                    after,
                },
                null,
                2
            )
        );
    } finally {
        await mongoose.disconnect();
    }
}

main().catch((error) => {
    console.error(error.message || 'Testing fixture setup failed');
    process.exitCode = 1;
});
