/**
 * Inspect notification scheduler state. Dry-run by default.
 *
 *   node scripts/inspect-notification-ops.mjs --target=testing --confirm-db-name=<db>
 *
 * Retry one exhausted scheduled job:
 *   node scripts/inspect-notification-ops.mjs --target=testing --confirm-db-name=<db> --retry-exhausted --job-id=<id> --confirm-retry
 *
 * Production retry also requires --confirm-production-ops.
 * Inspection never writes. Retry touches only the named exhausted job.
 */
import dns from 'node:dns/promises';
import mongoose from 'mongoose';
import config from '../src/config/index.js';
import {
    retryExhaustedScheduledJob,
    summarizeNotificationOperations,
} from '../src/modules/notifications/notification.ops.js';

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
        jobId: values.get('--job-id') ?? null,
        retryExhausted: flags.has('--retry-exhausted'),
        confirmRetry: flags.has('--confirm-retry'),
        confirmProduction: flags.has('--confirm-production-ops'),
    };
};

const verifyTarget = async (options) => {
    if (!['testing', 'production'].includes(options.target)) {
        throw new Error('Specify --target=testing or --target=production');
    }
    if (!config.database.url) throw new Error('APP_DB_URL is required');
    if (options.retryExhausted) {
        if (!options.confirmRetry) throw new Error('Retry requires --confirm-retry');
        if (!options.jobId || !mongoose.isValidObjectId(options.jobId)) {
            throw new Error('Pass --job-id for the exhausted scheduled job');
        }
    }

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

    if (options.retryExhausted && !options.confirmProduction) {
        throw new Error('Production retry requires --confirm-production-ops');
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
    const before = await summarizeNotificationOperations();
    let retry = null;
    if (options.retryExhausted) {
        retry = await retryExhaustedScheduledJob(options.jobId);
    }
    const after = options.retryExhausted ? await summarizeNotificationOperations() : before;
    console.log(
        JSON.stringify(
            {
                target: options.target,
                dryRun: !options.retryExhausted,
                before,
                retry,
                after,
            },
            null,
            2
        )
    );
} finally {
    await mongoose.disconnect();
}
