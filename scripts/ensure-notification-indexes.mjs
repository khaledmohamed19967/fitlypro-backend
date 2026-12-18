/**
 * Explicit notification index setup. Does not run on application startup.
 *
 * Dry-run:
 *   node scripts/ensure-notification-indexes.mjs --target=testing --confirm-db-name=<db>
 * Execute:
 *   node scripts/ensure-notification-indexes.mjs --target=testing --confirm-db-name=<db> --execute
 *
 * Production requires --target=production --confirm-production-indexes --confirm-db-name=<db>.
 * Duplicate unique-key values stop the script. Records are never deleted or transferred.
 */
import dns from 'node:dns/promises';
import mongoose from 'mongoose';
import config from '../src/config/index.js';
import { ensureNotificationIndexes } from '../src/modules/notifications/notification.indexes.js';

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
        execute: flags.has('--execute'),
        confirmProduction: flags.has('--confirm-production-indexes'),
    };
};

const verifyTarget = async (options) => {
    if (!['testing', 'production'].includes(options.target)) {
        throw new Error('Specify --target=testing or --target=production');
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

    if (!options.confirmProduction) {
        throw new Error('Production index creation requires --confirm-production-indexes');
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
    const result = await ensureNotificationIndexes(mongoose.connection.db, {
        execute: options.execute,
    });
    console.log(
        JSON.stringify(
            {
                target: options.target,
                execute: options.execute,
                executed: result.executed,
                duplicates: result.duplicates,
                indexes: result.indexes,
            },
            null,
            2
        )
    );
    if (result.duplicates.length || result.indexes.some((entry) => entry.state === 'failed')) {
        process.exitCode = 2;
    }
} finally {
    await mongoose.disconnect();
}
