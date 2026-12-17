/**
 * Phase 1 Individual File Deletion Safety Guards (Testing DB, mocked R2).
 * node scripts/test-client-file-deletion-guards.mjs --target=testing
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
import { createFileDownloadUrl } from '../src/modules/client-files/client-file-download.service.js';
import { listClientFiles } from '../src/modules/client-files/client-file-list.service.js';
import r2Storage from '../src/integrations/cloudflare-r2/r2.storage.js';
import { ApiError } from '../src/utils/ApiError.js';

const TESTING_HOST = 'fitlyflow-testing.skptcvb.mongodb.net';
const suffix = crypto.randomUUID();
const testDatabaseName = `ffp1guards-${suffix.replaceAll('-', '').slice(0, 16)}`;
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
let client;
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
        objectStore.set(args.destinationKey, {
            contentType: args.contentType,
            size: src?.size ?? 4,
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

const createUploadedStagedFile = async ({ folderId = null, name, mimeType = 'image/jpeg' }) => {
    const intent = await clientUploadService.createUploadIntent({
        trainerId: trainer._id,
        clientId: client._id,
        folderId,
        fileName: name,
        mimeType,
        size: 16,
    });
    const attempt = await UploadAttempt.findOne({ file: intent.file.id });
    objectStore.set(attempt.stagingKey, {
        contentType: mimeType,
        size: 16,
        etag: `"${crypto.randomUUID().slice(0, 8)}"`,
        metadata: { 'upload-attempt-id': attempt.uploadAttemptId },
    });
    await clientUploadService.confirmUpload({
        trainerId: trainer._id,
        clientId: client._id,
        fileId: intent.file.id,
    });
    return ClientFile.findById(intent.file.id);
};

const createLegacyPendingFile = async ({ folder = null, name, mimeType = 'text/plain', category = 'document' }) => {
    const storageKey = `client-files/${trainer._id}/${client._id}/${crypto.randomUUID()}`;
    const file = await ClientFile.create({
        trainer: trainer._id,
        client: client._id,
        folder,
        name,
        originalName: name,
        storageKey,
        mimeType,
        size: 4,
        category,
        status: 'pending',
        uploadExpiresAt: new Date(Date.now() + 300_000),
    });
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
        sourceUploadStatus: 'pending',
        issuedAt: null,
        expiresAt: file.uploadExpiresAt,
        expiryKnown: true,
        recordState: 'captured',
    });
    return file;
};

const createActiveFileDeletionOp = async (fileId, state = 'fencing') =>
    DeletionOperation.create({
        deletionOperationId: crypto.randomUUID(),
        trainer: trainer._id,
        client: client._id,
        scopeType: 'file',
        rootFile: fileId,
        state,
        active: true,
        startedAt: new Date(),
    });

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
        firstName: 'Guard',
        lastName: 'Trainer',
        email: `guard-trainer-${suffix}@example.com`,
        password: 'GuardTestPass1',
        role: 'trainer',
    });
    client = await User.create({
        firstName: 'Guard',
        lastName: 'Client',
        email: `guard-client-${suffix}@example.com`,
        password: 'GuardTestPass1',
        role: 'client',
        trainer: trainer._id,
    });

    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => {
        server.once('listening', resolve);
        server.once('error', reject);
    });
    const base = `http://127.0.0.1:${server.address().port}${config.api.prefix}/client-files`;
    const authHeaders = {
        Authorization: `Bearer ${trainer.generateAuthToken()}`,
        'Content-Type': 'application/json',
        Connection: 'close',
    };

    await check('1. Active file deletion blocks download URL generation (404, no HeadObject/signing)', async () => {
        const img = await createUploadedStagedFile({ name: 'dl-guard.jpg' });
        const op = await createActiveFileDeletionOp(img._id);

        let headCount = 0;
        let signCount = 0;
        const baseHead = r2Storage.headObject;
        const baseSign = r2Storage.generatePresignedGetUrl;
        r2Storage.headObject = async (args) => {
            headCount += 1;
            return baseHead(args);
        };
        r2Storage.generatePresignedGetUrl = async (args) => {
            signCount += 1;
            return baseSign(args);
        };

        try {
            await expectStatus(
                createFileDownloadUrl({ trainerId: trainer._id, clientId: client._id, fileId: img._id }),
                404
            );
            const res = await fetch(`${base}/clients/${client._id}/files/${img._id}/download-url`, {
                headers: authHeaders,
            });
            assert.equal(res.status, 404);
            assert.equal(headCount, 0);
            assert.equal(signCount, 0);
        } finally {
            r2Storage.headObject = baseHead;
            r2Storage.generatePresignedGetUrl = baseSign;
            await DeletionOperation.deleteOne({ _id: op._id });
            await ClientFile.deleteOne({ _id: img._id });
        }
    });

    await check('2, 4 & 5. Active file deletion excludes root-level file, keeps total accurate, and never signs preview URL', async () => {
        const visibleA = await createUploadedStagedFile({ name: 'a-visible.jpg' });
        const deletingRoot = await createUploadedStagedFile({ name: 'b-deleting-root.png', mimeType: 'image/png' });
        const visibleC = await createUploadedStagedFile({ name: 'c-visible.webp', mimeType: 'image/webp' });
        const op = await createActiveFileDeletionOp(deletingRoot._id);

        const signedKeys = [];
        const baseSign = r2Storage.generatePresignedGetUrl;
        r2Storage.generatePresignedGetUrl = async (args) => {
            signedKeys.push(args.key);
            return baseSign(args);
        };

        try {
            const page1 = await listClientFiles({
                trainerId: trainer._id,
                clientId: client._id,
                folderId: 'root',
                page: 1,
                limit: 1,
            });
            assert.equal(page1.pagination.total, 2);
            assert.equal(page1.pagination.pages, 2);
            assert.deepEqual(page1.files.map((f) => f.id), [String(visibleA._id)]);

            const allHttp = await fetch(`${base}/clients/${client._id}/files?limit=10`, {
                headers: authHeaders,
            });
            assert.equal(allHttp.status, 200);
            const body = (await allHttp.json()).data;
            assert.equal(body.pagination.total, 2);
            assert.deepEqual(
                body.files.map((f) => f.id),
                [String(visibleA._id), String(visibleC._id)]
            );
            assert.equal(signedKeys.includes(deletingRoot.storageKey), false);
            assert.equal(signedKeys.includes(visibleA.storageKey), true);
            assert.equal(signedKeys.includes(visibleC.storageKey), true);
        } finally {
            r2Storage.generatePresignedGetUrl = baseSign;
            await DeletionOperation.deleteOne({ _id: op._id });
        }
    });

    await check('3, 4 & 5. Active file deletion excludes nested file from folder listing and skips preview signing', async () => {
        const folder = await clientFolderService.createFolder({
            trainerId: trainer._id,
            clientId: client._id,
            name: `Nested-guard-${suffix.slice(0, 6)}`,
        });
        const nestedKeep = await createUploadedStagedFile({
            folderId: String(folder._id),
            name: 'keep.jpg',
        });
        const nestedDeleting = await createUploadedStagedFile({
            folderId: String(folder._id),
            name: 'remove.png',
            mimeType: 'image/png',
        });
        const op = await createActiveFileDeletionOp(nestedDeleting._id);

        const signedKeys = [];
        const baseSign = r2Storage.generatePresignedGetUrl;
        r2Storage.generatePresignedGetUrl = async (args) => {
            signedKeys.push(args.key);
            return baseSign(args);
        };

        try {
            const listing = await listClientFiles({
                trainerId: trainer._id,
                clientId: client._id,
                folderId: String(folder._id),
            });
            assert.equal(listing.pagination.total, 1);
            assert.deepEqual(listing.files.map((f) => f.id), [String(nestedKeep._id)]);
            assert.equal(signedKeys.includes(nestedDeleting.storageKey), false);
        } finally {
            r2Storage.generatePresignedGetUrl = baseSign;
            await DeletionOperation.deleteOne({ _id: op._id });
        }
    });

    await check('6. Legacy confirmation rejects an actively deleting file with 409 without altering file or ledger', async () => {
        const legacyFile = await createLegacyPendingFile({ name: 'legacy-deleting.txt' });
        objectStore.set(legacyFile.storageKey, { contentType: 'text/plain', size: 4 });
        const op = await createActiveFileDeletionOp(legacyFile._id);

        const ledgerBefore = await LegacyUpload.findOne({ sourceFileId: legacyFile._id }).lean();
        try {
            await expectStatus(
                clientUploadService.confirmUpload({
                    trainerId: trainer._id,
                    clientId: client._id,
                    fileId: legacyFile._id,
                }),
                409
            );
            const fileAfter = await ClientFile.findById(legacyFile._id);
            const ledgerAfter = await LegacyUpload.findOne({ sourceFileId: legacyFile._id }).lean();
            assert.equal(fileAfter.status, 'pending');
            assert.equal(ledgerAfter.sourceUploadStatus, ledgerBefore.sourceUploadStatus);
            assert.equal(ledgerAfter.recordState, ledgerBefore.recordState);
            assert.equal(ledgerAfter.storageKey, ledgerBefore.storageKey);
        } finally {
            await DeletionOperation.deleteOne({ _id: op._id });
        }
    });

    await check('7. Folder deletion rejects 409 when a child file has an active file deletion without mutating state', async () => {
        const folder = await clientFolderService.createFolder({
            trainerId: trainer._id,
            clientId: client._id,
            name: `Coord-${suffix.slice(0, 6)}`,
        });
        const childFolder = await clientFolderService.createFolder({
            trainerId: trainer._id,
            clientId: client._id,
            name: 'Sub',
            parentId: String(folder._id),
        });
        const fileA = await createUploadedStagedFile({
            folderId: String(childFolder._id),
            name: 'child-a.jpg',
        });
        const fileB = await createUploadedStagedFile({
            folderId: String(childFolder._id),
            name: 'child-b.jpg',
        });
        const promoA = await PromotionOperation.findOne({ file: fileA._id });
        const activeFileOp = await createActiveFileDeletionOp(fileA._id);
        await DeletionOperationItem.create({
            kind: 'promotion',
            deletionOperation: activeFileOp._id,
            deletionOperationId: activeFileOp.deletionOperationId,
            trainer: trainer._id,
            client: client._id,
            file: fileA._id,
            promotionOperation: promoA._id,
            promotionOperationId: promoA.promotionOperationId,
            destinationKey: promoA.destinationKey,
            expectedUploadAttemptId: promoA.uploadAttemptId,
            tombstoneMetadata: {
                objectType: 'deletion-tombstone',
                deletionOperationId: activeFileOp.deletionOperationId,
                promotionOperationId: promoA.promotionOperationId,
                uploadAttemptId: promoA.uploadAttemptId,
            },
            state: 'pending',
        });

        await expectStatus(
            clientFolderService.deleteFolder({
                trainerId: trainer._id,
                clientId: client._id,
                folderId: String(folder._id),
            }),
            409
        );

        const folderAfter = await ClientFolder.findById(folder._id);
        const childAfter = await ClientFolder.findById(childFolder._id);
        assert.equal(folderAfter.deletionStatus, 'active');
        assert.equal(childAfter.deletionStatus, 'active');
        assert.equal(
            await DeletionOperation.countDocuments({
                trainer: trainer._id,
                client: client._id,
                scopeType: 'folder',
                rootFolder: folder._id,
            }),
            0
        );
        assert.equal(await DeletionOperationItem.countDocuments({ file: { $in: [fileA._id, fileB._id] } }), 1);
        assert.equal(
            await UploadAttempt.countDocuments({
                file: { $in: [fileA._id, fileB._id] },
                deletionOperationId: { $ne: null },
            }),
            0
        );

        await DeletionOperationItem.deleteMany({ deletionOperation: activeFileOp._id });
        await DeletionOperation.deleteOne({ _id: activeFileOp._id });
    });

    await check('8 & 10. Folder deletion succeeds normally and preserves continuation (202 -> 200) when no file deletion is active', async () => {
        const prevBatch = config.clientFiles.deletionBatchSize;
        config.clientFiles.deletionBatchSize = 1;
        try {
            const folder = await clientFolderService.createFolder({
                trainerId: trainer._id,
                clientId: client._id,
                name: `Normal-del-${suffix.slice(0, 6)}`,
            });
            const f1 = await createUploadedStagedFile({ folderId: String(folder._id), name: 'one.jpg' });
            const f2 = await createUploadedStagedFile({ folderId: String(folder._id), name: 'two.jpg' });

            // A completed historical file DeletionOperation must NOT block folder deletion
            await DeletionOperation.create({
                deletionOperationId: crypto.randomUUID(),
                trainer: trainer._id,
                client: client._id,
                scopeType: 'file',
                rootFile: new mongoose.Types.ObjectId(),
                state: 'completed',
                active: false,
            });

            const first = await clientFolderService.deleteFolder({
                trainerId: trainer._id,
                clientId: client._id,
                folderId: String(folder._id),
            });
            assert.equal(first.complete, false);
            assert.equal(first.continuationRequired, true);
            assert.equal(first.remainingItems, 1);

            const second = await clientFolderService.deleteFolder({
                trainerId: trainer._id,
                clientId: client._id,
                folderId: String(folder._id),
            });
            assert.equal(second.complete, true);
            assert.equal(second.continuationRequired, false);
            assert.equal(second.filesDeleted, 2);
            assert.equal(await ClientFile.exists({ _id: { $in: [f1._id, f2._id] } }), null);
        } finally {
            config.clientFiles.deletionBatchSize = prevBatch;
        }
    });

    await check('9. Existing staged upload confirmation behavior remains unchanged', async () => {
        const intent = await clientUploadService.createUploadIntent({
            trainerId: trainer._id,
            clientId: client._id,
            fileName: 'staged-unchanged.jpg',
            mimeType: 'image/jpeg',
            size: 16,
        });
        const attempt = await UploadAttempt.findOne({ file: intent.file.id });
        objectStore.set(attempt.stagingKey, {
            contentType: 'image/jpeg',
            size: 16,
            etag: '"staged-ok"',
            metadata: { 'upload-attempt-id': attempt.uploadAttemptId },
        });
        const confirmed = await clientUploadService.confirmUpload({
            trainerId: trainer._id,
            clientId: client._id,
            fileId: intent.file.id,
        });
        assert.equal(confirmed.file.status, 'uploaded');
        assert.equal(confirmed.alreadyConfirmed, false);
        assert.equal(Object.hasOwn(confirmed.file, 'previewUrl'), false);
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
