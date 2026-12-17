import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import mongoose from 'mongoose';
import config from '../src/config/index.js';
import { createLegacyUploadId, getBucketIdentity } from '../src/modules/client-files/legacy-upload.identity.js';
import ClientFile from '../src/modules/client-files/client-file.model.js';
import ClientFolder from '../src/modules/client-files/client-folder.model.js';
import LegacyUpload from '../src/modules/client-files/legacy-upload.model.js';
import LegacyUploadBackfillRun from '../src/modules/client-files/legacy-upload-backfill-run.model.js';
import LegacyUploadBackfillFinding from '../src/modules/client-files/legacy-upload-backfill-finding.model.js';
import {
    createLegacyUploadBackfillRun,
    executeLegacyUploadBackfill,
    resumeLegacyUploadBackfillRun,
    runLegacyUploadPreflight,
} from '../src/modules/client-files/legacy-upload-backfill.service.js';

const TESTING_HOST = 'fitlyflow-testing.skptcvb.mongodb.net';
const suffix = crypto.randomUUID().replaceAll('-', '');
const testDatabaseName = `fflegacy-${suffix.slice(0, 24)}`;
let testDatabaseCreated = false;

const verifyTestingTarget = async () => {
    if (!process.argv.includes('--target=testing')) throw new Error('Refusing to run without --target=testing');
    if (process.env.NODE_ENV === 'production' || process.env.APP_NODE_ENV === 'production') throw new Error('Refusing to run in production mode');
    const uri = new URL(config.database.url ?? '');
    if (uri.hostname.toLowerCase() !== TESTING_HOST) throw new Error('Refusing: active Mongo host is not the Testing host');
    const records = await dns.resolveSrv(`_mongodb._tcp.${TESTING_HOST}`);
    const expected = new Set(records.map((record) => record.name.toLowerCase().replace(/\.$/, '')));
    const actual = (uri.searchParams.get('hosts') || '').split(',').map((host) => host.trim().toLowerCase()).filter(Boolean);
    if (actual.length && actual.some((host) => !expected.has(host.split(':')[0]))) throw new Error('Refusing: URI hosts do not match Testing cluster');
    uri.pathname = `/${testDatabaseName}`;
    return uri.toString();
};

try {
    const testUri = await verifyTestingTarget();
    await mongoose.connect(testUri, { serverSelectionTimeoutMS: 10000 });
    testDatabaseCreated = true;
    assert.equal(mongoose.connection.name, testDatabaseName);

    await ClientFile.createIndexes();
    await LegacyUpload.createIndexes();
    await LegacyUploadBackfillRun.createIndexes();
    await LegacyUploadBackfillFinding.createIndexes();

    await LegacyUpload.collection.dropIndex('legacy_storageKey_unique');
    const missingIndexPreflight = await runLegacyUploadPreflight();
    assert.equal(missingIndexPreflight.canWrite, false);
    await LegacyUpload.collection.createIndex({ storageKey: 1 }, { unique: true, name: 'legacy_storageKey_unique' });

    const trainer = new mongoose.Types.ObjectId();
    const client = new mongoose.Types.ObjectId();
    const folder = new mongoose.Types.ObjectId();
    const now = new Date();
    await mongoose.connection.collection('users').insertMany([
        { _id: trainer, firstName: 'Test', lastName: 'Trainer', email: `${suffix}-trainer@example.com`, role: 'trainer', createdAt: now, updatedAt: now },
        { _id: client, firstName: 'Test', lastName: 'Client', email: `${suffix}-client@example.com`, role: 'client', trainer, createdAt: now, updatedAt: now },
    ]);
    await ClientFolder.collection.insertOne({ _id: folder, trainer, client, name: 'Legacy test folder', parent: null, deletionStatus: 'active', mutationVersion: 0, createdAt: now, updatedAt: now });
    const normalKey = `client-files/${trainer}/${client}/${suffix}-normal`;
    const duplicateKey = `client-files/${trainer}/${client}/${suffix}-duplicate`;
    const sourceRows = await ClientFile.create([
        { trainer, client, folder: null, name: 'root.txt', originalName: 'root.txt', storageKey: normalKey, mimeType: 'text/plain', size: 1, category: 'document', status: 'pending', uploadExpiresAt: null },
        { trainer, client, folder, name: 'nested.txt', originalName: 'nested.txt', storageKey: duplicateKey, mimeType: 'text/plain', size: 1, category: 'document', status: 'uploaded', uploadExpiresAt: new Date() },
        { trainer, client, folder: null, name: 'failed.txt', originalName: 'failed.txt', storageKey: `client-files/${trainer}/${client}/${suffix}-failed`, mimeType: 'text/plain', size: 1, category: 'document', status: 'failed', uploadExpiresAt: null },
    ]);
    // Model historical duplicate data from deployments where the declared unique index was absent.
    await ClientFile.collection.dropIndex('storageKey_string_unique');
    const duplicate = { ...sourceRows[1].toObject(), _id: new mongoose.Types.ObjectId(), name: 'duplicate.txt' };
    delete duplicate.__v;
    await ClientFile.collection.insertOne(duplicate);

    const priorKeyLedger = new LegacyUpload({
        legacyUploadId: createLegacyUploadId({ bucketIdentity: getBucketIdentity(config.r2), storageKey: duplicateKey }),
        bucketIdentity: getBucketIdentity(config.r2),
        storageKey: duplicateKey,
        trainerId: sourceRows[1].trainer,
        clientId: sourceRows[1].client,
        sourceFileId: sourceRows[1]._id,
        folderId: sourceRows[1].folder,
        folderKnown: true,
        origin: 'backfill',
        protocol: 'legacy-direct',
        sourceUploadStatus: sourceRows[1].status,
        expiresAt: sourceRows[1].uploadExpiresAt,
        expiryKnown: true,
        sourceCreatedAt: sourceRows[1].createdAt,
        sourceUpdatedAt: sourceRows[1].updatedAt,
        recordState: 'captured',
    });
    await priorKeyLedger.save();

    const indexes = await runLegacyUploadPreflight();
    assert.equal(indexes.canWrite, true, JSON.stringify({ indexes: indexes.indexes, duplicateCounts: indexes.duplicateCounts }));
    assert.equal(indexes.duplicateCounts.source, 1);
    assert.equal(indexes.indexes.find((index) => index.name === 'storageKey_string_unique').valid, false);
    console.log('PASS: Read-only preflight reports duplicate source keys and source index state');

    const claim = await createLegacyUploadBackfillRun({ kind: 'initial', jobKey: `test-${suffix}` });
    await assert.rejects(resumeLegacyUploadBackfillRun({ runId: claim.runId }));
    await LegacyUploadBackfillRun.updateOne({ runId: claim.runId }, { $set: { leaseExpiresAt: new Date(0) } });
    const recoveredClaim = await resumeLegacyUploadBackfillRun({ runId: claim.runId });
    assert.equal(recoveredClaim.runId, claim.runId);
    assert.notEqual(recoveredClaim.leaseToken, claim.leaseToken);
    await assert.rejects(executeLegacyUploadBackfill(claim));
    const result = await executeLegacyUploadBackfill(recoveredClaim);
    assert.equal(result.state, 'completed_with_unresolved');
    assert.equal(await ClientFile.countDocuments({}), 4);
    assert.equal(await LegacyUpload.countDocuments({ storageKey: normalKey, recordState: 'captured', sourceFileId: sourceRows[0]._id }), 1);
    const duplicateLedger = await LegacyUpload.findOne({ storageKey: duplicateKey });
    assert.equal(duplicateLedger.recordState, 'unresolved');
    assert.equal(duplicateLedger.trainerId, null);
    assert.equal(duplicateLedger.clientId, null);
    assert.equal(duplicateLedger.sourceFileId, null);
    assert.equal(await LegacyUploadBackfillFinding.countDocuments({ legacyUploadId: duplicateLedger.legacyUploadId, findingCode: 'duplicate_source_storage_key', state: 'unresolved' }), 2);
    console.log('PASS: Backfill represents root file and marks duplicate key unresolved with a finding per source row');

    const rerun = await createLegacyUploadBackfillRun({ kind: 'catch_up', jobKey: `test-${suffix}` });
    const rerunResult = await executeLegacyUploadBackfill(rerun);
    assert.equal(rerunResult.state, 'completed_with_unresolved');
    assert.equal(await LegacyUploadBackfillFinding.countDocuments({ findingCode: 'duplicate_source_storage_key' }), 2);
    console.log('PASS: Catch-up run gets a new run ID and does not duplicate stable findings');

    const fileBefore = await ClientFile.findById(sourceRows[0]._id).lean();
    assert.equal(fileBefore.status, 'pending');
    assert.equal(fileBefore.storageKey, normalKey);
    assert.equal(await ClientFile.countDocuments({}), 4);
    assert.equal(await LegacyUpload.countDocuments({ sourceFileId: sourceRows[2]._id, sourceUploadStatus: 'failed', expiryKnown: false, folderId: null, folderKnown: true }), 1);
    console.log('PASS: Backfill leaves ClientFile source rows unchanged');
} catch (error) {
    console.error(`FAIL: ${error?.message || 'unexpected integration test failure'}`);
    process.exitCode = 1;
} finally {
    if (testDatabaseCreated && mongoose.connection.readyState === 1) {
        await mongoose.connection.dropDatabase().catch((error) => {
            console.error(`CLEANUP FAILURE: ${error?.message || 'Testing database cleanup failed'}`);
            process.exitCode = 1;
        });
        await mongoose.disconnect();
    }
}
