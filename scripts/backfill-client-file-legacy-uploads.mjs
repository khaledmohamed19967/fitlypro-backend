import dns from 'node:dns/promises';
import mongoose from 'mongoose';
import config from '../src/config/index.js';
import { DATABASE_CONNECTION_OPTIONS } from '../src/config/database.js';

const TESTING_HOST = 'fitlyflow-testing.skptcvb.mongodb.net';
const args = new Set(process.argv.slice(2));
const valueAfter = (name) => {
    const prefix = `${name}=`;
    return [...args].find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
};
const target = valueAfter('--target');
const isPreflight = args.has('--preflight');
const startKind = valueAfter('--start');
const resumeId = valueAfter('--resume');
const execute = args.has('--execute');

const verifyTarget = async () => {
    if (!['testing', 'production'].includes(target)) throw new Error('Specify --target=testing or --target=production');
    if (!config.database.url) throw new Error('Database URL is not configured');
    const uri = new URL(config.database.url);
    let expectedHosts;
    if (target === 'testing') {
        if (process.env.NODE_ENV === 'production' || process.env.APP_NODE_ENV === 'production') {
            throw new Error('Refusing Testing target while production mode is active');
        }
        if (uri.hostname.toLowerCase() !== TESTING_HOST) throw new Error('Refusing: configured host is not the Testing MongoDB target');
        const records = await dns.resolveSrv(`_mongodb._tcp.${TESTING_HOST}`);
        const expected = new Set(records.map((record) => record.name.toLowerCase().replace(/\.$/, '')));
        const actual = (uri.searchParams.get('hosts') || '').split(',').map((host) => host.trim().toLowerCase()).filter(Boolean);
        if (actual.length && actual.some((host) => !expected.has(host.split(':')[0]))) {
            throw new Error('Refusing: URI hosts do not match the Testing MongoDB cluster');
        }
        expectedHosts = expected;
    } else {
        if (process.env.NODE_ENV !== 'production' && process.env.APP_NODE_ENV !== 'production') {
            throw new Error('Production target requires NODE_ENV=production or APP_NODE_ENV=production');
        }
        if (uri.hostname.toLowerCase() === TESTING_HOST) throw new Error('Refusing: production target resolves to the Testing MongoDB host');
        if (execute && (!args.has('--confirm-production-write') || !args.has('--deletions-paused') || !args.has('--deletions-drained'))) {
            throw new Error('Production write requires --confirm-production-write --deletions-paused --deletions-drained');
        }
        if (execute && !args.has('--live-ledger-capture-active') &&
            !(args.has('--legacy-issuance-paused') && args.has('--legacy-issuance-drained'))) {
            throw new Error('Production write requires live ledger capture or paused and drained legacy issuance');
        }
        if (isPreflight && execute) throw new Error('Preflight is read-only; remove --execute');
        if (!isPreflight && !execute) throw new Error('Production backfill requires explicit --execute');
        if (execute && valueAfter('--confirm-db-name') !== uri.pathname.replace(/^\//, '')) {
            throw new Error('Production write requires --confirm-db-name matching the configured database name');
        }
        if (uri.protocol === 'mongodb+srv:') {
            const records = await dns.resolveSrv(`_mongodb._tcp.${uri.hostname}`);
            expectedHosts = new Set(records.map((record) => record.name.toLowerCase().replace(/\.$/, '')));
        } else {
            expectedHosts = new Set((uri.searchParams.get('hosts') || uri.hostname).split(',').map((host) => host.trim().toLowerCase().split(':')[0]));
        }
    }
    return { databaseName: uri.pathname.replace(/^\//, ''), host: uri.hostname, expectedHosts };
};

const main = async () => {
    if (Number(isPreflight) + Number(Boolean(startKind)) + Number(Boolean(resumeId)) !== 1) {
        throw new Error('Choose exactly one mode: --preflight, --start=initial|catch_up, or --resume=<runId>');
    }
    if (startKind && !['initial', 'catch_up'].includes(startKind)) throw new Error('--start must be initial or catch_up');
    if (target === 'testing' && !isPreflight && !execute) throw new Error('Testing writes require --execute');
    if (isPreflight && execute) throw new Error('Preflight is read-only; remove --execute');

    const verifiedTarget = await verifyTarget();
    // This script must only inspect installed indexes. Disable Mongoose's model/index
    // initialization before importing any models; production indexes are operator-managed.
    mongoose.set('autoIndex', false);
    mongoose.set('autoCreate', false);
    const {
        createLegacyUploadBackfillRun,
        executeLegacyUploadBackfill,
        getLegacyUploadBackfillRun,
        resumeLegacyUploadBackfillRun,
        runLegacyUploadPreflight,
    } = await import('../src/modules/client-files/legacy-upload-backfill.service.js');
    await mongoose.connect(config.database.url, {
        ...DATABASE_CONNECTION_OPTIONS,
        serverSelectionTimeoutMS: 10000,
    });
    const connectedTarget = { databaseName: mongoose.connection.name, host: mongoose.connection.host };
    if (connectedTarget.databaseName !== verifiedTarget.databaseName ||
        !verifiedTarget.expectedHosts.has(connectedTarget.host.toLowerCase().replace(/\.$/, ''))) {
        throw new Error('Connected MongoDB target did not match the verified target');
    }
    console.log(`Target verified: database=${connectedTarget.databaseName} host=${connectedTarget.host}`);

    const preflight = await runLegacyUploadPreflight();
    console.log(`Preflight: ${JSON.stringify(preflight)}`);
    if (!isPreflight && !preflight.canWrite) throw new Error('Write mode refused: required indexes or ledger consistency checks failed');
    if (isPreflight) return;

    let claim;
    if (startKind) {
        claim = await createLegacyUploadBackfillRun({ kind: startKind });
    } else {
        claim = await resumeLegacyUploadBackfillRun({ runId: resumeId });
    }
    console.log(`Backfill started: runId=${claim.runId}`);
    const result = await executeLegacyUploadBackfill(claim);
    const run = await getLegacyUploadBackfillRun(claim.runId);
    console.log(`Backfill finished: state=${result.state} runId=${claim.runId} counts=${JSON.stringify(run?.counts)}`);
    if (result.state !== 'completed') process.exitCode = 2;
};

try {
    await main();
} catch (error) {
    console.error(`Backfill stopped: ${error?.message || 'unexpected error'}`);
    process.exitCode = 1;
} finally {
    if (mongoose.connection.readyState) await mongoose.disconnect();
}
