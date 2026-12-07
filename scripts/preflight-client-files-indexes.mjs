import dns from 'node:dns/promises';
import mongoose from 'mongoose';
import config from '../src/config/index.js';

const TESTING_HOST = 'fitlyflow-testing.skptcvb.mongodb.net';
const args = new Set(process.argv.slice(2));
const argValue = (key) => process.argv.find((arg) => arg.startsWith(`${key}=`))?.slice(key.length + 1);
const target = argValue('--target');
const confirmDbName = argValue('--confirm-db-name');

const verifyTarget = async () => {
    if (!['testing', 'production'].includes(target)) {
        throw new Error('Specify --target=testing or --target=production');
    }
    if (!config.database.url) throw new Error('Database URL is not configured');
    const uri = new URL(config.database.url);
    const databaseName = uri.pathname.replace(/^\//, '');
    let expectedHosts = null;
    if (!confirmDbName || confirmDbName !== databaseName) {
        throw new Error('Pass --confirm-db-name matching the configured database name');
    }
    if (target === 'testing') {
        if (process.env.NODE_ENV === 'production' || process.env.APP_NODE_ENV === 'production') {
            throw new Error('Refusing Testing target while production mode is active');
        }
        if (uri.hostname.toLowerCase() !== TESTING_HOST) {
            throw new Error('Refusing: configured host is not the designated Testing MongoDB host');
        }
        const records = await dns.resolveSrv(`_mongodb._tcp.${TESTING_HOST}`);
        expectedHosts = new Set(records.map((record) => record.name.toLowerCase().replace(/\.$/, '')));
        const actualHosts = (uri.searchParams.get('hosts') || '').split(',').map((host) => host.trim().toLowerCase()).filter(Boolean);
        if (actualHosts.some((host) => !expectedHosts.has(host.split(':')[0]))) {
            throw new Error('Refusing: URI hosts do not match the Testing MongoDB cluster');
        }
    } else {
        if (!args.has('--confirm-production-readonly')) {
            throw new Error('Production preflight requires --confirm-production-readonly; this command is read-only');
        }
        if (uri.hostname.toLowerCase() === TESTING_HOST) {
            throw new Error('Refusing Production target on the Testing MongoDB host');
        }
        expectedHosts = uri.protocol === 'mongodb+srv:'
            ? new Set((await dns.resolveSrv(`_mongodb._tcp.${uri.hostname}`)).map((record) => record.name.toLowerCase().replace(/\.$/, '')))
            : new Set((uri.searchParams.get('hosts') || uri.hostname).split(',').map((host) => host.trim().toLowerCase().split(':')[0]));
    }
    return { uri: config.database.url, databaseName, expectedHosts };
};

const main = async () => {
    const verified = await verifyTarget();
    mongoose.set('autoIndex', false);
    mongoose.set('autoCreate', false);
    const [
        { default: ClientFile }, { default: ClientFolder }, { default: UploadAttempt },
        { default: PromotionOperation }, { default: DeletionOperation },
        { default: DeletionOperationItem }, { default: LegacyUpload },
        { default: LegacyUploadBackfillRun }, { default: LegacyUploadBackfillFinding },
        { inspectClientFilesIndexes },
    ] = await Promise.all([
        import('../src/modules/client-files/client-file.model.js'),
        import('../src/modules/client-files/client-folder.model.js'),
        import('../src/modules/client-files/upload-attempt.model.js'),
        import('../src/modules/client-files/promotion-operation.model.js'),
        import('../src/modules/client-files/deletion-operation.model.js'),
        import('../src/modules/client-files/deletion-operation-item.model.js'),
        import('../src/modules/client-files/legacy-upload.model.js'),
        import('../src/modules/client-files/legacy-upload-backfill-run.model.js'),
        import('../src/modules/client-files/legacy-upload-backfill-finding.model.js'),
        import('../src/modules/client-files/index-preflight.js'),
    ]);
    await mongoose.connect(verified.uri, {
        serverSelectionTimeoutMS: 10000,
        autoIndex: false,
        autoCreate: false,
    });
    if (mongoose.connection.name !== verified.databaseName ||
        !verified.expectedHosts.has(mongoose.connection.host.toLowerCase().replace(/\.$/, ''))) {
        throw new Error('Connected MongoDB identity did not match the explicit target confirmation');
    }
    const report = await inspectClientFilesIndexes({
        connection: mongoose.connection,
        models: [ClientFile, ClientFolder, UploadAttempt, PromotionOperation, DeletionOperation,
            DeletionOperationItem, LegacyUpload, LegacyUploadBackfillRun, LegacyUploadBackfillFinding],
    });
    console.log(JSON.stringify({ target, ...report }, null, 2));
    if (!report.ready) process.exitCode = 2;
};

main().catch((error) => {
    console.error(`Client Files index preflight failed: ${error?.message || 'unknown error'}`);
    process.exitCode = 1;
}).finally(async () => {
    if (mongoose.connection.readyState) await mongoose.disconnect();
});
