/**
 * Individual Client File Move API tests (Testing DB, mocked R2).
 * node scripts/test-client-file-move.mjs --target=testing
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
import clientUploadService from '../src/modules/client-files/client-upload.service.js';
import clientFolderService from '../src/modules/client-files/client-folder.service.js';
import { moveClientFile } from '../src/modules/client-files/client-file-move.service.js';
import r2Storage from '../src/integrations/cloudflare-r2/r2.storage.js';
import { ApiError } from '../src/utils/ApiError.js';

const TESTING_HOST = 'fitlyflow-testing.skptcvb.mongodb.net';
const suffix = crypto.randomUUID();
const testDatabaseName = `ffmove-${suffix.replaceAll('-', '').slice(0, 18)}`;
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
let otherTrainerClient;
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
    ]);

    trainer = await User.create({
        firstName: 'Move',
        lastName: 'Trainer',
        email: `move-trainer-${suffix}@example.com`,
        password: 'MoveTestPass1',
        role: 'trainer',
    });
    otherTrainer = await User.create({
        firstName: 'Other',
        lastName: 'Trainer',
        email: `move-other-trainer-${suffix}@example.com`,
        password: 'MoveTestPass1',
        role: 'trainer',
    });
    client = await User.create({
        firstName: 'Move',
        lastName: 'Client',
        email: `move-client-${suffix}@example.com`,
        password: 'MoveTestPass1',
        role: 'client',
        trainer: trainer._id,
    });
    otherClient = await User.create({
        firstName: 'Sibling',
        lastName: 'Client',
        email: `move-other-client-${suffix}@example.com`,
        password: 'MoveTestPass1',
        role: 'client',
        trainer: trainer._id,
    });
    otherTrainerClient = await User.create({
        firstName: 'Foreign',
        lastName: 'Client',
        email: `move-foreign-client-${suffix}@example.com`,
        password: 'MoveTestPass1',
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

    const folderA = await clientFolderService.createFolder({
        trainerId: trainer._id,
        clientId: client._id,
        name: 'Folder A',
    });
    const folderB = await clientFolderService.createFolder({
        trainerId: trainer._id,
        clientId: client._id,
        name: 'Folder B',
    });
    const nested = await clientFolderService.createFolder({
        trainerId: trainer._id,
        clientId: client._id,
        name: 'Nested',
        parentId: String(folderB._id),
    });

    await check('Basic moves: root -> folderA -> sibling folderB -> nested -> root, current-folder no-op, metadata & zero R2 calls', async () => {
        const { file } = await createUploadedFile({ name: 'move-me.jpg' });
        const originalStorageKey = file.storageKey;

        let r2CallCount = 0;
        const origHead = r2Storage.headObject;
        const origSign = r2Storage.generatePresignedGetUrl;
        const origCopy = r2Storage.copyObjectForPromotion;
        r2Storage.headObject = async (...a) => { r2CallCount += 1; return origHead(...a); };
        r2Storage.generatePresignedGetUrl = async (...a) => { r2CallCount += 1; return origSign(...a); };
        r2Storage.copyObjectForPromotion = async (...a) => { r2CallCount += 1; return origCopy(...a); };

        try {
            // root -> folderA
            let res = await fetch(`${base}/clients/${client._id}/files/${file._id}`, {
                method: 'PATCH',
                headers: auth(trainer),
                body: JSON.stringify({ folderId: String(folderA._id) }),
            });
            assert.equal(res.status, 200);
            let payload = (await res.json()).data;
            assert.equal(payload.file.folderId, String(folderA._id));
            assert.equal(payload.file.status, 'uploaded');
            assert.equal(payload.file.uploadState, 'uploaded');
            assert.equal(payload.file.previewUrl, null);
            assert.equal(payload.file.previewUrlExpiresAt, null);
            assert.equal(Object.hasOwn(payload.file, 'storageKey'), false);

            // current-folder no-op
            res = await fetch(`${base}/clients/${client._id}/files/${file._id}`, {
                method: 'PATCH',
                headers: auth(trainer),
                body: JSON.stringify({ folderId: String(folderA._id) }),
            });
            assert.equal(res.status, 200);
            assert.equal((await res.json()).data.file.folderId, String(folderA._id));

            // folderA -> sibling folderB
            res = await fetch(`${base}/clients/${client._id}/files/${file._id}`, {
                method: 'PATCH',
                headers: auth(trainer),
                body: JSON.stringify({ folderId: String(folderB._id) }),
            });
            assert.equal(res.status, 200);
            assert.equal((await res.json()).data.file.folderId, String(folderB._id));

            // folderB -> nested
            res = await fetch(`${base}/clients/${client._id}/files/${file._id}`, {
                method: 'PATCH',
                headers: auth(trainer),
                body: JSON.stringify({ folderId: String(nested._id) }),
            });
            assert.equal(res.status, 200);
            assert.equal((await res.json()).data.file.folderId, String(nested._id));

            // nested -> root (null)
            res = await fetch(`${base}/clients/${client._id}/files/${file._id}`, {
                method: 'PATCH',
                headers: auth(trainer),
                body: JSON.stringify({ folderId: null }),
            });
            assert.equal(res.status, 200);
            payload = (await res.json()).data;
            assert.equal(payload.file.folderId, null);
            assert.equal(payload.file.name, 'move-me.jpg');
            assert.equal(payload.file.size, 16);

            const persisted = await ClientFile.findById(file._id);
            assert.equal(persisted.folder, null);
            assert.equal(persisted.storageKey, originalStorageKey);
            assert.equal(persisted.status, 'uploaded');
            assert.equal(r2CallCount, 0);
        } finally {
            r2Storage.headObject = origHead;
            r2Storage.generatePresignedGetUrl = origSign;
            r2Storage.copyObjectForPromotion = origCopy;
        }
    });

    await check('Ownership & validation: invalid IDs, missing fields, cross-trainer/client file or folder, missing/deleted folder', async () => {
        const { file } = await createUploadedFile({ name: 'ownership.jpg' });
        const otherClientFile = await ClientFile.create({
            trainer: trainer._id,
            client: otherClient._id,
            folder: null,
            name: 'sibling-client.txt',
            originalName: 'sibling-client.txt',
            storageKey: `client-files/${trainer._id}/${otherClient._id}/${crypto.randomUUID()}`,
            mimeType: 'text/plain',
            size: 4,
            category: 'document',
            status: 'uploaded',
        });
        const otherClientFolder = await clientFolderService.createFolder({
            trainerId: trainer._id,
            clientId: otherClient._id,
            name: 'Other Client Folder',
        });
        const otherTrainerFolder = await clientFolderService.createFolder({
            trainerId: otherTrainer._id,
            clientId: otherTrainerClient._id,
            name: 'Other Trainer Folder',
        });

        // Invalid file ID & folder ID & missing body
        assert.equal(
            (await fetch(`${base}/clients/${client._id}/files/not-an-id`, {
                method: 'PATCH',
                headers: auth(trainer),
                body: JSON.stringify({ folderId: null }),
            })).status,
            400
        );
        assert.equal(
            (await fetch(`${base}/clients/${client._id}/files/${file._id}`, {
                method: 'PATCH',
                headers: auth(trainer),
                body: JSON.stringify({ folderId: 'bad-folder' }),
            })).status,
            400
        );
        assert.equal(
            (await fetch(`${base}/clients/${client._id}/files/${file._id}`, {
                method: 'PATCH',
                headers: auth(trainer),
                body: JSON.stringify({}),
            })).status,
            400
        );

        // Cross-trainer file
        assert.equal(
            (await fetch(`${base}/clients/${client._id}/files/${file._id}`, {
                method: 'PATCH',
                headers: auth(otherTrainer),
                body: JSON.stringify({ folderId: null }),
            })).status,
            403
        );
        // Cross-client file (owned by same trainer but wrong clientId)
        assert.equal(
            (await fetch(`${base}/clients/${client._id}/files/${otherClientFile._id}`, {
                method: 'PATCH',
                headers: auth(trainer),
                body: JSON.stringify({ folderId: String(folderA._id) }),
            })).status,
            404
        );
        // Destination folder belonging to another client (same trainer)
        assert.equal(
            (await fetch(`${base}/clients/${client._id}/files/${file._id}`, {
                method: 'PATCH',
                headers: auth(trainer),
                body: JSON.stringify({ folderId: String(otherClientFolder._id) }),
            })).status,
            404
        );
        // Destination folder belonging to another trainer
        assert.equal(
            (await fetch(`${base}/clients/${client._id}/files/${file._id}`, {
                method: 'PATCH',
                headers: auth(trainer),
                body: JSON.stringify({ folderId: String(otherTrainerFolder._id) }),
            })).status,
            404
        );
        // Nonexistent or logically deleted destination folder
        const tempFolder = await clientFolderService.createFolder({
            trainerId: trainer._id,
            clientId: client._id,
            name: 'Soon Deleted',
        });
        await clientFolderService.deleteFolder({
            trainerId: trainer._id,
            clientId: client._id,
            folderId: String(tempFolder._id),
        });
        assert.equal(
            (await fetch(`${base}/clients/${client._id}/files/${file._id}`, {
                method: 'PATCH',
                headers: auth(trainer),
                body: JSON.stringify({ folderId: String(tempFolder._id) }),
            })).status,
            404
        );
        assert.equal((await ClientFile.findById(file._id)).folder, null);
    });

    await check('Deletion & concurrency: active file deletion, deleting source/dest subtree, concurrent file moves, concurrent folder deletion, rollback', async () => {
        const { file: delFile } = await createUploadedFile({ name: 'active-del.jpg', folderId: String(folderA._id) });
        const delOp = await DeletionOperation.create({
            deletionOperationId: crypto.randomUUID(),
            trainer: trainer._id,
            client: client._id,
            scopeType: 'file',
            rootFile: delFile._id,
            state: 'fencing',
            active: true,
            startedAt: new Date(),
        });
        await expectStatus(
            moveClientFile({ trainerId: trainer._id, clientId: client._id, fileId: delFile._id, folderId: String(folderB._id) }),
            409
        );
        await DeletionOperation.deleteOne({ _id: delOp._id });

        // Destination folder or its ancestor under deletion rejects move
        await ClientFolder.updateOne({ _id: folderB._id }, { $set: { deletionStatus: 'deleting' } });
        await expectStatus(
            moveClientFile({ trainerId: trainer._id, clientId: client._id, fileId: delFile._id, folderId: String(nested._id) }),
            409
        );
        await ClientFolder.updateOne({ _id: folderB._id }, { $set: { deletionStatus: 'active' } });

        // Source folder under deletion rejects move out of subtree
        await ClientFolder.updateOne({ _id: folderA._id }, { $set: { deletionStatus: 'deleting' } });
        await expectStatus(
            moveClientFile({ trainerId: trainer._id, clientId: client._id, fileId: delFile._id, folderId: null }),
            409
        );
        await ClientFolder.updateOne({ _id: folderA._id }, { $set: { deletionStatus: 'active' } });

        // Concurrent moves of the same file leave consistent state
        const { file: raceFile } = await createUploadedFile({ name: 'race-move.jpg' });
        await Promise.all([
            moveClientFile({ trainerId: trainer._id, clientId: client._id, fileId: raceFile._id, folderId: String(folderA._id) }),
            moveClientFile({ trainerId: trainer._id, clientId: client._id, fileId: raceFile._id, folderId: String(folderB._id) }),
        ]);
        const racedPersisted = await ClientFile.findById(raceFile._id);
        assert.ok([String(folderA._id), String(folderB._id)].includes(String(racedPersisted.folder)));

        // Concurrent folder deletion vs move out of that folder: move cannot escape claimed folder deletion
        const escapeFolder = await clientFolderService.createFolder({
            trainerId: trainer._id,
            clientId: client._id,
            name: `Escape-${suffix.slice(0, 6)}`,
        });
        const { file: escapeFile } = await createUploadedFile({ folderId: String(escapeFolder._id), name: 'escape.jpg' });
        const origTombstone = r2Storage.putDeletionTombstone;
        let delEntered;
        let delRelease;
        const pDelEntered = new Promise((r) => { delEntered = r; });
        const pDelGate = new Promise((r) => { delRelease = r; });
        r2Storage.putDeletionTombstone = async (args) => {
            delEntered();
            await pDelGate;
            return origTombstone(args);
        };
        try {
            const folderDelPromise = clientFolderService.deleteFolder({
                trainerId: trainer._id,
                clientId: client._id,
                folderId: String(escapeFolder._id),
            });
            await pDelEntered;
            await expectStatus(
                moveClientFile({ trainerId: trainer._id, clientId: client._id, fileId: escapeFile._id, folderId: null }),
                409
            );
            delRelease();
            assert.equal((await folderDelPromise).complete, true);
            assert.equal(await ClientFile.exists({ _id: escapeFile._id }), null);
        } finally {
            delRelease?.();
            r2Storage.putDeletionTombstone = origTombstone;
        }

        // Transaction rollback on failure preserves original folder & folder mutationVersion
        const { file: rollbackFile } = await createUploadedFile({ folderId: String(folderA._id), name: 'rollback.jpg' });
        const versionBefore = (await ClientFolder.findById(folderA._id)).mutationVersion;
        const origFindOneAndUpdate = ClientFile.findOneAndUpdate;
        ClientFile.findOneAndUpdate = async () => {
            throw new Error('Simulated commit failure');
        };
        try {
            await expectStatus(
                moveClientFile({ trainerId: trainer._id, clientId: client._id, fileId: rollbackFile._id, folderId: String(folderB._id) }),
                503
            );
        } finally {
            ClientFile.findOneAndUpdate = origFindOneAndUpdate;
        }
        assert.equal(String((await ClientFile.findById(rollbackFile._id)).folder), String(folderA._id));
        assert.equal((await ClientFolder.findById(folderA._id)).mutationVersion, versionBefore);
    });

    await check('Upload lifecycle: pending move + confirm/promote in destination, duplicate pending name 409, failed move, uploaded move', async () => {
        // Pending file move from root -> folderA, then confirm & promote safely
        const { intent: pendingIntent, attempt: pendingAttempt } = await stageFile({ name: 'pending-move.jpg' });
        const movedPending = await moveClientFile({
            trainerId: trainer._id,
            clientId: client._id,
            fileId: pendingIntent.file.id,
            folderId: String(folderA._id),
        });
        assert.equal(movedPending.file.folderId, String(folderA._id));
        assert.equal(movedPending.file.status, 'pending');
        assert.equal(movedPending.file.uploadState, 'intent_open');
        assert.equal(String((await UploadAttempt.findById(pendingAttempt._id)).folder), String(folderA._id));

        // Duplicate pending filename in destination folder rejected cleanly with 409
        const { intent: dupPending } = await stageFile({ name: 'pending-move.jpg', folderId: null });
        await expectStatus(
            moveClientFile({
                trainerId: trainer._id,
                clientId: client._id,
                fileId: dupPending.file.id,
                folderId: String(folderA._id),
            }),
            409
        );
        assert.equal((await ClientFile.findById(dupPending.file.id)).folder, null);

        // Confirm & promote moved pending file in folderA
        const confirmed = await clientUploadService.confirmUpload({
            trainerId: trainer._id,
            clientId: client._id,
            fileId: pendingIntent.file.id,
        });
        assert.equal(confirmed.file.status, 'uploaded');
        assert.equal(confirmed.file.folderId, String(folderA._id));
        const promo = await PromotionOperation.findOne({ file: pendingIntent.file.id });
        assert.equal(String(promo.folder), String(folderA._id));
        assert.equal(promo.state, 'verified');

        // Moving a failed file works without changing failed status
        const { intent: failedIntent } = await stageFile({ name: 'failed-move.jpg', folderId: String(folderA._id) });
        await ClientFile.updateOne({ _id: failedIntent.file.id }, { $set: { status: 'failed' } });
        const movedFailed = await moveClientFile({
            trainerId: trainer._id,
            clientId: client._id,
            fileId: failedIntent.file.id,
            folderId: String(folderB._id),
        });
        assert.equal(movedFailed.file.folderId, String(folderB._id));
        assert.equal(movedFailed.file.status, 'failed');
        assert.equal(movedFailed.file.uploadState, 'failed');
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
