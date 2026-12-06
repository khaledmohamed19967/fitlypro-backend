import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import mongoose from 'mongoose';
import config from '../src/config/index.js';
import app from '../src/app.js';
import User from '../src/modules/users/user.model.js';
import ClientFile from '../src/modules/client-files/client-file.model.js';
import UploadAttempt from '../src/modules/client-files/upload-attempt.model.js';
import PromotionOperation from '../src/modules/client-files/promotion-operation.model.js';
import DeletionOperation from '../src/modules/client-files/deletion-operation.model.js';
import DeletionOperationItem from '../src/modules/client-files/deletion-operation-item.model.js';
import LegacyUpload from '../src/modules/client-files/legacy-upload.model.js';
import { createLegacyUploadId } from '../src/modules/client-files/legacy-upload.identity.js';
import ClientFolder from '../src/modules/client-files/client-folder.model.js';
import clientUploadService from '../src/modules/client-files/client-upload.service.js';
import clientFolderService from '../src/modules/client-files/client-folder.service.js';
import r2Storage from '../src/integrations/cloudflare-r2/r2.storage.js';
import { ApiError } from '../src/utils/ApiError.js';

const TESTING_HOST = 'fitlyflow-testing.skptcvb.mongodb.net';
const suffix = crypto.randomUUID();
const testDatabaseName = `ffuploads-${suffix.replaceAll('-', '').slice(0, 20)}`;
const createdUsers = [];
const results = [];
const objectStore = new Map();
let testDatabaseCreated = false;
const original = {
    signStaging: r2Storage.generatePresignedStagingPutUrl,
    head: r2Storage.headObject,
    copy: r2Storage.copyObjectForPromotion,
    tombstone: r2Storage.putDeletionTombstone,
    delete: r2Storage.deleteObjects,
};
let server;

const verifyTarget = async () => {
    if (!process.argv.includes('--target=testing')) throw new Error('Refusing to run without --target=testing');
    if (process.env.NODE_ENV === 'production' || process.env.APP_NODE_ENV === 'production') throw new Error('Refusing to run in production mode');
    const uri = new URL(config.database.url ?? '');
    if (uri.hostname.toLowerCase() !== TESTING_HOST) throw new Error('Refusing to run: active Mongo host is not the Testing host');
    const records = await dns.resolveSrv(`_mongodb._tcp.${TESTING_HOST}`);
    const expected = new Set(records.map((record) => record.name.toLowerCase().replace(/\.$/, '')));
    const actual = (uri.searchParams.get('hosts') || '').split(',').map((host) => host.trim().toLowerCase()).filter(Boolean);
    if (actual.length && actual.some((host) => !expected.has(host.split(':')[0]))) throw new Error('Refusing to run: URI hosts do not match Testing cluster');
    uri.pathname = `/${testDatabaseName}`;
    return uri.toString();
};
const check = async (name, callback) => {
    try { await callback(); results.push(true); console.log(`PASS: ${name}`); }
    catch (error) { results.push(false); console.log(`FAIL: ${name} — ${error?.message || 'unexpected error'}`); }
};
const expectStatus = async (promise, status) => assert.rejects(promise, (error) => error instanceof ApiError && error.statusCode === status);
const createUser = async (role, trainer) => {
    const user = await User.create({ firstName: 'Upload', lastName: role, email: `upload-${crypto.randomUUID()}@example.com`, password: 'UploadTestPass123', role, ...(trainer ? { trainer: trainer._id } : {}) });
    createdUsers.push(user._id);
    return user;
};
const createLegacyPendingFile = async ({ folder = null, name, size = 4, expiresAt = new Date(Date.now() + 300_000) }) => {
    const storageKey = `client-files/${trainer._id}/${client._id}/${crypto.randomUUID()}`;
    const file = await ClientFile.create({
        trainer: trainer._id, client: client._id, folder, name, originalName: name,
        storageKey, mimeType: 'text/plain', size, category: 'document', status: 'pending',
        uploadExpiresAt: expiresAt,
    });
    const bucketIdentity = 'testing-account/testing-bucket';
    await LegacyUpload.create({
        legacyUploadId: createLegacyUploadId({ bucketIdentity, storageKey }), bucketIdentity, storageKey,
        trainerId: trainer._id, clientId: client._id, sourceFileId: file._id,
        folderId: folder, folderKnown: true, origin: 'backfill', sourceUploadStatus: 'pending',
        issuedAt: null, expiresAt, expiryKnown: Boolean(expiresAt), recordState: 'captured',
    });
    return file;
};

let trainer; let otherTrainer; let client; let otherClient; let root; let child;
try {
    const testUri = await verifyTarget();
    await mongoose.connect(testUri, { serverSelectionTimeoutMS: 10000 });
    testDatabaseCreated = true;
    assert.equal(mongoose.connection.name, testDatabaseName);
    await ClientFile.createIndexes();
    await UploadAttempt.createIndexes();
    await PromotionOperation.createIndexes();
    await DeletionOperation.createIndexes();
    await DeletionOperationItem.createIndexes();
    trainer = await createUser('trainer');
    otherTrainer = await createUser('trainer');
    client = await createUser('client', trainer);
    otherClient = await createUser('client', trainer);
    root = await clientFolderService.createFolder({ trainerId: trainer._id, clientId: client._id, name: `Upload-${suffix.slice(0, 8)}` });
    child = await clientFolderService.createFolder({ trainerId: trainer._id, clientId: client._id, name: 'Nested', parentId: String(root._id) });
    r2Storage.generatePresignedStagingPutUrl = async ({ uploadAttemptId, contentType, expiresIn }) => ({
        url: `https://mock.invalid/${crypto.randomUUID()}`,
        expiresIn,
        expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
        headers: { 'Content-Type': contentType, 'If-None-Match': '*', 'x-amz-meta-upload-attempt-id': uploadAttemptId },
    });
    r2Storage.headObject = async ({ key }) => {
        const object = objectStore.get(key);
        if (!object) throw new ApiError(404, 'R2 object not found');
        return { key, contentType: object.contentType, contentLength: object.size, etag: object.etag ?? null, metadata: object.metadata ?? {} };
    };
    r2Storage.copyObjectForPromotion = async (args) => {
        objectStore.set(args.destinationKey, {
            contentType: args.contentType,
            size: objectStore.get(args.sourceKey)?.size,
            etag: '"promoted-etag"',
            metadata: {
                'object-type': 'promoted-file',
                'upload-attempt-id': args.uploadAttemptId,
                'promotion-operation-id': args.promotionOperationId,
                'file-id': args.fileId,
            },
        });
        return { etag: '"promoted-etag"' };
    };
    r2Storage.putDeletionTombstone = async ({ key, deletionOperationId, promotionOperationId, uploadAttemptId }) => {
        objectStore.set(key, {
            contentType: 'application/octet-stream', size: 0, etag: '"tombstone"',
            metadata: {
                'object-type': 'deletion-tombstone',
                'deletion-operation-id': deletionOperationId,
                'promotion-operation-id': promotionOperationId,
                ...(uploadAttemptId ? { 'upload-attempt-id': uploadAttemptId } : {}),
            },
        });
        return { written: true };
    };
    r2Storage.deleteObjects = async ({ keys }) => {
        keys.forEach((key) => objectStore.delete(key));
        return { complete: true, deleted: keys.length, failed: 0, objects: keys.map((key) => ({ key, deleted: true })) };
    };

    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
    const base = `http://127.0.0.1:${server.address().port}${config.api.prefix}/client-files`;
    const headers = { Authorization: `Bearer ${trainer.generateAuthToken()}`, 'Content-Type': 'application/json' };
    let rootIntent; let nestedIntent;
    await check('HTTP root upload intent uses authenticated trainer and returns signed headers without storage key', async () => {
        const unauthenticated = await fetch(`${base}/clients/${client._id}/uploads`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fileName: 'unauth.txt', mimeType: 'text/plain', size: 4 }) });
        assert.equal(unauthenticated.status, 401);
        const spoofed = await fetch(`${base}/clients/${client._id}/uploads`, { method: 'POST', headers, body: JSON.stringify({ fileName: 'proof.txt', mimeType: 'text/plain', size: 4, trainerId: String(otherTrainer._id) }) });
        assert.equal(spoofed.status, 400);
        const response = await fetch(`${base}/clients/${client._id}/uploads`, { method: 'POST', headers, body: JSON.stringify({ fileName: 'proof.txt', mimeType: 'text/plain', size: 4 }) });
        assert.equal(response.status, 201);
        rootIntent = (await response.json()).data;
        assert.deepEqual(rootIntent.requiredHeaders, {
            'Content-Type': 'text/plain', 'If-None-Match': '*',
            'x-amz-meta-upload-attempt-id': rootIntent.requiredHeaders['x-amz-meta-upload-attempt-id'],
        });
        assert.match(rootIntent.requiredHeaders['x-amz-meta-upload-attempt-id'], /^[0-9a-f-]{36}$/i);
        assert.equal(rootIntent.file.status, 'pending');
        assert.equal(rootIntent.expiresIn, 300);
        assert.equal(rootIntent.file.category, 'document');
        assert.equal('storageKey' in rootIntent.file, false);
        assert.equal(JSON.stringify(rootIntent).includes('client-file-staging/'), false);
        assert.equal(Object.hasOwn(rootIntent.file, 'uploadAttemptId'), false);
        const record = await ClientFile.findById(rootIntent.file.id);
        assert.equal(String(record.trainer), String(trainer._id));
        assert.equal(record.folder, null);
        assert.equal(record.storageKey, null);
        const attempt = await UploadAttempt.findOne({ file: record._id });
        assert.ok(attempt);
        assert.equal(attempt.stagingKey, `client-file-staging/${trainer._id}/${client._id}/${attempt.uploadAttemptId}`);
        assert.equal(attempt.signedMetadata.uploadAttemptId, rootIntent.requiredHeaders['x-amz-meta-upload-attempt-id']);
        assert.equal(attempt.expectedMimeType, 'text/plain');
        assert.equal(attempt.expectedSize, 4);
        assert.equal(attempt.state, 'issued');
        assert.equal(Object.hasOwn(attempt.toObject(), 'uploadUrl'), false);
        assert.equal(record.toJSON().storageKey, undefined);
    });
    await check('Nested upload intent transactionally accepts same-client active folder', async () => {
        nestedIntent = await clientUploadService.createUploadIntent({ trainerId: trainer._id, clientId: client._id, folderId: String(child._id), fileName: 'Plan.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size: 5 });
        assert.equal(nestedIntent.file.folderId, String(child._id));
        assert.equal(nestedIntent.file.category, 'document');
        assert.equal((await ClientFolder.findById(child._id)).mutationVersion, 1);
        assert.equal((await ClientFile.findById(nestedIntent.file.id)).storageKey, null);
        assert.equal(await UploadAttempt.countDocuments({ file: nestedIntent.file.id }), 1);
    });
    await check('An expired same-name intent is failed before a replacement intent is created', async () => {
        const first = await clientUploadService.createUploadIntent({ trainerId: trainer._id, clientId: client._id, fileName: 'expiring.txt', mimeType: 'text/plain', size: 4 });
        await expectStatus(clientUploadService.createUploadIntent({ trainerId: trainer._id, clientId: client._id, fileName: 'expiring.txt', mimeType: 'text/plain', size: 4 }), 409);
        await ClientFile.updateOne({ _id: first.file.id }, { $set: { uploadExpiresAt: new Date(Date.now() - 1000) } });
        const replacement = await clientUploadService.createUploadIntent({ trainerId: trainer._id, clientId: client._id, fileName: 'expiring.txt', mimeType: 'text/plain', size: 4 });
        assert.equal((await ClientFile.findById(first.file.id)).status, 'failed');
        assert.equal((await ClientFile.findById(replacement.file.id)).status, 'pending');
    });
    await check('Signing failure and transaction failure leave no new file or attempt records', async () => {
        const baselineFiles = await ClientFile.countDocuments({ trainer: trainer._id, client: client._id });
        const baselineAttempts = await UploadAttempt.countDocuments({ trainer: trainer._id, client: client._id });
        const originalSigner = r2Storage.generatePresignedStagingPutUrl;
        r2Storage.generatePresignedStagingPutUrl = async () => { throw new ApiError(502, 'R2 presigning failed'); };
        await expectStatus(clientUploadService.createUploadIntent({ trainerId: trainer._id, clientId: client._id, fileName: 'sign-fails.txt', mimeType: 'text/plain', size: 4 }), 502);
        r2Storage.generatePresignedStagingPutUrl = originalSigner;
        assert.equal(await ClientFile.countDocuments({ trainer: trainer._id, client: client._id }), baselineFiles);
        assert.equal(await UploadAttempt.countDocuments({ trainer: trainer._id, client: client._id }), baselineAttempts);

        const originalAttemptCreate = UploadAttempt.create;
        UploadAttempt.create = async () => { throw new ApiError(503, 'Attempt persistence failed'); };
        try {
            await expectStatus(clientUploadService.createUploadIntent({ trainerId: trainer._id, clientId: client._id, fileName: 'attempt-fails.txt', mimeType: 'text/plain', size: 4 }), 503);
        } finally {
            UploadAttempt.create = originalAttemptCreate;
        }
        assert.equal(await ClientFile.countDocuments({ trainer: trainer._id, client: client._id }), baselineFiles);
        assert.equal(await UploadAttempt.countDocuments({ trainer: trainer._id, client: client._id }), baselineAttempts);

        // A same-name pending record makes the transaction fail after signing.
        const originalStartSession = mongoose.startSession;
        let sessionStarts = 0;
        mongoose.startSession = async (...args) => {
            sessionStarts += 1;
            return originalStartSession.apply(mongoose, args);
        };
        try {
            r2Storage.generatePresignedStagingPutUrl = async (...args) => {
                assert.equal(sessionStarts, 0, 'R2 signing must happen before a MongoDB session starts');
                return originalSigner(...args);
            };
            await expectStatus(clientUploadService.createUploadIntent({ trainerId: trainer._id, clientId: client._id, fileName: 'proof.txt', mimeType: 'text/plain', size: 4 }), 409);
        } finally {
            mongoose.startSession = originalStartSession;
            r2Storage.generatePresignedStagingPutUrl = originalSigner;
        }
        assert.ok(sessionStarts > 0);
        assert.equal(await ClientFile.countDocuments({ trainer: trainer._id, client: client._id }), baselineFiles);
        assert.equal(await UploadAttempt.countDocuments({ trainer: trainer._id, client: client._id }), baselineAttempts);
    });
    await check('Reject invalid MIME, extension mismatch, zero, negative, fractional, and oversized files', async () => {
        for (const input of [
            { fileName: 'x.exe', mimeType: 'application/octet-stream', size: 1 },
            { fileName: 'x.pdf', mimeType: 'text/plain', size: 1 },
            { fileName: 'x.txt', mimeType: 'text/plain', size: 0 },
            { fileName: 'x.txt', mimeType: 'text/plain', size: -1 },
            { fileName: 'x.txt', mimeType: 'text/plain', size: 1.5 },
            { fileName: 'x.txt', mimeType: 'text/plain', size: config.clientFiles.maxUploadSizeBytes + 1 },
        ]) await expectStatus(clientUploadService.createUploadIntent({ trainerId: trainer._id, clientId: client._id, ...input }), 400);
    });
    await check('Reject unsafe names and cross-owner/client folder references', async () => {
        await expectStatus(clientUploadService.createUploadIntent({ trainerId: trainer._id, clientId: client._id, fileName: '..', mimeType: 'text/plain', size: 1 }), 400);
        const foreign = await clientFolderService.createFolder({ trainerId: trainer._id, clientId: otherClient._id, name: 'Foreign' });
        await expectStatus(clientUploadService.createUploadIntent({ trainerId: trainer._id, clientId: client._id, folderId: String(foreign._id), fileName: 'x.txt', mimeType: 'text/plain', size: 1 }), 404);
        await expectStatus(clientUploadService.createUploadIntent({ trainerId: trainer._id, clientId: client._id, folderId: 'not-an-object-id', fileName: 'x.txt', mimeType: 'text/plain', size: 1 }), 400);
        const inconsistentForeign = await ClientFolder.create({ trainer: otherTrainer._id, client: client._id, name: 'Inconsistent foreign folder' });
        await expectStatus(clientUploadService.createUploadIntent({ trainerId: trainer._id, clientId: client._id, folderId: String(inconsistentForeign._id), fileName: 'x.txt', mimeType: 'text/plain', size: 1 }), 404);
        await expectStatus(clientUploadService.createUploadIntent({ trainerId: otherTrainer._id, clientId: client._id, fileName: 'x.txt', mimeType: 'text/plain', size: 1 }), 403);
    });
    await check('Reject upload intent while folder deletion is claimed', async () => {
        await ClientFolder.updateOne({ _id: child._id }, { $set: { deletionStatus: 'deleting' } });
        await expectStatus(clientUploadService.createUploadIntent({ trainerId: trainer._id, clientId: client._id, folderId: String(child._id), fileName: 'blocked.txt', mimeType: 'text/plain', size: 1 }), 409);
        await ClientFolder.updateOne({ _id: child._id }, { $set: { deletionStatus: 'active' } });
    });
    await check('Deletion winning during signing prevents any durable upload intent', async () => {
        const raceFolder = await clientFolderService.createFolder({ trainerId: trainer._id, clientId: client._id, name: `Race-${suffix.slice(0, 8)}` });
        const baselineRaceAttempts = await UploadAttempt.countDocuments({ trainer: trainer._id, client: client._id });
        let releaseSigner; let signerStarted;
        const signerGate = new Promise((resolve) => { releaseSigner = resolve; });
        const started = new Promise((resolve) => { signerStarted = resolve; });
        const regularSigner = r2Storage.generatePresignedStagingPutUrl;
        r2Storage.generatePresignedStagingPutUrl = async (args) => { signerStarted(); await signerGate; return regularSigner(args); };
        const intentPromise = clientUploadService.createUploadIntent({ trainerId: trainer._id, clientId: client._id, folderId: String(raceFolder._id), fileName: 'race.txt', mimeType: 'text/plain', size: 4 });
        await started;
        // Let deletion remove the empty folder while presigning is outside any transaction.
        await clientFolderService.deleteFolder({ trainerId: trainer._id, clientId: client._id, folderId: String(raceFolder._id) });
        releaseSigner();
        await expectStatus(intentPromise, 404);
        r2Storage.generatePresignedStagingPutUrl = regularSigner;
        assert.equal(await ClientFile.countDocuments({ trainer: trainer._id, client: client._id, name: 'race.txt' }), 0);
        assert.equal(await UploadAttempt.countDocuments({ trainer: trainer._id, client: client._id }), baselineRaceAttempts);
    });
    await check('Folder deletion fences a nested staged upload and retains its attempt record', async () => {
        const intentFolder = await clientFolderService.createFolder({ trainerId: trainer._id, clientId: client._id, name: `Intent-first-${suffix.slice(0, 8)}` });
        const intent = await clientUploadService.createUploadIntent({ trainerId: trainer._id, clientId: client._id, folderId: String(intentFolder._id), fileName: 'intent-first.txt', mimeType: 'text/plain', size: 4 });
        const attempt = await UploadAttempt.findOne({ file: intent.file.id });
        const result = await clientFolderService.deleteFolder({ trainerId: trainer._id, clientId: client._id, folderId: String(intentFolder._id) });
        assert.equal(result.filesDeleted, 1);
        assert.equal(await ClientFolder.exists({ _id: intentFolder._id }), null);
        assert.equal(await ClientFile.exists({ _id: intent.file.id }), null);
        const retained = await UploadAttempt.findById(attempt._id);
        assert.equal(retained.deletionOperationId, (await DeletionOperation.findOne({ rootFolder: intentFolder._id })).deletionOperationId);
        assert.equal(retained.stagingKey, attempt.stagingKey);
        assert.equal(objectStore.has(attempt.stagingKey), false);
    });
    await check('Promoted destination tombstone is verified and partial failure resumes the same deletion', async () => {
        const deletionFolder = await clientFolderService.createFolder({ trainerId: trainer._id, clientId: client._id, name: `Promoted-delete-${suffix.slice(0, 8)}` });
        const intent = await clientUploadService.createUploadIntent({ trainerId: trainer._id, clientId: client._id, folderId: String(deletionFolder._id), fileName: 'promoted-delete.txt', mimeType: 'text/plain', size: 4 });
        const attempt = await UploadAttempt.findOne({ file: intent.file.id });
        objectStore.set(attempt.stagingKey, { contentType: 'text/plain', size: 4, etag: '"deletion-source"', metadata: { 'upload-attempt-id': attempt.uploadAttemptId } });
        await clientUploadService.confirmUpload({ trainerId: trainer._id, clientId: client._id, fileId: intent.file.id });
        const file = await ClientFile.findById(intent.file.id).select('+storageKey');
        const promotion = await PromotionOperation.findOne({ file: file._id });
        const regularTombstone = r2Storage.putDeletionTombstone;
        r2Storage.putDeletionTombstone = async () => { throw new ApiError(502, 'simulated ambiguous tombstone write'); };
        try {
            await expectStatus(clientFolderService.deleteFolder({ trainerId: trainer._id, clientId: client._id, folderId: String(deletionFolder._id) }), 503);
        } finally { r2Storage.putDeletionTombstone = regularTombstone; }
        assert.ok(await ClientFile.exists({ _id: file._id }));
        const pendingOperation = await DeletionOperation.findOne({ rootFolder: deletionFolder._id, active: true });
        const pendingItem = await DeletionOperationItem.findOne({ deletionOperation: pendingOperation._id });
        assert.equal(pendingItem.state, 'outcome_unknown');
        assert.equal(objectStore.get(file.storageKey).metadata['object-type'], 'promoted-file');
        const result = await clientFolderService.deleteFolder({ trainerId: trainer._id, clientId: client._id, folderId: String(deletionFolder._id) });
        assert.equal(result.filesDeleted, 1);
        const completed = await DeletionOperation.findById(pendingOperation._id);
        const item = await DeletionOperationItem.findOne({ deletionOperation: completed._id });
        const tombstone = objectStore.get(item.destinationKey);
        assert.equal(completed.state, 'completed');
        assert.equal(completed.active, false);
        assert.equal(item.state, 'verified');
        assert.equal(item.expectedUploadAttemptId, attempt.uploadAttemptId);
        assert.equal(item.verifiedMetadata.objectType, 'deletion-tombstone');
        assert.equal(tombstone.metadata['deletion-operation-id'], completed.deletionOperationId);
        assert.equal(tombstone.metadata['promotion-operation-id'], promotion.promotionOperationId);
        assert.equal(tombstone.metadata['upload-attempt-id'], attempt.uploadAttemptId);
        assert.equal(tombstone.size, 0);
        assert.equal((await PromotionOperation.findById(promotion._id)).state, 'destination_fenced');
        assert.ok(await UploadAttempt.exists({ _id: attempt._id, deletionOperationId: completed.deletionOperationId }));
    });
    await check('Deletion enumerates every historical promotion destination for a file', async () => {
        const deletionFolder = await clientFolderService.createFolder({ trainerId: trainer._id, clientId: client._id, name: `Multi-promotion-${suffix.slice(0, 8)}` });
        const intent = await clientUploadService.createUploadIntent({ trainerId: trainer._id, clientId: client._id, folderId: String(deletionFolder._id), fileName: 'multi-promotion.txt', mimeType: 'text/plain', size: 4 });
        const firstAttempt = await UploadAttempt.findOne({ file: intent.file.id });
        objectStore.set(firstAttempt.stagingKey, { contentType: 'text/plain', size: 4, etag: '"multi-source-a"', metadata: { 'upload-attempt-id': firstAttempt.uploadAttemptId } });
        await clientUploadService.confirmUpload({ trainerId: trainer._id, clientId: client._id, fileId: intent.file.id });
        const file = await ClientFile.findById(intent.file.id).select('+storageKey');

        const secondAttemptId = crypto.randomUUID();
        const secondAttempt = await UploadAttempt.create({
            uploadAttemptId: secondAttemptId, trainer: trainer._id, client: client._id, file: file._id,
            folder: deletionFolder._id,
            stagingKey: `client-file-staging/${trainer._id}/${client._id}/${secondAttemptId}`,
            expectedMimeType: 'text/plain', expectedSize: 4,
            signedMetadata: { uploadAttemptId: secondAttemptId }, sourceEtag: '"multi-source-b"',
            state: 'promoted', issuedAt: new Date(Date.now() - 60_000), expiresAt: new Date(Date.now() - 1_000),
        });
        const secondPromotionId = crypto.randomUUID();
        const secondDestination = `client-files/${trainer._id}/${client._id}/${file._id}/${secondPromotionId}`;
        const secondPromotion = await PromotionOperation.create({
            promotionOperationId: secondPromotionId, uploadAttempt: secondAttempt._id, uploadAttemptId: secondAttemptId,
            file: file._id, trainer: trainer._id, client: client._id, folder: deletionFolder._id,
            sourceKey: secondAttempt.stagingKey, sourceEtag: secondAttempt.sourceEtag, destinationKey: secondDestination,
            expectedMetadata: { objectType: 'promoted-file', uploadAttemptId: secondAttemptId, promotionOperationId: secondPromotionId, fileId: String(file._id) },
            expectedContentType: 'text/plain', expectedContentLength: 4, state: 'verified', active: false,
        });
        objectStore.set(secondDestination, {
            contentType: 'text/plain', size: 4, etag: '"second-promotion"',
            metadata: { 'object-type': 'promoted-file', 'upload-attempt-id': secondAttemptId, 'promotion-operation-id': secondPromotionId, 'file-id': String(file._id) },
        });
        await clientFolderService.deleteFolder({ trainerId: trainer._id, clientId: client._id, folderId: String(deletionFolder._id) });
        const deletion = await DeletionOperation.findOne({ rootFolder: deletionFolder._id, state: 'completed' });
        const items = await DeletionOperationItem.find({ deletionOperation: deletion._id });
        assert.equal(items.length, 2);
        assert.deepEqual(new Set(items.map((item) => item.destinationKey)), new Set([file.storageKey, secondDestination]));
        assert.ok(items.every((item) => item.state === 'verified'));
        assert.equal((await PromotionOperation.findById(secondPromotion._id)).state, 'destination_fenced');
        assert.equal(objectStore.get(file.storageKey).metadata['object-type'], 'deletion-tombstone');
        assert.equal(objectStore.get(secondDestination).metadata['object-type'], 'deletion-tombstone');
    });
    await check('Mocked delayed copy versus tombstone race leaves the verified tombstone', async () => {
        const raceFolder = await clientFolderService.createFolder({ trainerId: trainer._id, clientId: client._id, name: `Copy-race-${suffix.slice(0, 8)}` });
        const intent = await clientUploadService.createUploadIntent({ trainerId: trainer._id, clientId: client._id, folderId: String(raceFolder._id), fileName: 'copy-race.txt', mimeType: 'text/plain', size: 4 });
        const attempt = await UploadAttempt.findOne({ file: intent.file.id });
        objectStore.set(attempt.stagingKey, { contentType: 'text/plain', size: 4, etag: '"race-source"', metadata: { 'upload-attempt-id': attempt.uploadAttemptId } });
        let notifyCopy; let releaseCopy;
        const copyStarted = new Promise((resolve) => { notifyCopy = resolve; });
        const copyGate = new Promise((resolve) => { releaseCopy = resolve; });
        const regularCopy = r2Storage.copyObjectForPromotion;
        r2Storage.copyObjectForPromotion = async (args) => {
            notifyCopy();
            await copyGate;
            if (objectStore.has(args.destinationKey)) {
                const error = new ApiError(409, 'Mock destination conditional failed');
                error.r2Outcome = 'precondition_failed';
                throw error;
            }
            return regularCopy(args);
        };
        try {
            const confirmation = clientUploadService.confirmUpload({ trainerId: trainer._id, clientId: client._id, fileId: intent.file.id });
            await copyStarted;
            const operation = await PromotionOperation.findOne({ file: intent.file.id });
            await clientFolderService.deleteFolder({ trainerId: trainer._id, clientId: client._id, folderId: String(raceFolder._id) });
            assert.equal(objectStore.get(operation.destinationKey).metadata['object-type'], 'deletion-tombstone');
            releaseCopy();
            await expectStatus(confirmation, 409);
            assert.equal(objectStore.get(operation.destinationKey).metadata['object-type'], 'deletion-tombstone');
            assert.equal(await ClientFile.exists({ _id: intent.file.id }), null);
            assert.equal((await PromotionOperation.findById(operation._id)).state, 'destination_fenced');
        } finally {
            releaseCopy();
            r2Storage.copyObjectForPromotion = regularCopy;
        }
    });
    await check('Legacy key without an exact durable ledger record fails closed', async () => {
        const legacyFolder = await clientFolderService.createFolder({ trainerId: trainer._id, clientId: client._id, name: `Unledgered-${suffix.slice(0, 8)}` });
        const file = await ClientFile.create({
            trainer: trainer._id, client: client._id, folder: legacyFolder._id,
            name: 'unledgered.txt', originalName: 'unledgered.txt',
            storageKey: `client-files/${trainer._id}/${client._id}/${crypto.randomUUID()}`,
            mimeType: 'text/plain', size: 4, category: 'document', status: 'uploaded',
            uploadExpiresAt: new Date(Date.now() - 600_000),
        });
        await expectStatus(clientFolderService.deleteFolder({ trainerId: trainer._id, clientId: client._id, folderId: String(legacyFolder._id) }), 409);
        assert.ok(await ClientFolder.exists({ _id: legacyFolder._id }));
        assert.ok(await ClientFile.exists({ _id: file._id }));
    });
    await check('New staging intents are not sent through the legacy confirmation path', async () => {
        const attempt = await UploadAttempt.findOne({ file: rootIntent.file.id });
        objectStore.set(attempt.stagingKey, {
            contentType: attempt.expectedMimeType, size: attempt.expectedSize, etag: '"stage-etag"',
            metadata: { 'upload-attempt-id': attempt.uploadAttemptId },
        });
        const confirmed = await clientUploadService.confirmUpload({ trainerId: trainer._id, clientId: client._id, fileId: rootIntent.file.id });
        assert.equal(confirmed.file.status, 'uploaded');
        assert.equal('storageKey' in confirmed.file, false);
        const file = await ClientFile.findById(rootIntent.file.id).select('+storageKey');
        const operation = await PromotionOperation.findOne({ file: file._id });
        const persistedAttempt = await UploadAttempt.findById(attempt._id);
        assert.equal(file.storageKey, operation.destinationKey);
        assert.equal(operation.state, 'verified');
        assert.equal(operation.expectedMetadata.objectType, 'promoted-file');
        assert.equal(persistedAttempt.sourceEtag, '"stage-etag"');
        assert.equal(persistedAttempt.state, 'promoted');
        assert.match(operation.destinationKey, new RegExp(`^client-files/${trainer._id}/${client._id}/${file._id}/${operation.promotionOperationId}$`));
        assert.equal(operation.destinationKey.startsWith('client-file-staging/'), false);
    });
    await check('Staging metadata mismatch fails closed without promotion', async () => {
        const intent = await clientUploadService.createUploadIntent({ trainerId: trainer._id, clientId: client._id, fileName: 'mismatch.txt', mimeType: 'text/plain', size: 4 });
        const attempt = await UploadAttempt.findOne({ file: intent.file.id });
        objectStore.set(attempt.stagingKey, { contentType: 'text/plain', size: 4, etag: '"bad"', metadata: { 'upload-attempt-id': 'wrong' } });
        await expectStatus(clientUploadService.confirmUpload({ trainerId: trainer._id, clientId: client._id, fileId: intent.file.id }), 422);
        assert.equal((await ClientFile.findById(intent.file.id)).status, 'failed');
        assert.equal(await PromotionOperation.countDocuments({ file: intent.file.id }), 0);
    });
    await check('Missing staged object stays recoverable and does not mark file uploaded', async () => {
        const intent = await clientUploadService.createUploadIntent({ trainerId: trainer._id, clientId: client._id, fileName: 'not-yet.txt', mimeType: 'text/plain', size: 4 });
        const attempt = await UploadAttempt.findOne({ file: intent.file.id });
        await expectStatus(clientUploadService.confirmUpload({ trainerId: trainer._id, clientId: client._id, fileId: intent.file.id }), 409);
        assert.equal((await ClientFile.findById(intent.file.id)).status, 'pending');
        assert.equal((await UploadAttempt.findById(attempt._id)).state, 'issued');
        assert.equal(await PromotionOperation.countDocuments({ file: intent.file.id }), 0);
    });
    await check('Copy timeout with destination visible reconciles by exact metadata without another copy', async () => {
        const intent = await clientUploadService.createUploadIntent({ trainerId: trainer._id, clientId: client._id, fileName: 'ambiguous.txt', mimeType: 'text/plain', size: 4 });
        const attempt = await UploadAttempt.findOne({ file: intent.file.id });
        objectStore.set(attempt.stagingKey, { contentType: 'text/plain', size: 4, etag: '"ambiguous-source"', metadata: { 'upload-attempt-id': attempt.uploadAttemptId } });
        const regularCopy = r2Storage.copyObjectForPromotion;
        let copies = 0;
        r2Storage.copyObjectForPromotion = async (args) => {
            copies += 1;
            await regularCopy(args);
            throw new ApiError(502, 'R2 copy outcome unknown');
        };
        const confirmed = await clientUploadService.confirmUpload({ trainerId: trainer._id, clientId: client._id, fileId: intent.file.id });
        r2Storage.copyObjectForPromotion = regularCopy;
        assert.equal(confirmed.file.status, 'uploaded');
        assert.equal(copies, 1);
        assert.equal((await PromotionOperation.findOne({ file: intent.file.id })).state, 'verified');
    });
    await check('Unknown copy with absent destination is never resent or assigned a replacement key', async () => {
        const intent = await clientUploadService.createUploadIntent({ trainerId: trainer._id, clientId: client._id, fileName: 'still-unknown.txt', mimeType: 'text/plain', size: 4 });
        const attempt = await UploadAttempt.findOne({ file: intent.file.id });
        objectStore.set(attempt.stagingKey, { contentType: 'text/plain', size: 4, etag: '"unknown-source"', metadata: { 'upload-attempt-id': attempt.uploadAttemptId } });
        const regularCopy = r2Storage.copyObjectForPromotion;
        let copies = 0;
        r2Storage.copyObjectForPromotion = async () => { copies += 1; throw new ApiError(502, 'R2 copy outcome unknown'); };
        await expectStatus(clientUploadService.confirmUpload({ trainerId: trainer._id, clientId: client._id, fileId: intent.file.id }), 409);
        const operation = await PromotionOperation.findOne({ file: intent.file.id });
        assert.equal(operation.state, 'outcome_unknown');
        await expectStatus(clientUploadService.confirmUpload({ trainerId: trainer._id, clientId: client._id, fileId: intent.file.id }), 409);
        r2Storage.copyObjectForPromotion = regularCopy;
        assert.equal(copies, 1);
        assert.equal((await PromotionOperation.countDocuments({ file: intent.file.id })), 1);
        assert.equal((await ClientFile.findById(intent.file.id)).status, 'pending');
    });
    await check('Destination metadata mismatch remains unconfirmed and is not overwritten', async () => {
        const intent = await clientUploadService.createUploadIntent({ trainerId: trainer._id, clientId: client._id, fileName: 'wrong-destination.txt', mimeType: 'text/plain', size: 4 });
        const attempt = await UploadAttempt.findOne({ file: intent.file.id });
        objectStore.set(attempt.stagingKey, { contentType: 'text/plain', size: 4, etag: '"source-for-wrong-destination"', metadata: { 'upload-attempt-id': attempt.uploadAttemptId } });
        const regularCopy = r2Storage.copyObjectForPromotion;
        let copies = 0;
        r2Storage.copyObjectForPromotion = async (args) => {
            copies += 1;
            objectStore.set(args.destinationKey, { contentType: args.contentType, size: 4, etag: '"bad-dest"', metadata: { 'object-type': 'promoted-file', 'upload-attempt-id': args.uploadAttemptId, 'promotion-operation-id': 'wrong-operation', 'file-id': args.fileId } });
        };
        await expectStatus(clientUploadService.confirmUpload({ trainerId: trainer._id, clientId: client._id, fileId: intent.file.id }), 409);
        const operation = await PromotionOperation.findOne({ file: intent.file.id });
        assert.equal(operation.state, 'outcome_unknown');
        assert.equal((await ClientFile.findById(intent.file.id)).status, 'pending');
        await expectStatus(clientUploadService.confirmUpload({ trainerId: trainer._id, clientId: client._id, fileId: intent.file.id }), 409);
        r2Storage.copyObjectForPromotion = regularCopy;
        assert.equal(copies, 1);
    });
    await check('Concurrent confirmations cannot execute competing copies', async () => {
        const intent = await clientUploadService.createUploadIntent({ trainerId: trainer._id, clientId: client._id, fileName: 'concurrent.txt', mimeType: 'text/plain', size: 4 });
        const attempt = await UploadAttempt.findOne({ file: intent.file.id });
        objectStore.set(attempt.stagingKey, { contentType: 'text/plain', size: 4, etag: '"concurrent-source"', metadata: { 'upload-attempt-id': attempt.uploadAttemptId } });
        let startedCopy; let releaseCopy;
        const started = new Promise((resolve) => { startedCopy = resolve; });
        const gate = new Promise((resolve) => { releaseCopy = resolve; });
        let copies = 0;
        const regularCopy = r2Storage.copyObjectForPromotion;
        r2Storage.copyObjectForPromotion = async (args) => {
            copies += 1;
            startedCopy();
            await gate;
            await regularCopy(args);
        };
        try {
            const first = clientUploadService.confirmUpload({ trainerId: trainer._id, clientId: client._id, fileId: intent.file.id });
            await started;
            await expectStatus(clientUploadService.confirmUpload({ trainerId: trainer._id, clientId: client._id, fileId: intent.file.id }), 409);
            releaseCopy();
            assert.equal((await first).file.status, 'uploaded');
            assert.equal(copies, 1);
        } finally { r2Storage.copyObjectForPromotion = regularCopy; }
    });
    await check('Mongo commit failure after copy reconciles the same destination on retry', async () => {
        const intent = await clientUploadService.createUploadIntent({ trainerId: trainer._id, clientId: client._id, fileName: 'commit-retry.txt', mimeType: 'text/plain', size: 4 });
        const attempt = await UploadAttempt.findOne({ file: intent.file.id });
        objectStore.set(attempt.stagingKey, { contentType: 'text/plain', size: 4, etag: '"commit-source"', metadata: { 'upload-attempt-id': attempt.uploadAttemptId } });
        const regularCopy = r2Storage.copyObjectForPromotion;
        const regularSave = ClientFile.prototype.save;
        let copies = 0;
        r2Storage.copyObjectForPromotion = async (args) => { copies += 1; return regularCopy(args); };
        ClientFile.prototype.save = async function failOnce(options) {
            if (this._id?.toString() === intent.file.id && this.status === 'uploaded') {
                ClientFile.prototype.save = regularSave;
                throw new Error('simulated transaction write failure');
            }
            return regularSave.call(this, options);
        };
        try {
            await expectStatus(clientUploadService.confirmUpload({ trainerId: trainer._id, clientId: client._id, fileId: intent.file.id }), 503);
        } finally {
            ClientFile.prototype.save = regularSave;
            r2Storage.copyObjectForPromotion = regularCopy;
        }
        assert.equal((await PromotionOperation.findOne({ file: intent.file.id })).state, 'outcome_unknown');
        assert.equal((await ClientFile.findById(intent.file.id)).status, 'pending');
        const retried = await clientUploadService.confirmUpload({ trainerId: trainer._id, clientId: client._id, fileId: intent.file.id });
        assert.equal(retried.file.status, 'uploaded');
        assert.equal(copies, 1);
    });
    await check('Confirm matching HeadObject metadata and make repeated confirmation idempotent', async () => {
        const record = await createLegacyPendingFile({ folder: child._id, name: 'legacy-confirm.txt' });
        objectStore.set(record.storageKey, { contentType: record.mimeType, size: record.size });
        const first = await clientUploadService.confirmUpload({ trainerId: trainer._id, clientId: client._id, fileId: record._id });
        assert.equal(first.file.status, 'uploaded');
        assert.equal('storageKey' in first.file, false);
        const again = await clientUploadService.confirmUpload({ trainerId: trainer._id, clientId: client._id, fileId: record._id });
        assert.equal(again.alreadyConfirmed, true);
    });
    await check('Missing or mismatched object metadata is not confirmed', async () => {
        const record = await createLegacyPendingFile({ name: 'legacy-missing.txt' });
        await expectStatus(clientUploadService.confirmUpload({ trainerId: trainer._id, clientId: client._id, fileId: record._id }), 409);
        objectStore.set(record.storageKey, { contentType: 'application/pdf', size: record.size + 1 });
        await expectStatus(clientUploadService.confirmUpload({ trainerId: trainer._id, clientId: client._id, fileId: record._id }), 422);
        assert.equal((await ClientFile.findById(record._id)).status, 'failed');
    });
    await check('Content-Type and Content-Length mismatches fail independently; failed upload cannot be confirmed', async () => {
        const typeRecord = await createLegacyPendingFile({ name: 'legacy-type.txt' });
        objectStore.set(typeRecord.storageKey, { contentType: 'application/pdf', size: 4 });
        await expectStatus(clientUploadService.confirmUpload({ trainerId: trainer._id, clientId: client._id, fileId: typeRecord._id }), 422);
        const sizeRecord = await createLegacyPendingFile({ name: 'legacy-size.txt' });
        objectStore.set(sizeRecord.storageKey, { contentType: 'text/plain', size: 5 });
        await expectStatus(clientUploadService.confirmUpload({ trainerId: trainer._id, clientId: client._id, fileId: sizeRecord._id }), 422);
        await expectStatus(clientUploadService.confirmUpload({ trainerId: trainer._id, clientId: client._id, fileId: typeRecord._id }), 409);
        await expectStatus(clientUploadService.confirmUpload({ trainerId: otherTrainer._id, clientId: client._id, fileId: sizeRecord._id }), 403);
    });
    await check('HeadObject provider failure leaves upload pending; deleting folder blocks confirmation', async () => {
        const failedHeadRecord = await createLegacyPendingFile({ name: 'legacy-head.txt' });
        const originalHead = r2Storage.headObject;
        r2Storage.headObject = async () => { throw new ApiError(503, 'R2 storage connection failed'); };
        await expectStatus(clientUploadService.confirmUpload({ trainerId: trainer._id, clientId: client._id, fileId: failedHeadRecord._id }), 503);
        r2Storage.headObject = originalHead;
        assert.equal((await ClientFile.findById(failedHeadRecord._id)).status, 'pending');
        const nestedLegacy = await createLegacyPendingFile({ folder: child._id, name: 'legacy-nested.txt' });
        await ClientFolder.updateOne({ _id: child._id }, { $set: { deletionStatus: 'deleting' } });
        await expectStatus(clientUploadService.confirmUpload({ trainerId: trainer._id, clientId: client._id, fileId: nestedLegacy._id }), 409);
        await ClientFolder.updateOne({ _id: child._id }, { $set: { deletionStatus: 'active' } });
    });
    await check('Legacy folder deletion still waits for valid PUT URL and retries cleanup', async () => {
        const deletionRoot = await clientFolderService.createFolder({ trainerId: trainer._id, clientId: client._id, name: `Legacy-delete-${suffix.slice(0, 8)}` });
        const deletionChild = await clientFolderService.createFolder({ trainerId: trainer._id, clientId: client._id, name: 'Nested', parentId: String(deletionRoot._id) });
        const pending = await createLegacyPendingFile({ folder: deletionChild._id, name: 'legacy-late.txt' });
        const missing = await createLegacyPendingFile({ folder: deletionChild._id, name: 'legacy-missing-object.txt' });
        await expectStatus(clientFolderService.deleteFolder({ trainerId: trainer._id, clientId: client._id, folderId: String(deletionRoot._id) }), 409);
        assert.ok(await ClientFolder.exists({ _id: deletionRoot._id }));
        assert.ok(await ClientFile.exists({ _id: pending._id }));
        // Simulate a PUT that completes after the deletion claim was committed.
        objectStore.set(pending.storageKey, { contentType: pending.mimeType, size: pending.size });
        await ClientFile.updateMany({ folder: deletionChild._id }, { $set: { uploadExpiresAt: new Date(Date.now() - 600_000) } });
        await LegacyUpload.updateMany({ sourceFileId: { $in: [pending._id, missing._id] } }, { $set: { expiresAt: new Date(Date.now() - 600_000), expiryKnown: true } });
        const rootLevel = await ClientFile.create({ trainer: trainer._id, client: client._id, folder: null, name: `root-${suffix}.txt`, originalName: `root-${suffix}.txt`, storageKey: `client-files/${trainer._id}/${client._id}/${crypto.randomUUID()}`, mimeType: 'text/plain', size: 1, category: 'document', status: 'uploaded' });
        const deleted = await clientFolderService.deleteFolder({ trainerId: trainer._id, clientId: client._id, folderId: String(deletionRoot._id) });
        assert.equal(deleted.foldersDeleted, 2);
        assert.equal(deleted.filesDeleted, 2);
        assert.equal(objectStore.has(pending.storageKey), false);
        assert.equal(await ClientFile.exists({ _id: missing._id }), null);
        assert.ok(await LegacyUpload.exists({ sourceFileId: missing._id }));
        assert.ok(await ClientFile.exists({ _id: rootIntent.file.id }));
        assert.ok(await ClientFile.exists({ _id: rootLevel._id }));
        await ClientFile.deleteOne({ _id: rootLevel._id });
    });
    await check('Cross-client confirmation cannot access another client file', async () => {
        await expectStatus(clientUploadService.confirmUpload({ trainerId: trainer._id, clientId: otherClient._id, fileId: nestedIntent.file.id }), 404);
    });
} catch (error) {
    console.error(`SETUP FAILURE: ${error?.message || 'unexpected error'}`);
    results.push(false);
} finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    r2Storage.generatePresignedStagingPutUrl = original.signStaging;
    r2Storage.headObject = original.head;
    r2Storage.copyObjectForPromotion = original.copy;
    r2Storage.putDeletionTombstone = original.tombstone;
    r2Storage.deleteObjects = original.delete;
    if (mongoose.connection.readyState === 1) {
        if (createdUsers.length) {
            const files = await ClientFile.find({ $or: [{ trainer: { $in: createdUsers } }, { client: { $in: createdUsers } }] }).select('_id storageKey');
            files.forEach((file) => objectStore.delete(file.storageKey));
            await ClientFile.deleteMany({ $or: [{ trainer: { $in: createdUsers } }, { client: { $in: createdUsers } }] });
            await ClientFolder.deleteMany({ $or: [{ trainer: { $in: createdUsers } }, { client: { $in: createdUsers } }] });
            await User.deleteMany({ _id: { $in: createdUsers } });
        }
        if (testDatabaseCreated) await mongoose.connection.dropDatabase();
        await mongoose.disconnect();
    }
}
console.log(`RESULT: ${results.filter(Boolean).length}/${results.length} checks passed`);
if (!results.length || results.some((passed) => !passed)) process.exitCode = 1;
