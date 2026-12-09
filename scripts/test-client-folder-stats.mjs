/**
 * Client Folder File Count & Total Size aggregation tests (Testing DB, mocked R2).
 * node scripts/test-client-folder-stats.mjs --target=testing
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
import DeletionOperation from '../src/modules/client-files/deletion-operation.model.js';
import clientUploadService from '../src/modules/client-files/client-upload.service.js';
import clientFolderService from '../src/modules/client-files/client-folder.service.js';
import { moveClientFile } from '../src/modules/client-files/client-file-move.service.js';
import { deleteClientFile } from '../src/modules/client-files/client-file-delete.service.js';
import r2Storage from '../src/integrations/cloudflare-r2/r2.storage.js';
import { ApiError } from '../src/utils/ApiError.js';

const TESTING_HOST = 'fitlyflow-testing.skptcvb.mongodb.net';
const suffix = crypto.randomUUID();
const testDatabaseName = `fffolderstats-${suffix.replaceAll('-', '').slice(0, 14)}`;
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
let r2CallCount = 0;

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
    r2Storage.generatePresignedStagingPutUrl = async ({ uploadAttemptId, contentType, expiresIn }) => {
        r2CallCount += 1;
        return {
            url: `https://mock.example/upload/${uploadAttemptId}`,
            expiresIn: expiresIn ?? 300,
            expiresAt: new Date(Date.now() + 300_000).toISOString(),
            headers: {
                'Content-Type': contentType,
                'If-None-Match': '*',
                'x-amz-meta-upload-attempt-id': uploadAttemptId,
            },
        };
    };
    r2Storage.headObject = async ({ key }) => {
        r2CallCount += 1;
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
        r2CallCount += 1;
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
        r2CallCount += 1;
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
        r2CallCount += 1;
        keys.forEach((key) => objectStore.delete(key));
        return {
            complete: true,
            deleted: keys.length,
            failed: 0,
            objects: keys.map((key) => ({ key, deleted: true })),
        };
    };
    r2Storage.generatePresignedGetUrl = async ({ key, expiresIn = 300 }) => {
        r2CallCount += 1;
        return {
            url: `https://mock.example/download/${encodeURIComponent(key)}`,
            expiresIn,
            expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
        };
    };
};

const stageFile = async ({
    ownerTrainer = trainer,
    ownerClient = client,
    folderId = null,
    name,
    mimeType = 'image/jpeg',
    size = 1024,
}) => {
    const intent = await clientUploadService.createUploadIntent({
        trainerId: ownerTrainer._id,
        clientId: ownerClient._id,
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

const uploadFile = async (opts) => {
    const { intent } = await stageFile(opts);
    const confirmed = await clientUploadService.confirmUpload({
        trainerId: (opts.ownerTrainer ?? trainer)._id,
        clientId: (opts.ownerClient ?? client)._id,
        fileId: intent.file.id,
    });
    return ClientFile.findById(confirmed.file.id);
};

const createUser = async (role, trainerDoc = null) => {
    const uid = crypto.randomUUID().slice(0, 8);
    return User.create({
        firstName: role,
        lastName: uid,
        email: `${role}-${uid}@example.com`,
        password: 'Password123!',
        role,
        ...(trainerDoc ? { trainer: trainerDoc._id } : {}),
    });
};

const createFolderHttp = async (apiBase, token, targetClientId, body) => {
    const res = await fetch(`${apiBase}/clients/${targetClientId}/folders`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            Connection: 'close',
        },
        body: JSON.stringify(body),
    });
    assert.equal(res.status, 201);
    const payload = await res.json();
    return payload.data.folder;
};

const listFoldersHttp = async (apiBase, token, targetClientId, query = '') => {
    const res = await fetch(`${apiBase}/clients/${targetClientId}/folders${query}`, {
        headers: { Authorization: `Bearer ${token}`, Connection: 'close' },
    });
    return { status: res.status, payload: await res.json() };
};

try {
    const testUri = await verifyTarget();
    await mongoose.connect(testUri);
    testDatabaseCreated = true;
    await Promise.all([
        User.init(),
        ClientFolder.init(),
        ClientFile.init(),
        UploadAttempt.init(),
        DeletionOperation.init(),
    ]);
    installMocks();

    await new Promise((resolve) => {
        server = app.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address();
    const apiBase = `http://127.0.0.1:${port}/api/v1/client-files`;

    trainer = await createUser('trainer');
    otherTrainer = await createUser('trainer');
    client = await createUser('client', trainer);
    otherClient = await createUser('client', trainer);
    otherTrainerClient = await createUser('client', otherTrainer);

    const trainerToken = trainer.generateAuthToken();
    const otherTrainerToken = otherTrainer.generateAuthToken();

    await check('1. Folder with multiple uploaded files returns exact fileCount and totalSize over HTTP without R2 calls', async () => {
        const photosFolder = await createFolderHttp(apiBase, trainerToken, client._id, {
            name: 'Photos',
            parentId: null,
        });
        await uploadFile({ folderId: photosFolder._id, name: 'a.jpg', size: 100_000 });
        await uploadFile({ folderId: photosFolder._id, name: 'b.jpg', size: 250_500 });
        await uploadFile({ folderId: photosFolder._id, name: 'c.pdf', mimeType: 'application/pdf', size: 60_124 });

        const beforeR2 = r2CallCount;
        const { status, payload } = await listFoldersHttp(apiBase, trainerToken, client._id);
        assert.equal(status, 200);
        assert.equal(r2CallCount, beforeR2);

        const listed = payload.data.folders.find((f) => String(f._id) === String(photosFolder._id));
        assert.ok(listed);
        assert.equal(listed.fileCount, 3);
        assert.equal(listed.totalSize, 410_624);
        assert.equal('storageKey' in listed, false);
        assert.equal('previewUrl' in listed, false);
        assert.equal('deletionAttemptId' in listed, false);
        assert.equal('mutationVersion' in listed, false);
    });

    await check('2 & 3. Empty folder and pending/failed-only folder both return fileCount 0 and totalSize 0', async () => {
        const emptyFolder = await createFolderHttp(apiBase, trainerToken, client._id, {
            name: 'Empty',
            parentId: null,
        });
        const nonUploadedFolder = await createFolderHttp(apiBase, trainerToken, client._id, {
            name: 'NonUploadedOnly',
            parentId: null,
        });

        await stageFile({ folderId: nonUploadedFolder._id, name: 'pending.jpg', size: 8_192 });
        const { intent: failedIntent } = await stageFile({
            folderId: nonUploadedFolder._id,
            name: 'failed.jpg',
            size: 16_384,
        });
        await ClientFile.updateOne({ _id: failedIntent.file.id }, { $set: { status: 'failed' } });

        const { status, payload } = await listFoldersHttp(apiBase, trainerToken, client._id);
        assert.equal(status, 200);

        const emptyListed = payload.data.folders.find((f) => String(f._id) === String(emptyFolder._id));
        const nonUploadedListed = payload.data.folders.find((f) => String(f._id) === String(nonUploadedFolder._id));
        assert.equal(emptyListed.fileCount, 0);
        assert.equal(emptyListed.totalSize, 0);
        assert.equal(nonUploadedListed.fileCount, 0);
        assert.equal(nonUploadedListed.totalSize, 0);
    });

    await check('4. Mixed folder counts and sums only uploaded files', async () => {
        const mixedFolder = await createFolderHttp(apiBase, trainerToken, client._id, {
            name: 'Mixed',
            parentId: null,
        });

        await uploadFile({ folderId: mixedFolder._id, name: 'good-1.jpg', size: 12_000 });
        await uploadFile({ folderId: mixedFolder._id, name: 'good-2.jpg', size: 8_500 });
        await stageFile({ folderId: mixedFolder._id, name: 'wip.jpg', size: 50_000 });
        const { intent: failedIntent } = await stageFile({
            folderId: mixedFolder._id,
            name: 'broken.jpg',
            size: 99_000,
        });
        await ClientFile.updateOne({ _id: failedIntent.file.id }, { $set: { status: 'failed' } });

        const { status, payload } = await listFoldersHttp(apiBase, trainerToken, client._id);
        assert.equal(status, 200);

        const listed = payload.data.folders.find((f) => String(f._id) === String(mixedFolder._id));
        assert.equal(listed.fileCount, 2);
        assert.equal(listed.totalSize, 20_500);
    });

    await check('5 & 6. Nested folders count only direct children and root-level files are excluded', async () => {
        const parentFolder = await createFolderHttp(apiBase, trainerToken, client._id, {
            name: 'ParentDirect',
            parentId: null,
        });
        const childFolder = await createFolderHttp(apiBase, trainerToken, client._id, {
            name: 'ChildDirect',
            parentId: parentFolder._id,
        });
        const grandChildFolder = await createFolderHttp(apiBase, trainerToken, client._id, {
            name: 'GrandChildDirect',
            parentId: childFolder._id,
        });

        // Root-level uploaded file must not leak into any folder count
        await uploadFile({ folderId: null, name: 'root-only.jpg', size: 777_777 });
        // Direct file in parent
        await uploadFile({ folderId: parentFolder._id, name: 'parent-file.jpg', size: 5_000 });
        // Files in child and grandchild
        await uploadFile({ folderId: childFolder._id, name: 'child-1.jpg', size: 10_000 });
        await uploadFile({ folderId: childFolder._id, name: 'child-2.jpg', size: 15_000 });
        await uploadFile({ folderId: grandChildFolder._id, name: 'grand-1.jpg', size: 90_000 });

        const rootRes = await listFoldersHttp(apiBase, trainerToken, client._id, '?parentId=root');
        assert.equal(rootRes.status, 200);
        const parentListed = rootRes.payload.data.folders.find(
            (f) => String(f._id) === String(parentFolder._id)
        );
        assert.equal(parentListed.fileCount, 1);
        assert.equal(parentListed.totalSize, 5_000);

        const childRes = await listFoldersHttp(
            apiBase,
            trainerToken,
            client._id,
            `?parentId=${parentFolder._id}`
        );
        assert.equal(childRes.status, 200);
        const childListed = childRes.payload.data.folders.find(
            (f) => String(f._id) === String(childFolder._id)
        );
        assert.equal(childListed.fileCount, 2);
        assert.equal(childListed.totalSize, 25_000);
    });

    await check('7. Cross-client and cross-trainer files are strictly excluded', async () => {
        const scopedFolder = await createFolderHttp(apiBase, trainerToken, client._id, {
            name: 'ScopedIsolation',
            parentId: null,
        });
        await uploadFile({ folderId: scopedFolder._id, name: 'mine.jpg', size: 4_000 });

        // Another client owned by same trainer has its own folder & files
        const siblingClientFolder = await createFolderHttp(apiBase, trainerToken, otherClient._id, {
            name: 'SiblingClientFolder',
            parentId: null,
        });
        await uploadFile({
            ownerClient: otherClient,
            folderId: siblingClientFolder._id,
            name: 'sibling.jpg',
            size: 123_456,
        });

        // Another trainer's file pointing to scopedFolder via raw DB corruption must still be ignored
        await ClientFile.create({
            trainer: otherTrainer._id,
            client: otherTrainerClient._id,
            folder: scopedFolder._id,
            name: 'rogue-cross-trainer.jpg',
            originalName: 'rogue-cross-trainer.jpg',
            storageKey: `client-files/${otherTrainer._id}/${otherTrainerClient._id}/${scopedFolder._id}/${crypto.randomUUID()}`,
            mimeType: 'image/jpeg',
            size: 500_000,
            category: 'image',
            status: 'uploaded',
        });

        // Same trainer's other client pointing to scopedFolder via raw DB corruption must still be ignored
        await ClientFile.create({
            trainer: trainer._id,
            client: otherClient._id,
            folder: scopedFolder._id,
            name: 'rogue-cross-client.jpg',
            originalName: 'rogue-cross-client.jpg',
            storageKey: `client-files/${trainer._id}/${otherClient._id}/${scopedFolder._id}/${crypto.randomUUID()}`,
            mimeType: 'image/jpeg',
            size: 600_000,
            category: 'image',
            status: 'uploaded',
        });

        const { status, payload } = await listFoldersHttp(apiBase, trainerToken, client._id);
        assert.equal(status, 200);
        const listed = payload.data.folders.find((f) => String(f._id) === String(scopedFolder._id));
        assert.equal(listed.fileCount, 1);
        assert.equal(listed.totalSize, 4_000);

        // Cross-trainer HTTP folder listing rejected 403
        const forbiddenRes = await listFoldersHttp(apiBase, otherTrainerToken, client._id);
        assert.equal(forbiddenRes.status, 403);
    });

    await check('8. Files with active file deletion operations are excluded immediately', async () => {
        const delFolder = await createFolderHttp(apiBase, trainerToken, client._id, {
            name: 'ActiveDeletionCheck',
            parentId: null,
        });
        const keepFile = await uploadFile({ folderId: delFolder._id, name: 'keep.jpg', size: 2_500 });
        const deletingFile = await uploadFile({ folderId: delFolder._id, name: 'deleting.jpg', size: 7_500 });

        const before = await listFoldersHttp(apiBase, trainerToken, client._id);
        const beforeFolder = before.payload.data.folders.find((f) => String(f._id) === String(delFolder._id));
        assert.equal(beforeFolder.fileCount, 2);
        assert.equal(beforeFolder.totalSize, 10_000);

        // Simulate in-progress DeletionOperation before ClientFile record is removed
        const activeOp = await DeletionOperation.create({
            deletionOperationId: crypto.randomUUID(),
            trainer: trainer._id,
            client: client._id,
            scopeType: 'file',
            rootFile: deletingFile._id,
            state: 'fencing',
            active: true,
        });

        const during = await listFoldersHttp(apiBase, trainerToken, client._id);
        const duringFolder = during.payload.data.folders.find((f) => String(f._id) === String(delFolder._id));
        assert.equal(duringFolder.fileCount, 1);
        assert.equal(duringFolder.totalSize, keepFile.size);

        // Clean up synthetic active op before next checks
        await DeletionOperation.deleteOne({ _id: activeOp._id });
    });

    await check('9. Move and deletion operations update folder fileCount and totalSize accurately', async () => {
        const sourceFolder = await createFolderHttp(apiBase, trainerToken, client._id, {
            name: 'MoveSource',
            parentId: null,
        });
        const targetFolder = await createFolderHttp(apiBase, trainerToken, client._id, {
            name: 'MoveTarget',
            parentId: null,
        });
        const removableFolder = await createFolderHttp(apiBase, trainerToken, client._id, {
            name: 'RemovableFolder',
            parentId: null,
        });

        const f1 = await uploadFile({ folderId: sourceFolder._id, name: 'm1.jpg', size: 3_000 });
        const f2 = await uploadFile({ folderId: sourceFolder._id, name: 'm2.jpg', size: 7_000 });
        await uploadFile({ folderId: removableFolder._id, name: 'rem.jpg', size: 11_000 });

        // Move f1 from sourceFolder -> targetFolder
        await moveClientFile({
            trainerId: trainer._id,
            clientId: client._id,
            fileId: f1._id,
            folderId: targetFolder._id,
        });

        let listed = await clientFolderService.listFolders({
            trainerId: trainer._id,
            clientId: client._id,
            limit: 100,
        });
        let src = listed.folders.find((f) => String(f._id) === String(sourceFolder._id));
        let dst = listed.folders.find((f) => String(f._id) === String(targetFolder._id));
        assert.equal(src.fileCount, 1);
        assert.equal(src.totalSize, 7_000);
        assert.equal(dst.fileCount, 1);
        assert.equal(dst.totalSize, 3_000);

        // Move f2 from sourceFolder -> root (null)
        await moveClientFile({
            trainerId: trainer._id,
            clientId: client._id,
            fileId: f2._id,
            folderId: null,
        });

        // Delete f1 permanently
        const delResult = await deleteClientFile({
            trainerId: trainer._id,
            clientId: client._id,
            fileId: f1._id,
        });
        assert.equal(delResult.complete, true);

        // Delete removableFolder
        const delFolderResult = await clientFolderService.deleteFolder({
            trainerId: trainer._id,
            clientId: client._id,
            folderId: removableFolder._id,
        });
        assert.equal(delFolderResult.complete, true);

        const finalHttp = await listFoldersHttp(apiBase, trainerToken, client._id, '?limit=100');
        assert.equal(finalHttp.status, 200);
        src = finalHttp.payload.data.folders.find((f) => String(f._id) === String(sourceFolder._id));
        dst = finalHttp.payload.data.folders.find((f) => String(f._id) === String(targetFolder._id));
        const rem = finalHttp.payload.data.folders.find((f) => String(f._id) === String(removableFolder._id));
        assert.equal(src.fileCount, 0);
        assert.equal(src.totalSize, 0);
        assert.equal(dst.fileCount, 0);
        assert.equal(dst.totalSize, 0);
        assert.equal(rem, undefined);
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
        await new Promise((resolve) => server.close(resolve));
    }
    if (testDatabaseCreated && mongoose.connection.readyState === 1) {
        await mongoose.connection.dropDatabase().catch(() => {});
        await mongoose.disconnect().catch(() => {});
    }
}

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} passed`);
if (passed !== results.length) {
    process.exit(1);
}
