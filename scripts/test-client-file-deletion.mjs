/**
 * Phase 2 Individual Client File Deletion integration tests (Testing DB, mocked R2).
 * node scripts/test-client-file-deletion.mjs --target=testing
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import mongoose from 'mongoose';
import config from '../src/config/index.js';
import app from '../src/app.js';
import User from '../src/modules/users/user.model.js';
import ClientFile from '../src/modules/client-files/client-file.model.js';
import ClientFolder from '../src/modules/client-files/client-folder.model.js';
import UploadAttempt from '../src/modules/client-files/upload-attempt.model.js';
import PromotionOperation from '../src/modules/client-files/promotion-operation.model.js';
import DeletionOperation from '../src/modules/client-files/deletion-operation.model.js';
import DeletionOperationItem from '../src/modules/client-files/deletion-operation-item.model.js';
import LegacyUpload from '../src/modules/client-files/legacy-upload.model.js';
import { createLegacyUploadId } from '../src/modules/client-files/legacy-upload.identity.js';
import clientUploadService from '../src/modules/client-files/client-upload.service.js';
import clientFolderService from '../src/modules/client-files/client-folder.service.js';
import {
    __testables as fileDeleteTestables,
    deleteClientFile,
} from '../src/modules/client-files/client-file-delete.service.js';
import r2Storage from '../src/integrations/cloudflare-r2/r2.storage.js';
import { ApiError } from '../src/utils/ApiError.js';

const TESTING_HOST = 'fitlyflow-testing.skptcvb.mongodb.net';
const suffix = crypto.randomUUID();
const testDatabaseName = `fffdel-${suffix.replaceAll('-', '').slice(0, 18)}`;
const results = [];
const objectStore = new Map();
const originalR2Config = { ...config.r2 };
const original = {
    signStaging: r2Storage.generatePresignedStagingPutUrl,
    head: r2Storage.headObject,
    copy: r2Storage.copyObjectForPromotion,
    tombstone: r2Storage.putDeletionTombstone,
    deleteObjects: r2Storage.deleteObjects,
    signGet: r2Storage.generatePresignedGetUrl,
};

let server;
let trainer;
let otherTrainer;
let client;
let otherClient;
let testDatabaseCreated = false;

const check = async (name, fn) => {
    try {
        await fn();
        results.push(true);
        console.log(`PASS: ${name}`);
    } catch (error) {
        results.push(false);
        console.log(`FAIL: ${name} — ${error?.message ?? error}`);
    }
};

const expectStatus = async (promise, status) => {
    await assert.rejects(promise, (error) => error instanceof ApiError && error.statusCode === status);
};

const expectStatusOneOf = async (promise, statuses) => {
    await assert.rejects(
        promise,
        (error) => error instanceof ApiError && statuses.includes(error.statusCode)
    );
};

const verifyTarget = async () => {
    if (!process.argv.includes('--target=testing')) {
        throw new Error('Refusing to run without --target=testing');
    }
    if (
        process.env.NODE_ENV === 'production' ||
        process.env.APP_NODE_ENV === 'production'
    ) {
        throw new Error('Refusing to run in production mode');
    }
    const uri = new URL(config.database.url ?? '');
    if (uri.hostname.toLowerCase() !== TESTING_HOST) {
        throw new Error('Refusing: not Testing host');
    }
    const records = await dns.resolveSrv(`_mongodb._tcp.${TESTING_HOST}`);
    const expected = new Set(records.map((r) => r.name.toLowerCase().replace(/\.$/, '')));
    const actual = (uri.searchParams.get('hosts') || '')
        .split(',')
        .map((h) => h.trim().toLowerCase())
        .filter(Boolean);
    if (actual.some((h) => !expected.has(h.split(':')[0]))) {
        throw new Error('Refusing: URI hosts mismatch');
    }
    uri.pathname = `/${testDatabaseName}`;
    return uri.toString();
};

const installMocks = () => {
    Object.assign(config.r2, {
        accountId: '1234567890abcdef1234567890abcdef',
        accessKeyId: 'mock-access-key',
        secretAccessKey: 'mock-secret-key',
        bucketName: 'mock-private-bucket',
        endpoint: null,
        region: 'auto',
    });
    r2Storage.generatePresignedStagingPutUrl = async ({ uploadAttemptId, contentType, expiresIn }) => ({
        url: `https://mock.example/upload/${uploadAttemptId}`,
        expiresIn: expiresIn ?? 300,
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
        headers: {
            'Content-Type': contentType,
            'If-None-Match': '*',
            'x-amz-meta-upload-attempt-id': uploadAttemptId,
        },
    });
    r2Storage.headObject = async ({ key }) => {
        const entry = objectStore.get(key);
        if (!entry) {
            const error = new ApiError(404, 'R2 object not found');
            error.statusCode = 404;
            throw error;
        }
        return {
            key,
            contentType: entry.contentType,
            contentLength: entry.size,
            etag: entry.etag,
            metadata: entry.metadata ?? {},
        };
    };
    r2Storage.copyObjectForPromotion = async (args) => {
        const src = objectStore.get(args.sourceKey);
        if (!src) throw new ApiError(409, 'Missing staged object');
        if (objectStore.has(args.destinationKey)) {
            const err = new ApiError(409, 'Precondition failed');
            err.r2Outcome = 'precondition_failed';
            throw err;
        }
        objectStore.set(args.destinationKey, {
            contentType: args.contentType,
            size: src.size,
            etag: '"promoted"',
            metadata: {
                'object-type': 'promoted-file',
                'upload-attempt-id': args.uploadAttemptId,
                'promotion-operation-id': args.promotionOperationId,
                'file-id': args.fileId,
            },
        });
        return { etag: '"promoted"' };
    };
    r2Storage.putDeletionTombstone = async ({ key, deletionOperationId, promotionOperationId, uploadAttemptId }) => {
        objectStore.set(key, {
            contentType: 'application/octet-stream',
            size: 0,
            etag: '"tombstone"',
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
        return {
            complete: true,
            deleted: keys.length,
            failed: 0,
            objects: keys.map((key) => ({ key, deleted: true })),
        };
    };
    r2Storage.generatePresignedGetUrl = async ({ key, expiresIn = 300 }) => ({
        url: `https://mock.example/download/${encodeURIComponent(key)}`,
        expiresIn,
        expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
    });
};

const stageFile = async ({ folderId = null, name, mimeType = 'image/jpeg', size = 16 }) => {
    const intent = await clientUploadService.createUploadIntent({
        trainerId: trainer._id,
        clientId: client._id,
        folderId,
        fileName: name,
        mimeType,
        size,
    });
    const attempt = await UploadAttempt.findOne({ file: intent.file.id });
    objectStore.set(attempt.stagingKey, {
        contentType: mimeType,
        size,
        etag: `"${crypto.randomUUID().slice(0, 8)}"`,
        metadata: { 'upload-attempt-id': attempt.uploadAttemptId },
    });
    return { intent, attempt };
};

const createUploadedFile = async ({ folderId = null, name, mimeType = 'image/jpeg' }) => {
    const { intent, attempt } = await stageFile({ folderId, name, mimeType });
    await clientUploadService.confirmUpload({
        trainerId: trainer._id,
        clientId: client._id,
        fileId: intent.file.id,
    });
    const file = await ClientFile.findById(intent.file.id);
    return { file, attempt };
};

const createLegacyFile = async ({
    folder = null,
    name,
    status = 'uploaded',
    expiresAt = new Date(Date.now() - 600_000),
    expiryKnown = true,
    captured = true,
}) => {
    const storageKey = `client-files/${trainer._id}/${client._id}/${crypto.randomUUID()}`;
    const file = await ClientFile.create({
        trainer: trainer._id,
        client: client._id,
        folder,
        name,
        originalName: name,
        storageKey,
        mimeType: 'text/plain',
        size: 4,
        category: 'document',
        status,
        uploadExpiresAt: expiryKnown ? expiresAt : null,
    });
    if (status === 'uploaded') {
        objectStore.set(storageKey, { contentType: 'text/plain', size: 4 });
    }
    const bucketIdentity = 'testing-account/testing-bucket';
    await LegacyUpload.create({
        legacyUploadId: createLegacyUploadId({ bucketIdentity, storageKey }),
        bucketIdentity,
        storageKey,
        trainerId: trainer._id,
        clientId: client._id,
        sourceFileId: file._id,
        folderId: folder,
        folderKnown: true,
        origin: 'backfill',
        sourceUploadStatus: status,
        issuedAt: null,
        expiresAt: expiryKnown ? expiresAt : null,
        expiryKnown,
        recordState: captured ? 'captured' : 'unresolved',
    });
    return file;
};

try {
    const testUri = await verifyTarget();
    await mongoose.connect(testUri, { serverSelectionTimeoutMS: 10000 });
    testDatabaseCreated = true;
    installMocks();
    await Promise.all([
        ClientFile.createIndexes(),
        ClientFolder.createIndexes(),
        UploadAttempt.createIndexes(),
        PromotionOperation.createIndexes(),
        DeletionOperation.createIndexes(),
        DeletionOperationItem.createIndexes(),
        LegacyUpload.createIndexes(),
    ]);

    trainer = await User.create({
        firstName: 'Delete',
        lastName: 'Trainer',
        email: `del-trainer-${suffix}@example.com`,
        password: 'DeleteTestPass1',
        role: 'trainer',
    });
    otherTrainer = await User.create({
        firstName: 'Other',
        lastName: 'Trainer',
        email: `del-other-trainer-${suffix}@example.com`,
        password: 'DeleteTestPass1',
        role: 'trainer',
    });
    client = await User.create({
        firstName: 'Delete',
        lastName: 'Client',
        email: `del-client-${suffix}@example.com`,
        password: 'DeleteTestPass1',
        role: 'client',
        trainer: trainer._id,
    });
    otherClient = await User.create({
        firstName: 'Other',
        lastName: 'Client',
        email: `del-other-client-${suffix}@example.com`,
        password: 'DeleteTestPass1',
        role: 'client',
        trainer: otherTrainer._id,
    });

    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => {
        server.once('listening', resolve);
        server.once('error', reject);
    });
    const base = `http://127.0.0.1:${server.address().port}${config.api.prefix}/client-files`;
    const auth = (user) => ({
        Authorization: `Bearer ${user.generateAuthToken()}`,
        'Content-Type': 'application/json',
        Connection: 'close',
    });

    await check('1, 3, 4, 28. Delete uploaded root file over HTTP, verify tombstone before removal, and idempotent replay', async () => {
        const { file, attempt } = await createUploadedFile({ name: 'root-photo.jpg' });
        const promo = await PromotionOperation.findOne({ file: file._id });

        let tombstoneVerifiedBeforeClientFileDelete = false;
        const origDeleteOne = ClientFile.deleteOne;
        ClientFile.deleteOne = function wrapDelete(filter, options) {
            const obj = objectStore.get(file.storageKey);
            tombstoneVerifiedBeforeClientFileDelete =
                obj?.metadata?.['object-type'] === 'deletion-tombstone' &&
                obj?.size === 0 &&
                obj?.metadata?.['promotion-operation-id'] === promo.promotionOperationId;
            return origDeleteOne.call(this, filter, options);
        };

        try {
            const res = await fetch(`${base}/clients/${client._id}/files/${file._id}`, {
                method: 'DELETE',
                headers: auth(trainer),
            });
            assert.equal(res.status, 200);
            const body = (await res.json()).data;
            assert.equal(tombstoneVerifiedBeforeClientFileDelete, true);
            assert.equal(body.complete, true);
            assert.equal(body.continuationRequired, false);
            assert.equal(body.filesDeleted, 1);
            assert.equal(body.objectsDeleted, 1);
            assert.equal(Object.hasOwn(body, 'leaseToken'), false);
            assert.equal(Object.hasOwn(body, 'storageKey'), false);

            assert.equal(await ClientFile.exists({ _id: file._id }), null);
            const op = await DeletionOperation.findOne({ deletionOperationId: body.operationId });
            assert.equal(op.scopeType, 'file');
            assert.equal(String(op.rootFile), String(file._id));
            assert.equal(op.state, 'completed');
            assert.equal(op.active, false);
            assert.equal((await PromotionOperation.findById(promo._id)).state, 'destination_fenced');
            assert.equal((await UploadAttempt.findById(attempt._id)).deletionOperationId, op.deletionOperationId);

            // Idempotent repeat returns 200 without creating a second operation
            const repeat = await fetch(`${base}/clients/${client._id}/files/${file._id}`, {
                method: 'DELETE',
                headers: auth(trainer),
            });
            assert.equal(repeat.status, 200);
            const repeatBody = (await repeat.json()).data;
            assert.equal(repeatBody.operationId, body.operationId);
            assert.equal(await DeletionOperation.countDocuments({ rootFile: file._id }), 1);
        } finally {
            ClientFile.deleteOne = origDeleteOne;
        }
    });

    await check('2. Delete uploaded nested file increments parent mutationVersion and removes file', async () => {
        const folder = await clientFolderService.createFolder({
            trainerId: trainer._id,
            clientId: client._id,
            name: `Nested-${suffix.slice(0, 6)}`,
        });
        const { file } = await createUploadedFile({ folderId: String(folder._id), name: 'nested.png', mimeType: 'image/png' });
        const versionBefore = (await ClientFolder.findById(folder._id)).mutationVersion;

        const res = await fetch(`${base}/clients/${client._id}/files/${file._id}`, {
            method: 'DELETE',
            headers: auth(trainer),
        });
        assert.equal(res.status, 200);
        assert.equal(await ClientFile.exists({ _id: file._id }), null);
        assert.ok(await ClientFolder.exists({ _id: folder._id }));
        const versionAfter = (await ClientFolder.findById(folder._id)).mutationVersion;
        assert.ok(versionAfter > versionBefore);
    });

    await check('5. Cross-trainer, cross-client, unauthenticated, and nonexistent file authorization checks', async () => {
        const { file } = await createUploadedFile({ name: 'auth-check.jpg' });

        const unauth = await fetch(`${base}/clients/${client._id}/files/${file._id}`, {
            method: 'DELETE',
            headers: { Connection: 'close' },
        });
        assert.equal(unauth.status, 401);

        const crossTrainer = await fetch(`${base}/clients/${client._id}/files/${file._id}`, {
            method: 'DELETE',
            headers: auth(otherTrainer),
        });
        assert.equal(crossTrainer.status, 403);

        const crossClient = await fetch(`${base}/clients/${otherClient._id}/files/${file._id}`, {
            method: 'DELETE',
            headers: auth(otherTrainer),
        });
        assert.equal(crossClient.status, 404);

        const missingFile = await fetch(`${base}/clients/${client._id}/files/${new mongoose.Types.ObjectId()}`, {
            method: 'DELETE',
            headers: auth(trainer),
        });
        assert.equal(missingFile.status, 404);

        assert.ok(await ClientFile.exists({ _id: file._id }));
        await deleteClientFile({ trainerId: trainer._id, clientId: client._id, fileId: file._id });
    });

    await check('6. Delete pending staged file with no permanent destination fences UploadAttempt', async () => {
        const { intent, attempt } = await stageFile({ name: 'pending-only.txt', mimeType: 'text/plain', size: 4 });
        const result = await deleteClientFile({ trainerId: trainer._id, clientId: client._id, fileId: intent.file.id });
        assert.equal(result.complete, true);
        assert.equal(result.filesDeleted, 1);
        assert.equal(result.objectsDeleted, 0);
        assert.equal(await ClientFile.exists({ _id: intent.file.id }), null);
        assert.equal((await UploadAttempt.findById(attempt._id)).deletionOperationId, result.operationId);

        await expectStatusOneOf(
            clientUploadService.confirmUpload({ trainerId: trainer._id, clientId: client._id, fileId: intent.file.id }),
            [404, 409]
        );
    });

    await check('7, 8, 9, 10, 17. Delete failed/multi-attempt/multi-promotion file spans multiple batches (202 -> 200) and tombstones all destinations', async () => {
        const prevBatch = config.clientFiles.deletionBatchSize;
        config.clientFiles.deletionBatchSize = 1;
        try {
            const { file, attempt: attempt1 } = await createUploadedFile({ name: 'multi-promo.jpg' });
            const promo1 = await PromotionOperation.findOne({ file: file._id });

            // Add second UploadAttempt + second PromotionOperation + mark file failed (simulating failed retry after prior promotions)
            const attempt2Id = crypto.randomUUID();
            const attempt2 = await UploadAttempt.create({
                uploadAttemptId: attempt2Id,
                trainer: trainer._id,
                client: client._id,
                file: file._id,
                folder: null,
                stagingKey: `client-file-staging/${trainer._id}/${client._id}/${attempt2Id}`,
                expectedMimeType: 'image/jpeg',
                expectedSize: 16,
                signedMetadata: { uploadAttemptId: attempt2Id },
                sourceEtag: '"retry-src"',
                state: 'failed',
                issuedAt: new Date(Date.now() - 60_000),
                expiresAt: new Date(Date.now() - 1000),
            });
            const promo2Id = crypto.randomUUID();
            const dest2 = `client-files/${trainer._id}/${client._id}/${file._id}/${promo2Id}`;
            const promo2 = await PromotionOperation.create({
                promotionOperationId: promo2Id,
                uploadAttempt: attempt2._id,
                uploadAttemptId: attempt2Id,
                file: file._id,
                trainer: trainer._id,
                client: client._id,
                folder: null,
                sourceKey: attempt2.stagingKey,
                sourceEtag: '"retry-src"',
                destinationKey: dest2,
                expectedMetadata: {
                    objectType: 'promoted-file',
                    uploadAttemptId: attempt2Id,
                    promotionOperationId: promo2Id,
                    fileId: String(file._id),
                },
                expectedContentType: 'image/jpeg',
                expectedContentLength: 16,
                state: 'outcome_unknown',
                active: true,
            });
            objectStore.set(dest2, {
                contentType: 'image/jpeg',
                size: 16,
                etag: '"dest2"',
                metadata: {
                    'object-type': 'promoted-file',
                    'upload-attempt-id': attempt2Id,
                    'promotion-operation-id': promo2Id,
                    'file-id': String(file._id),
                },
            });
            await ClientFile.updateOne({ _id: file._id }, { $set: { status: 'failed' } });

            const firstRes = await fetch(`${base}/clients/${client._id}/files/${file._id}`, {
                method: 'DELETE',
                headers: auth(trainer),
            });
            assert.equal(firstRes.status, 202);
            const firstBody = (await firstRes.json()).data;
            assert.equal(firstBody.complete, false);
            assert.equal(firstBody.continuationRequired, true);
            assert.equal(firstBody.remainingItems, 1);
            assert.ok(await ClientFile.exists({ _id: file._id }));

            const secondRes = await fetch(`${base}/clients/${client._id}/files/${file._id}`, {
                method: 'DELETE',
                headers: auth(trainer),
            });
            assert.equal(secondRes.status, 200);
            const secondBody = (await secondRes.json()).data;
            assert.equal(secondBody.operationId, firstBody.operationId);
            assert.equal(secondBody.complete, true);
            assert.equal(secondBody.objectsDeleted, 2);

            assert.equal(await ClientFile.exists({ _id: file._id }), null);
            assert.equal(objectStore.get(promo1.destinationKey).metadata['object-type'], 'deletion-tombstone');
            assert.equal(objectStore.get(dest2).metadata['object-type'], 'deletion-tombstone');
            assert.equal((await PromotionOperation.findById(promo1._id)).state, 'destination_fenced');
            assert.equal((await PromotionOperation.findById(promo2._id)).state, 'destination_fenced');
            assert.equal((await UploadAttempt.findById(attempt1._id)).deletionOperationId, firstBody.operationId);
            assert.equal((await UploadAttempt.findById(attempt2._id)).deletionOperationId, firstBody.operationId);
        } finally {
            config.clientFiles.deletionBatchSize = prevBatch;
        }
    });

    await check('11, 12, 13, 14. Legacy file deletion: valid ledger deletes & retains audit, unresolved fails closed, active expiry holds 409, unknown expiry proceeds', async () => {
        const validLegacy = await createLegacyFile({ name: 'legacy-ok.txt' });
        const deleted = await deleteClientFile({ trainerId: trainer._id, clientId: client._id, fileId: validLegacy._id });
        assert.equal(deleted.complete, true);
        assert.equal(objectStore.has(validLegacy.storageKey), false);
        assert.equal(await ClientFile.exists({ _id: validLegacy._id }), null);
        assert.ok(await LegacyUpload.exists({ sourceFileId: validLegacy._id }));

        const unresolvedLegacy = await createLegacyFile({ name: 'legacy-unresolved.txt', captured: false });
        await expectStatus(
            deleteClientFile({ trainerId: trainer._id, clientId: client._id, fileId: unresolvedLegacy._id }),
            409
        );
        assert.ok(await ClientFile.exists({ _id: unresolvedLegacy._id }));

        const activeExpiryLegacy = await createLegacyFile({
            name: 'legacy-hold.txt',
            status: 'pending',
            expiresAt: new Date(Date.now() + 300_000),
            expiryKnown: true,
        });
        await expectStatus(
            deleteClientFile({ trainerId: trainer._id, clientId: client._id, fileId: activeExpiryLegacy._id }),
            409
        );
        assert.ok(await ClientFile.exists({ _id: activeExpiryLegacy._id }));

        const unknownExpiryLegacy = await createLegacyFile({
            name: 'legacy-unknown-expiry.txt',
            expiryKnown: false,
        });
        const unknownRes = await deleteClientFile({
            trainerId: trainer._id,
            clientId: client._id,
            fileId: unknownExpiryLegacy._id,
        });
        assert.equal(unknownRes.complete, true);
        assert.equal(await ClientFile.exists({ _id: unknownExpiryLegacy._id }), null);
    });

    await check('15, 16, 19, 20. Transient R2 failure retains metadata, resumes same operation, active lease blocks, stale lease/version cannot finalize', async () => {
        const { file } = await createUploadedFile({ name: 'retry-resume.jpg' });
        const origTombstone = r2Storage.putDeletionTombstone;
        r2Storage.putDeletionTombstone = async () => {
            throw new ApiError(502, 'Simulated R2 timeout');
        };
        try {
            await expectStatus(
                deleteClientFile({ trainerId: trainer._id, clientId: client._id, fileId: file._id }),
                503
            );
        } finally {
            r2Storage.putDeletionTombstone = origTombstone;
        }

        const pendingOp = await DeletionOperation.findOne({ rootFile: file._id, active: true });
        assert.equal(pendingOp.state, 'outcome_unknown');
        assert.ok(await ClientFile.exists({ _id: file._id }));

        // Active lease blocks a competing request with 409
        await DeletionOperation.updateOne(
            { _id: pendingOp._id },
            { $set: { leaseToken: 'active-lease-token', leaseUntil: new Date(Date.now() + 60_000) } }
        );
        await expectStatus(
            deleteClientFile({ trainerId: trainer._id, clientId: client._id, fileId: file._id }),
            409
        );

        // Stale lease/version cannot finalize
        await expectStatus(
            fileDeleteTestables.finalizeFileDeletion({
                operation: pendingOp,
                leaseToken: 'wrong-lease-token',
                expectedVersion: pendingOp.version,
                file,
                trainerId: trainer._id,
                clientId: client._id,
            }),
            409
        );
        await expectStatus(
            fileDeleteTestables.finalizeFileDeletion({
                operation: pendingOp,
                leaseToken: 'active-lease-token',
                expectedVersion: pendingOp.version + 99,
                file,
                trainerId: trainer._id,
                clientId: client._id,
            }),
            409
        );

        // Release expired lease and resume same operation to completion
        await DeletionOperation.updateOne(
            { _id: pendingOp._id },
            { $set: { leaseToken: null, leaseUntil: null } }
        );
        const resumed = await deleteClientFile({ trainerId: trainer._id, clientId: client._id, fileId: file._id });
        assert.equal(resumed.operationId, pendingOp.deletionOperationId);
        assert.equal(resumed.complete, true);
        assert.equal(await ClientFile.exists({ _id: file._id }), null);
    });

    await check('18 & 21. Concurrent duplicate DELETE requests and duplicate-key race return safe responses without duplicate operations', async () => {
        const { file } = await createUploadedFile({ name: 'concurrent-dup.jpg' });
        const origTombstone = r2Storage.putDeletionTombstone;
        let tombstoneEntered;
        let releaseTombstone;
        const entered = new Promise((r) => { tombstoneEntered = r; });
        const gate = new Promise((r) => { releaseTombstone = r; });

        r2Storage.putDeletionTombstone = async (args) => {
            tombstoneEntered();
            await gate;
            return origTombstone(args);
        };

        try {
            const first = deleteClientFile({ trainerId: trainer._id, clientId: client._id, fileId: file._id });
            await entered;
            await expectStatus(
                deleteClientFile({ trainerId: trainer._id, clientId: client._id, fileId: file._id }),
                409
            );
            releaseTombstone();
            const res1 = await first;
            assert.equal(res1.complete, true);
            assert.equal(await DeletionOperation.countDocuments({ rootFile: file._id }), 1);
            assert.equal(await DeletionOperationItem.countDocuments({ file: file._id }), 1);
        } finally {
            releaseTombstone?.();
            r2Storage.putDeletionTombstone = origTombstone;
        }

        // Duplicate-key race during beginFileDeletion re-reads active/completed operation safely (no 500/503)
        const { file: raceFile } = await createUploadedFile({ name: 'dupkey-race.jpg' });
        const origExists = DeletionOperation.create;
        let injected = false;
        DeletionOperation.create = async function injectDup(docs, options) {
            if (!injected && docs?.[0]?.scopeType === 'file' && String(docs[0].rootFile) === String(raceFile._id)) {
                injected = true;
                await origExists.call(this, docs, options);
                const dupErr = new Error('E11000 duplicate key error');
                dupErr.code = 11000;
                throw dupErr;
            }
            return origExists.call(this, docs, options);
        };
        try {
            await expectStatusOneOf(
                fileDeleteTestables.beginFileDeletion({
                    fileId: raceFile._id,
                    trainerId: trainer._id,
                    clientId: client._id,
                }),
                [409]
            );
        } finally {
            DeletionOperation.create = origExists;
        }
        await deleteClientFile({ trainerId: trainer._id, clientId: client._id, fileId: raceFile._id });
    });

    await check('22, 23, 27. Cross-flow races: file deletion vs folder deletion (both directions) & deleting parent folder rejects file deletion', async () => {
        const folderA = await clientFolderService.createFolder({
            trainerId: trainer._id,
            clientId: client._id,
            name: `RaceA-${suffix.slice(0, 6)}`,
        });
        const { file: fileA } = await createUploadedFile({ folderId: String(folderA._id), name: 'a.jpg' });
        await ClientFolder.updateOne({ _id: folderA._id }, { $set: { deletionStatus: 'deleting' } });
        await expectStatus(
            deleteClientFile({ trainerId: trainer._id, clientId: client._id, fileId: fileA._id }),
            409
        );
        await ClientFolder.updateOne({ _id: folderA._id }, { $set: { deletionStatus: 'active' } });

        // File deletion in flight blocks folder deletion cleanly (409)
        const origTombstone = r2Storage.putDeletionTombstone;
        let entered;
        let release;
        const pEntered = new Promise((r) => { entered = r; });
        const pGate = new Promise((r) => { release = r; });
        r2Storage.putDeletionTombstone = async (args) => {
            entered();
            await pGate;
            return origTombstone(args);
        };
        try {
            const fileDel = deleteClientFile({ trainerId: trainer._id, clientId: client._id, fileId: fileA._id });
            await pEntered;
            await expectStatus(
                clientFolderService.deleteFolder({ trainerId: trainer._id, clientId: client._id, folderId: String(folderA._id) }),
                409
            );
            release();
            assert.equal((await fileDel).complete, true);
        } finally {
            release?.();
            r2Storage.putDeletionTombstone = origTombstone;
        }
        assert.equal((await ClientFolder.findById(folderA._id)).deletionStatus, 'active');

        // Folder deletion in flight blocks file deletion cleanly (409)
        const { file: fileB } = await createUploadedFile({ folderId: String(folderA._id), name: 'b.jpg' });
        let fEntered;
        let fRelease;
        const pfEntered = new Promise((r) => { fEntered = r; });
        const pfGate = new Promise((r) => { fRelease = r; });
        r2Storage.putDeletionTombstone = async (args) => {
            fEntered();
            await pfGate;
            return origTombstone(args);
        };
        try {
            const folderDel = clientFolderService.deleteFolder({
                trainerId: trainer._id,
                clientId: client._id,
                folderId: String(folderA._id),
            });
            await pfEntered;
            await expectStatus(
                deleteClientFile({ trainerId: trainer._id, clientId: client._id, fileId: fileB._id }),
                409
            );
            fRelease();
            assert.equal((await folderDel).complete, true);
        } finally {
            fRelease?.();
            r2Storage.putDeletionTombstone = origTombstone;
        }
    });

    await check('24, 25, 26. File deletion racing with staged confirm, legacy confirm, and active CopyObject promotion', async () => {
        // Staged confirm during file deletion
        const { intent: staged } = await stageFile({ name: 'race-staged.txt', mimeType: 'text/plain', size: 4 });
        const origConfirmHead = r2Storage.headObject;
        let headEntered;
        let headRelease;
        const pHeadEntered = new Promise((r) => { headEntered = r; });
        const pHeadGate = new Promise((r) => { headRelease = r; });
        r2Storage.headObject = async (args) => {
            headEntered();
            await pHeadGate;
            return origConfirmHead(args);
        };
        try {
            const confirmPromise = clientUploadService.confirmUpload({
                trainerId: trainer._id,
                clientId: client._id,
                fileId: staged.file.id,
            });
            await headEntered;
            const delRes = await deleteClientFile({ trainerId: trainer._id, clientId: client._id, fileId: staged.file.id });
            assert.equal(delRes.complete, true);
            headRelease();
            await expectStatusOneOf(confirmPromise, [404, 409]);
            assert.equal(await ClientFile.exists({ _id: staged.file.id }), null);
        } finally {
            headRelease?.();
            r2Storage.headObject = origConfirmHead;
        }

        // Legacy confirm racing with file deletion
        const legacyPending = await createLegacyFile({
            name: 'race-legacy.txt',
            status: 'pending',
            expiresAt: new Date(Date.now() - 600_000),
            expiryKnown: true,
        });
        objectStore.set(legacyPending.storageKey, { contentType: 'text/plain', size: 4 });
        let legacyHeadEntered;
        let legacyHeadRelease;
        const pLegacyEntered = new Promise((r) => { legacyHeadEntered = r; });
        const pLegacyGate = new Promise((r) => { legacyHeadRelease = r; });
        r2Storage.headObject = async (args) => {
            if (args.key === legacyPending.storageKey) {
                legacyHeadEntered();
                await pLegacyGate;
            }
            return origConfirmHead(args);
        };
        try {
            const legacyConfirm = clientUploadService.confirmUpload({
                trainerId: trainer._id,
                clientId: client._id,
                fileId: legacyPending._id,
            });
            await pLegacyEntered;
            r2Storage.headObject = origConfirmHead;
            const delLegacy = await deleteClientFile({
                trainerId: trainer._id,
                clientId: client._id,
                fileId: legacyPending._id,
            });
            assert.equal(delLegacy.complete, true);
            legacyHeadRelease();
            await expectStatusOneOf(legacyConfirm, [404, 409]);
            assert.equal(await ClientFile.exists({ _id: legacyPending._id }), null);
        } finally {
            legacyHeadRelease?.();
            r2Storage.headObject = origConfirmHead;
        }

        // Active CopyObject promotion racing with file deletion
        const { intent: promoRace } = await stageFile({ name: 'race-copy.txt', mimeType: 'text/plain', size: 4 });
        const origCopy = r2Storage.copyObjectForPromotion;
        let copyEntered;
        let copyRelease;
        const pCopyEntered = new Promise((r) => { copyEntered = r; });
        const pCopyGate = new Promise((r) => { copyRelease = r; });
        r2Storage.copyObjectForPromotion = async (args) => {
            copyEntered();
            await pCopyGate;
            return origCopy(args);
        };
        try {
            const promoConfirm = clientUploadService.confirmUpload({
                trainerId: trainer._id,
                clientId: client._id,
                fileId: promoRace.file.id,
            });
            await pCopyEntered;
            const op = await PromotionOperation.findOne({ file: promoRace.file.id });
            const delRes = await deleteClientFile({
                trainerId: trainer._id,
                clientId: client._id,
                fileId: promoRace.file.id,
            });
            assert.equal(delRes.complete, true);
            assert.equal(objectStore.get(op.destinationKey).metadata['object-type'], 'deletion-tombstone');
            copyRelease();
            await expectStatusOneOf(promoConfirm, [404, 409]);
            assert.equal(await ClientFile.exists({ _id: promoRace.file.id }), null);
            assert.equal((await PromotionOperation.findById(op._id)).state, 'destination_fenced');
        } finally {
            copyRelease?.();
            r2Storage.copyObjectForPromotion = origCopy;
        }
    });

    await check('29, 30, 31. Visibility: once deletion claim commits, listing excludes file, totals stay consistent, download-url rejects 404 before R2 signing', async () => {
        const { file: keep1 } = await createUploadedFile({ name: 'vis-1.jpg' });
        const { file: delTarget } = await createUploadedFile({ name: 'vis-2-del.jpg' });
        const { file: keep3 } = await createUploadedFile({ name: 'vis-3.jpg' });

        const origTombstone = r2Storage.putDeletionTombstone;
        const origSignGet = r2Storage.generatePresignedGetUrl;
        let entered;
        let release;
        const pEntered = new Promise((r) => { entered = r; });
        const pGate = new Promise((r) => { release = r; });
        const signedInFlight = [];

        r2Storage.putDeletionTombstone = async (args) => {
            entered();
            await pGate;
            return origTombstone(args);
        };
        r2Storage.generatePresignedGetUrl = async (args) => {
            signedInFlight.push(args.key);
            return origSignGet(args);
        };

        try {
            const delPromise = fetch(`${base}/clients/${client._id}/files/${delTarget._id}`, {
                method: 'DELETE',
                headers: auth(trainer),
            });
            await pEntered;

            const listRes = await fetch(`${base}/clients/${client._id}/files?limit=10`, {
                headers: auth(trainer),
            });
            assert.equal(listRes.status, 200);
            const listData = (await listRes.json()).data;
            const visibleIds = listData.files.map((f) => f.id);
            assert.equal(visibleIds.includes(String(delTarget._id)), false);
            assert.equal(visibleIds.includes(String(keep1._id)), true);
            assert.equal(visibleIds.includes(String(keep3._id)), true);
            assert.equal(listData.pagination.total, listData.files.length);
            assert.equal(signedInFlight.includes(delTarget.storageKey), false);

            const dlRes = await fetch(`${base}/clients/${client._id}/files/${delTarget._id}/download-url`, {
                headers: auth(trainer),
            });
            assert.equal(dlRes.status, 404);
            assert.equal(signedInFlight.includes(delTarget.storageKey), false);

            release();
            assert.equal((await delPromise).status, 200);

            const afterList = await fetch(`${base}/clients/${client._id}/files?limit=10`, {
                headers: auth(trainer),
            });
            const afterData = (await afterList.json()).data;
            assert.equal(afterData.files.some((f) => f.id === String(delTarget._id)), false);
            const afterDl = await fetch(`${base}/clients/${client._id}/files/${delTarget._id}/download-url`, {
                headers: auth(trainer),
            });
            assert.equal(afterDl.status, 404);
        } finally {
            release?.();
            r2Storage.putDeletionTombstone = origTombstone;
            r2Storage.generatePresignedGetUrl = origSignGet;
        }
    });
} catch (error) {
    await check('suite bootstrap', async () => {
        throw error;
    });
} finally {
    Object.assign(config.r2, originalR2Config);
    r2Storage.generatePresignedStagingPutUrl = original.signStaging;
    r2Storage.headObject = original.head;
    r2Storage.copyObjectForPromotion = original.copy;
    r2Storage.putDeletionTombstone = original.tombstone;
    r2Storage.deleteObjects = original.deleteObjects;
    r2Storage.generatePresignedGetUrl = original.signGet;
    if (server) {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
    }
    if (mongoose.connection.readyState === 1) {
        if (testDatabaseCreated) await mongoose.connection.dropDatabase().catch(() => {});
        await mongoose.disconnect();
    }
}

const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exitCode = failed ? 1 : 0;
