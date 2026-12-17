import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import mongoose from 'mongoose';
import config from '../src/config/index.js';

const TESTING_HOST = 'fitlyflow-testing.skptcvb.mongodb.net';
const dbName = `ffindex-${crypto.randomUUID().replaceAll('-', '').slice(0, 20)}`;
const models = [];
let connected = false;

const verifyTestingTarget = async () => {
    if (!process.argv.includes('--target=testing')) throw new Error('Refusing to run without --target=testing');
    if (process.env.NODE_ENV === 'production' || process.env.APP_NODE_ENV === 'production') {
        throw new Error('Refusing to run in production mode');
    }
    const uri = new URL(config.database.url ?? '');
    if (uri.hostname.toLowerCase() !== TESTING_HOST) throw new Error('Refusing: MongoDB host is not the Testing host');
    const records = await dns.resolveSrv(`_mongodb._tcp.${TESTING_HOST}`);
    const expected = new Set(records.map((record) => record.name.toLowerCase().replace(/\.$/, '')));
    const actual = (uri.searchParams.get('hosts') || '').split(',').map((host) => host.trim().toLowerCase()).filter(Boolean);
    if (actual.length && actual.some((host) => !expected.has(host.split(':')[0]))) throw new Error('Refusing: URI hosts do not match Testing cluster');
    uri.pathname = `/${dbName}`;
    return { uri: uri.toString(), expectedHosts: expected };
};

const sampleDocument = (model) => {
    const document = { _id: new mongoose.Types.ObjectId() };
    for (const [keys, options] of model.schema.indexes()) {
        if (!options.unique) continue;
        for (const field of Object.keys(keys)) {
            if (['trainer', 'client', 'file', 'folder', 'rootFolder', 'rootFile', 'deletionOperation', 'promotionOperation', 'legacyUpload', 'sourceFileId'].includes(field)) {
                document[field] = new mongoose.Types.ObjectId('64b000000000000000000001');
            } else if (field === 'active') {
                document[field] = true;
            } else if (field === 'state') {
                document[field] = model.modelName === 'LegacyUploadBackfillRun' ? 'running' : 'pending';
            } else if (field === 'status') {
                document[field] = 'pending';
            } else {
                document[field] = `duplicate-${field}`;
            }
        }
        for (const [field, expected] of Object.entries(options.partialFilterExpression ?? {})) {
            if (expected && typeof expected === 'object' && '$type' in expected) {
                document[field] = expected.$type === 'objectId'
                    ? new mongoose.Types.ObjectId('64b000000000000000000002')
                    : 'duplicate-partial-value';
            } else {
                document[field] = expected;
            }
        }
    }
    return document;
};

const main = async () => {
    const { uri, expectedHosts } = await verifyTestingTarget();
    mongoose.set('autoIndex', false);
    mongoose.set('autoCreate', false);
    const modules = await Promise.all([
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
    models.push(...modules.slice(0, 9).map((module) => module.default));
    const { inspectClientFilesIndexes } = modules[9];
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000, autoIndex: false, autoCreate: false });
    connected = true;
    assert.equal(mongoose.connection.name, dbName);
    assert.ok(expectedHosts.has(mongoose.connection.host.toLowerCase()));
    console.log('PASS: connected to explicit isolated Testing database');

    for (const model of models) await model.createIndexes();
    const clean = await inspectClientFilesIndexes({ connection: mongoose.connection, models });
    assert.equal(clean.ready, true);
    assert.equal(clean.dataChecks.find((check) => check.name === 'duplicate_pending_file_names_in_owner_folder_scope')?.duplicateGroups, 0);
    const before = await Promise.all(models.map((model) => mongoose.connection.db.collection(model.collection.collectionName).listIndexes().toArray()));
    const repeat = await inspectClientFilesIndexes({ connection: mongoose.connection, models });
    const after = await Promise.all(models.map((model) => mongoose.connection.db.collection(model.collection.collectionName).listIndexes().toArray()));
    assert.equal(repeat.ready, true);
    assert.deepEqual(after, before);
    console.log('PASS: read-only preflight accepts exact indexes and does not mutate index metadata');

    const clientFileCollection = mongoose.connection.db.collection(models[0].collection.collectionName);
    await clientFileCollection.dropIndex('storageKey_string_unique');
    await clientFileCollection.createIndex({ storageKey: 1 }, { unique: true, name: 'legacy_storageKey_regular_unique' });
    const mismatch = await inspectClientFilesIndexes({ connection: mongoose.connection, models });
    assert.equal(mismatch.ready, false);
    const clientFileCheck = mismatch.collections.find((collection) => collection.name === models[0].collection.collectionName);
    assert.ok(clientFileCheck.indexes.find((index) => index.name === 'storageKey_string_unique').conflicts.length > 0);
    await clientFileCollection.dropIndex('legacy_storageKey_regular_unique');
    await clientFileCollection.createIndex({ storageKey: 1 }, {
        unique: true, name: 'storageKey_string_unique', partialFilterExpression: { storageKey: { $type: 'string' } },
    });
    console.log('PASS: preflight flags a conflicting regular unique ClientFile storageKey index');

    for (const model of models) {
        const collection = mongoose.connection.db.collection(model.collection.collectionName);
        for (const index of await collection.listIndexes().toArray()) {
            if (index.name !== '_id_' && index.unique) await collection.dropIndex(index.name);
        }
        await collection.insertMany([sampleDocument(model), sampleDocument(model)]);
    }
    const duplicateReport = await inspectClientFilesIndexes({ connection: mongoose.connection, models });
    assert.equal(duplicateReport.ready, false);
    const pendingNameCheck = duplicateReport.dataChecks.find((check) => check.name === 'duplicate_pending_file_names_in_owner_folder_scope');
    assert.equal(pendingNameCheck?.duplicateGroups, 1);
    assert.equal(pendingNameCheck?.blocking, true);
    const duplicateIndexes = duplicateReport.collections.flatMap((collection) => collection.indexes)
        .filter((index) => index.unique && index.duplicateGroups > 0);
    const requiredUniqueIndexes = models.flatMap((model) => model.schema.indexes().filter(([, options]) => options.unique)).length;
    assert.equal(duplicateIndexes.length, requiredUniqueIndexes);
    assert.ok(duplicateIndexes.every((index) => index.duplicateSamples.length > 0));
    console.log(`PASS: preflight reports duplicate groups for all ${requiredUniqueIndexes} declared unique indexes`);
};

try {
    await main();
} finally {
    if (connected) {
        await mongoose.connection.dropDatabase();
        await mongoose.disconnect();
        console.log('PASS: isolated Testing database cleaned');
    }
}
