/**
 * Logical deletion / promotion race safety (mocked R2, isolated Testing MongoDB).
 * node scripts/test-client-file-race-safety.mjs --target=testing
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import mongoose from 'mongoose';
import config from '../src/config/index.js';
import User from '../src/modules/users/user.model.js';
import ClientFile from '../src/modules/client-files/client-file.model.js';
import ClientFolder from '../src/modules/client-files/client-folder.model.js';
import PromotionOperation from '../src/modules/client-files/promotion-operation.model.js';
import UploadAttempt from '../src/modules/client-files/upload-attempt.model.js';
import DeletionOperation from '../src/modules/client-files/deletion-operation.model.js';
import clientUploadService from '../src/modules/client-files/client-upload.service.js';
import clientFolderService from '../src/modules/client-files/client-folder.service.js';
import { createFileDownloadUrl } from '../src/modules/client-files/client-file-download.service.js';
import r2Storage from '../src/integrations/cloudflare-r2/r2.storage.js';
import { ApiError } from '../src/utils/ApiError.js';

const TESTING_HOST = 'fitlyflow-testing.skptcvb.mongodb.net';
const suffix = crypto.randomUUID();
const testDatabaseName = `ffrace-${suffix.replaceAll('-', '').slice(0, 18)}`;
const results = [];
const objectStore = new Map();
const createdUsers = [];
let trainer;
let client;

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
    await assert.rejects(promise, (error) => error instanceof ApiError && statuses.includes(error.statusCode));
};

const verifyTarget = async () => {
    if (!process.argv.includes('--target=testing')) throw new Error('Refusing to run without --target=testing');
    const uri = new URL(config.database.url ?? '');
    if (uri.hostname.toLowerCase() !== TESTING_HOST) throw new Error('Refusing: not Testing host');
    const records = await dns.resolveSrv(`_mongodb._tcp.${TESTING_HOST}`);
    const expected = new Set(records.map((r) => r.name.toLowerCase().replace(/\.$/, '')));
    const actual = (uri.searchParams.get('hosts') || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
    if (actual.some((h) => !expected.has(h.split(':')[0]))) throw new Error('Refusing: URI hosts mismatch');
    uri.pathname = `/${testDatabaseName}`;
    return uri.toString();
};

const stagePending = async ({ folderId, fileName = 'race.txt' }) => {
    const intent = await clientUploadService.createUploadIntent({
        trainerId: trainer._id, clientId: client._id, folderId, fileName,
        mimeType: 'text/plain', size: 4,
    });
    const attempt = await UploadAttempt.findOne({ file: intent.file.id });
    objectStore.set(attempt.stagingKey, {
        contentType: 'text/plain', size: 4, etag: `"${crypto.randomUUID().slice(0, 8)}"`,
        metadata: { 'upload-attempt-id': attempt.uploadAttemptId },
    });
    return { intent, attempt };
};

const installMocks = () => {
    const orig = {
        sign: r2Storage.generatePresignedStagingPutUrl,
        head: r2Storage.headObject,
        copy: r2Storage.copyObjectForPromotion,
        tombstone: r2Storage.putDeletionTombstone,
        get: r2Storage.generatePresignedGetUrl,
    };
    r2Storage.generatePresignedStagingPutUrl = async ({ uploadAttemptId, contentType, expiresIn }) => ({
        url: `https://mock.example/${uploadAttemptId}`,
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
        if (!src) throw new ApiError(409, 'missing source');
        if (objectStore.has(args.destinationKey)) {
            const error = new ApiError(409, 'conditional fail');
            error.r2Outcome = 'precondition_failed';
            throw error;
        }
        objectStore.set(args.destinationKey, {
            contentType: args.contentType,
            size: src.size,
            etag: '"copy-etag"',
            metadata: {
                'object-type': 'promoted-file',
                'upload-attempt-id': args.uploadAttemptId,
                'promotion-operation-id': args.promotionOperationId,
                'file-id': args.fileId,
            },
        });
        return { etag: '"copy-etag"' };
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
    r2Storage.generatePresignedGetUrl = async ({ key }) => ({
        url: `https://mock.example/download/${encodeURIComponent(key)}`,
        expiresIn: 300,
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
    });
    return orig;
};

let origMocks;

try {
    const testUri = await verifyTarget();
    await mongoose.connect(testUri, { serverSelectionTimeoutMS: 10000 });
    assert.equal(mongoose.connection.name, testDatabaseName);
    await Promise.all([
        ClientFile.createIndexes(),
        UploadAttempt.createIndexes(),
        PromotionOperation.createIndexes(),
        DeletionOperation.createIndexes(),
    ]);
    trainer = await User.create({
        firstName: 'Race', lastName: 'Trainer', email: `race-trainer-${suffix}@example.com`,
        password: 'RaceSafetyTest1', role: 'trainer',
    });
    client = await User.create({
        firstName: 'Race', lastName: 'Client', email: `race-client-${suffix}@example.com`,
        password: 'RaceSafetyTest1', role: 'client', trainer: trainer._id,
    });
    createdUsers.push(trainer._id, client._id);
    origMocks = installMocks();

    await check('Deletion claims promotion before CopyObject commit', async () => {
        const folder = await clientFolderService.createFolder({
            trainerId: trainer._id, clientId: client._id, name: `Claim-${suffix.slice(0, 6)}`,
        });
        const { intent, attempt } = await stagePending({ folderId: String(folder._id), fileName: 'claim-before.txt' });
        let releaseCopy;
        const copyGate = new Promise((resolve) => { releaseCopy = resolve; });
        const baseCopy = r2Storage.copyObjectForPromotion;
        r2Storage.copyObjectForPromotion = async (args) => {
            await copyGate;
            return baseCopy(args);
        };
        const confirmPromise = clientUploadService.confirmUpload({
            trainerId: trainer._id, clientId: client._id, fileId: intent.file.id,
        });
        let op;
        for (let i = 0; i < 80; i += 1) {
            op = await PromotionOperation.findOne({ file: intent.file.id, state: 'copying' });
            if (op) break;
            await new Promise((r) => { setTimeout(r, 25); });
        }
        assert.ok(op, 'promotion should enter copying while CopyObject is gated');
        await clientFolderService.deleteFolder({
            trainerId: trainer._id, clientId: client._id, folderId: String(folder._id),
        });
        assert.equal(await ClientFile.exists({ _id: intent.file.id }), null);
        releaseCopy();
        await expectStatusOneOf(confirmPromise, [404, 409]);
        assert.equal(await ClientFile.exists({ _id: intent.file.id, status: 'uploaded' }), null);
        assert.equal((await UploadAttempt.findById(attempt._id)).deletionOperationId != null, true);
        r2Storage.copyObjectForPromotion = baseCopy;
    });

    await check('Late physical promotion after logical deletion cannot restore metadata', async () => {
        const folder = await clientFolderService.createFolder({
            trainerId: trainer._id, clientId: client._id, name: `Late-${suffix.slice(0, 6)}`,
        });
        const { intent } = await stagePending({ folderId: String(folder._id), fileName: 'late-copy.txt' });
        let releaseCopy;
        const copyGate = new Promise((resolve) => { releaseCopy = resolve; });
        const baseCopy = r2Storage.copyObjectForPromotion;
        r2Storage.copyObjectForPromotion = async (args) => {
            await copyGate;
            return baseCopy(args);
        };
        const confirmPromise = clientUploadService.confirmUpload({
            trainerId: trainer._id, clientId: client._id, fileId: intent.file.id,
        });
        let op;
        for (let i = 0; i < 80; i += 1) {
            op = await PromotionOperation.findOne({ file: intent.file.id });
            if (op?.state === 'copying') break;
            await new Promise((r) => { setTimeout(r, 25); });
        }
        assert.equal(op?.state, 'copying');
        await clientFolderService.deleteFolder({
            trainerId: trainer._id, clientId: client._id, folderId: String(folder._id),
        });
        assert.equal(await ClientFile.exists({ _id: intent.file.id }), null);
        assert.equal(objectStore.get(op.destinationKey).metadata['object-type'], 'deletion-tombstone');
        releaseCopy();
        await expectStatusOneOf(confirmPromise, [404, 409]);
        assert.equal(await ClientFile.exists({ _id: intent.file.id }), null);
        assert.equal((await PromotionOperation.findById(op._id)).state, 'destination_fenced');
        r2Storage.copyObjectForPromotion = baseCopy;
    });

    await check('Retry confirm after deletion refuses upload attempt claimed for deletion', async () => {
        const folder = await clientFolderService.createFolder({
            trainerId: trainer._id, clientId: client._id, name: `Retry-${suffix.slice(0, 6)}`,
        });
        const { intent, attempt } = await stagePending({ folderId: String(folder._id), fileName: 'retry-after-del.txt' });
        await clientFolderService.deleteFolder({
            trainerId: trainer._id, clientId: client._id, folderId: String(folder._id),
        });
        await expectStatusOneOf(clientUploadService.confirmUpload({
            trainerId: trainer._id, clientId: client._id, fileId: intent.file.id,
        }), [404, 409]);
        const retained = await UploadAttempt.findById(attempt._id);
        assert.ok(retained?.deletionOperationId);
        assert.equal(await ClientFile.exists({ _id: intent.file.id, status: 'uploaded' }), null);
    });

    await check('Ambiguous copy outcome with destination occupied, then deletion fences safely', async () => {
        const folder = await clientFolderService.createFolder({
            trainerId: trainer._id, clientId: client._id, name: `Ambig-${suffix.slice(0, 6)}`,
        });
        const { intent, attempt } = await stagePending({ folderId: String(folder._id), fileName: 'ambig-copy.txt' });
        const baseCopy = r2Storage.copyObjectForPromotion;
        r2Storage.copyObjectForPromotion = async () => {
            const error = new ApiError(409, 'conditional fail without observed destination');
            error.r2Outcome = 'precondition_failed';
            throw error;
        };
        await expectStatus(clientUploadService.confirmUpload({
            trainerId: trainer._id, clientId: client._id, fileId: intent.file.id,
        }), 409);
        r2Storage.copyObjectForPromotion = baseCopy;
        const file = await ClientFile.findById(intent.file.id);
        assert.equal(file?.status, 'pending');
        const promotion = await PromotionOperation.findOne({ file: intent.file.id });
        assert.ok(['outcome_unknown', 'copying', 'allocated'].includes(promotion.state));
        const deleteResult = await clientFolderService.deleteFolder({
            trainerId: trainer._id, clientId: client._id, folderId: String(folder._id),
        });
        assert.equal(deleteResult.filesDeleted, 1);
        assert.equal(await ClientFile.exists({ _id: intent.file.id }), null);
        assert.equal(objectStore.get(promotion.destinationKey).metadata['object-type'], 'deletion-tombstone');
        await expectStatusOneOf(clientUploadService.confirmUpload({
            trainerId: trainer._id, clientId: client._id, fileId: intent.file.id,
        }), [404, 409]);
        assert.equal(await UploadAttempt.findById(attempt._id).then((a) => a?.deletionOperationId != null), true);
    });

    await check('Partial deletion tombstone failure retains metadata; retry completes safely', async () => {
        const folder = await clientFolderService.createFolder({
            trainerId: trainer._id, clientId: client._id, name: `Partial-${suffix.slice(0, 6)}`,
        });
        const { intent } = await stagePending({ folderId: String(folder._id), fileName: 'partial-del.txt' });
        await clientUploadService.confirmUpload({
            trainerId: trainer._id, clientId: client._id, fileId: intent.file.id,
        });
        const file = await ClientFile.findById(intent.file.id).select('+storageKey');
        const baseTombstone = r2Storage.putDeletionTombstone;
        r2Storage.putDeletionTombstone = async () => { throw new ApiError(502, 'simulated tombstone ambiguity'); };
        await expectStatus(clientFolderService.deleteFolder({
            trainerId: trainer._id, clientId: client._id, folderId: String(folder._id),
        }), 503);
        assert.ok(await ClientFile.exists({ _id: file._id }));
        r2Storage.putDeletionTombstone = baseTombstone;
        const result = await clientFolderService.deleteFolder({
            trainerId: trainer._id, clientId: client._id, folderId: String(folder._id),
        });
        assert.equal(result.complete, true);
        assert.equal(await ClientFile.exists({ _id: file._id }), null);
        await expectStatus(createFileDownloadUrl({
            trainerId: trainer._id, clientId: client._id, fileId: intent.file.id,
        }), 404);
    });

    await check('Download URL refused after logical deletion', async () => {
        const folder = await clientFolderService.createFolder({
            trainerId: trainer._id, clientId: client._id, name: `Dl-${suffix.slice(0, 6)}`,
        });
        const { intent } = await stagePending({ folderId: String(folder._id), fileName: 'download-me.txt' });
        await clientUploadService.confirmUpload({
            trainerId: trainer._id, clientId: client._id, fileId: intent.file.id,
        });
        const signed = await createFileDownloadUrl({
            trainerId: trainer._id, clientId: client._id, fileId: intent.file.id,
        });
        assert.ok(signed.downloadUrl.includes('download'));
        await clientFolderService.deleteFolder({
            trainerId: trainer._id, clientId: client._id, folderId: String(folder._id),
        });
        await expectStatus(createFileDownloadUrl({
            trainerId: trainer._id, clientId: client._id, fileId: intent.file.id,
        }), 404);
    });

    await check('Promotion destinations are unique and never reused across operations', async () => {
        const folder = await clientFolderService.createFolder({
            trainerId: trainer._id, clientId: client._id, name: `Uniq-${suffix.slice(0, 6)}`,
        });
        const a = await stagePending({ folderId: String(folder._id), fileName: 'uniq-a.txt' });
        await clientUploadService.confirmUpload({
            trainerId: trainer._id, clientId: client._id, fileId: a.intent.file.id,
        });
        const opA = await PromotionOperation.findOne({ file: a.intent.file.id });
        const b = await stagePending({ folderId: String(folder._id), fileName: 'uniq-b.txt' });
        await clientUploadService.confirmUpload({
            trainerId: trainer._id, clientId: client._id, fileId: b.intent.file.id,
        });
        const opB = await PromotionOperation.findOne({ file: b.intent.file.id });
        assert.notEqual(opA.destinationKey, opB.destinationKey);
        assert.notEqual(opA.promotionOperationId, opB.promotionOperationId);
        const keys = new Set([opA.destinationKey, opB.destinationKey]);
        assert.equal(keys.size, 2);
    });

    Object.assign(r2Storage, origMocks);
} catch (error) {
    await check('suite bootstrap', async () => { throw error; });
} finally {
    if (mongoose.connection.readyState === 1) {
        await mongoose.connection.dropDatabase().catch(() => {});
        await mongoose.disconnect();
    }
}

const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);