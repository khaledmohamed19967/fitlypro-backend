/**
 * Inspect or repair one subscription notification schedule.
 *
 * Dry-run / inspect:
 *   node scripts/inspect-subscription-schedule.mjs --target=testing --confirm-db-name=<db> --subscription-id=<id>
 *
 * Repair one subscription:
 *   node scripts/inspect-subscription-schedule.mjs --target=testing --confirm-db-name=<db> --subscription-id=<id> --repair
 *
 * Production repair requires --target=production --confirm-production-repair --confirm-db-name=<db>.
 * Dry-run never writes. Repair touches only the requested subscription.
 */
import dns from 'node:dns/promises';
import mongoose from 'mongoose';
import config from '../src/config/index.js';
import {
    inspectSubscriptionSchedule,
    reconcileSubscriptionSchedule,
} from '../src/modules/notifications/notification.subscription-schedule.service.js';

const TESTING_HOST = 'fitlyflow-testing.skptcvb.mongodb.net';

const parseCliArgs = (argv) => {
    const values = new Map();
    const flags = new Set();
    for (const arg of argv) {
        if (!arg.startsWith('--')) throw new Error(`Unexpected positional argument: ${arg}`);
        const eq = arg.indexOf('=');
        if (eq !== -1) values.set(arg.slice(0, eq), arg.slice(eq + 1));
        else flags.add(arg);
    }
    return {
        target: values.get('--target') ?? null,
        confirmDbName: values.get('--confirm-db-name') ?? null,
        subscriptionId: values.get('--subscription-id') ?? null,
        repair: flags.has('--repair'),
        confirmProduction: flags.has('--confirm-production-repair'),
    };
};

const verifyTarget = async (options) => {
    if (!['testing', 'production'].includes(options.target)) {
        throw new Error('Specify --target=testing or --target=production');
    }
    if (!options.subscriptionId || !mongoose.isValidObjectId(options.subscriptionId)) {
        throw new Error('Pass --subscription-id with a valid subscription id');
    }
    if (!config.database.url) throw new Error('APP_DB_URL is required');

    const uri = new URL(config.database.url);
    const databaseName = uri.pathname.replace(/^\//, '') || 'test';
    if (!options.confirmDbName || options.confirmDbName !== databaseName) {
        throw new Error('Pass --confirm-db-name matching the target database name');
    }

    if (options.target === 'testing') {
        if (process.env.NODE_ENV === 'production' || process.env.APP_NODE_ENV === 'production') {
            throw new Error('Refusing Testing target while production mode is active');
        }
        if (uri.hostname.toLowerCase() !== TESTING_HOST) {
            throw new Error('Refusing: configured host is not the designated Testing MongoDB host');
        }
        const records = await dns.resolveSrv(`_mongodb._tcp.${TESTING_HOST}`);
        const expected = new Set(records.map((record) => record.name.toLowerCase().replace(/\.$/, '')));
        const actual = (uri.searchParams.get('hosts') || '')
            .split(',')
            .map((host) => host.trim().toLowerCase())
            .filter(Boolean);
        if (actual.some((host) => !expected.has(host.split(':')[0]))) {
            throw new Error('Refusing: URI hosts mismatch');
        }
        return uri.toString();
    }

    if (options.repair && !options.confirmProduction) {
        throw new Error('Production repair requires --confirm-production-repair');
    }
    if (uri.hostname.toLowerCase() === TESTING_HOST) {
        throw new Error('Refusing production target against the Testing host');
    }
    return uri.toString();
};

const options = parseCliArgs(process.argv.slice(2));
const uri = await verifyTarget(options);
await mongoose.connect(uri, { autoIndex: false, autoCreate: false });

try {
    const before = await inspectSubscriptionSchedule(options.subscriptionId);
    let repairResult = null;
    if (options.repair) {
        repairResult = await reconcileSubscriptionSchedule(options.subscriptionId);
    }
    const after = options.repair
        ? await inspectSubscriptionSchedule(options.subscriptionId)
        : before;

    console.log(
        JSON.stringify(
            {
                target: options.target,
                dryRun: !options.repair,
                subscriptionId: options.subscriptionId,
                before,
                repair: repairResult,
                after,
            },
            null,
            2
        )
    );
} finally {
    await mongoose.disconnect();
}
