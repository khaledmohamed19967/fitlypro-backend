/**
 * HTTP API contract + authorization for Client Files (Testing DB, mocked R2).
 * node scripts/test-client-files-api-readiness.mjs --target=testing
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
import r2Storage from '../src/integrations/cloudflare-r2/r2.storage.js';
import { ApiError } from '../src/utils/ApiError.js';

const TESTING_HOST = 'fitlyflow-testing.skptcvb.mongodb.net';
const suffix = crypto.randomUUID();
const testDatabaseName = `ffapi-${suffix.replaceAll('-', '').slice(0, 20)}`;
const results = [];
const objectStore = new Map();
const originalR2Config = { ...config.r2 };
let server;
let trainer;
let otherTrainer;
let client;
let otherClient;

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

const installMocks = () => {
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
    r2Storage.generatePresignedGetUrl = async ({ key }) => ({
        url: `https://mock.example/download/${encodeURIComponent(key)}`,
        expiresIn: 300,
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
    });
    Object.assign(config.r2, {
        accountId: '1234567890abcdef1234567890abcdef',
        accessKeyId: 'mock-access-key',
        secretAccessKey: 'mock-secret-key',
        bucketName: 'mock-private-bucket',
        endpoint: null,
        region: 'auto',
    });
};

try {
    const testUri = await verifyTarget();
    await mongoose.connect(testUri, { serverSelectionTimeoutMS: 10000 });
    installMocks();
    await Promise.all([ClientFile.createIndexes(), ClientFolder.createIndexes(), UploadAttempt.createIndexes()]);
    trainer = await User.create({
        firstName: 'Api', lastName: 'Trainer', email: `api-trainer-${suffix}@example.com`,
        password: 'ApiReadinessTest1', role: 'trainer',
    });
    otherTrainer = await User.create({
        firstName: 'Other', lastName: 'Trainer', email: `api-other-${suffix}@example.com`,
        password: 'ApiReadinessTest1', role: 'trainer',
    });
    client = await User.create({
        firstName: 'Api', lastName: 'Client', email: `api-client-${suffix}@example.com`,
        password: 'ApiReadinessTest1', role: 'client', trainer: trainer._id,
    });
    otherClient = await User.create({
        firstName: 'Other', lastName: 'Client', email: `api-other-client-${suffix}@example.com`,
        password: 'ApiReadinessTest1', role: 'client', trainer: otherTrainer._id,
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
    });

    await check('Unauthenticated requests are rejected', async () => {
        const response = await fetch(`${base}/clients/${client._id}/files`);
        assert.equal(response.status, 401);
    });

    await check('Cross-trainer client access returns 403', async () => {
        const response = await fetch(`${base}/clients/${client._id}/files`, { headers: auth(otherTrainer) });
        assert.equal(response.status, 403);
    });

    await check('Upload intent + confirm HTTP contract hides storage internals', async () => {
        const intentRes = await fetch(`${base}/clients/${client._id}/uploads`, {
            method: 'POST',
            headers: auth(trainer),
            body: JSON.stringify({ fileName: 'note.txt', mimeType: 'text/plain', size: 4 }),
        });
        assert.equal(intentRes.status, 201);
        const intent = (await intentRes.json()).data;
        assert.equal(intent.file.status, 'pending');
        assert.equal('storageKey' in intent.file, false);
        assert.ok(intent.uploadUrl.startsWith('https://'));
        assert.ok(intent.requiredHeaders['x-amz-meta-upload-attempt-id']);
        const attempt = await UploadAttempt.findOne({ file: intent.file.id });
        objectStore.set(attempt.stagingKey, {
            contentType: 'text/plain', size: 4, etag: '"stage"',
            metadata: { 'upload-attempt-id': attempt.uploadAttemptId },
        });
        const confirmRes = await fetch(`${base}/clients/${client._id}/uploads/${intent.file.id}/confirm`, {
            method: 'POST',
            headers: auth(trainer),
            body: '{}',
        });
        assert.equal(confirmRes.status, 200);
        const confirmed = (await confirmRes.json()).data;
        assert.equal(confirmed.file.status, 'uploaded');
        assert.equal(confirmed.alreadyConfirmed, false);
        const repeat = await fetch(`${base}/clients/${client._id}/uploads/${intent.file.id}/confirm`, {
            method: 'POST',
            headers: auth(trainer),
            body: '{}',
        });
        assert.equal(repeat.status, 200);
        assert.equal((await repeat.json()).data.alreadyConfirmed, true);
    });

    await check('List files at root with pagination shape, Cache-Control, and preview URLs', async () => {
        const imgIntentRes = await fetch(`${base}/clients/${client._id}/uploads`, {
            method: 'POST',
            headers: auth(trainer),
            body: JSON.stringify({ fileName: 'avatar.jpg', mimeType: 'image/jpeg', size: 8 }),
        });
        assert.equal(imgIntentRes.status, 201);
        const imgIntent = (await imgIntentRes.json()).data;
        assert.equal(Object.hasOwn(imgIntent.file, 'previewUrl'), false);

        const imgAttempt = await UploadAttempt.findOne({ file: imgIntent.file.id });
        objectStore.set(imgAttempt.stagingKey, {
            contentType: 'image/jpeg', size: 8, etag: '"img-stage"',
            metadata: { 'upload-attempt-id': imgAttempt.uploadAttemptId },
        });
        const imgConfirmRes = await fetch(`${base}/clients/${client._id}/uploads/${imgIntent.file.id}/confirm`, {
            method: 'POST',
            headers: auth(trainer),
            body: '{}',
        });
        assert.equal(imgConfirmRes.status, 200);
        const imgConfirm = (await imgConfirmRes.json()).data;
        assert.equal(Object.hasOwn(imgConfirm.file, 'previewUrl'), false);

        const response = await fetch(`${base}/clients/${client._id}/files?limit=10`, { headers: auth(trainer) });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('cache-control'), 'private, no-store');
        const body = (await response.json()).data;
        assert.ok(Array.isArray(body.files));
        assert.equal(body.files.length, 2);
        assert.equal(body.pagination.page, 1);
        assert.equal('storageKey' in body.files[0], false);
        assert.equal('storageKey' in body.files[1], false);

        const listedImg = body.files.find((f) => f.id === imgIntent.file.id);
        const listedDoc = body.files.find((f) => f.category === 'document');
        assert.ok(listedImg.previewUrl.includes('mock.example/download'));
        assert.ok(listedImg.previewUrlExpiresAt);
        assert.equal(listedDoc.previewUrl, null);
        assert.equal(listedDoc.previewUrlExpiresAt, null);
    });

    await check('Download URL success and response shape', async () => {
        const file = await ClientFile.findOne({ trainer: trainer._id, client: client._id, status: 'uploaded' });
        const response = await fetch(`${base}/clients/${client._id}/files/${file._id}/download-url`, {
            headers: auth(trainer),
        });
        assert.equal(response.status, 200);
        const body = (await response.json()).data;
        assert.equal(body.fileId, String(file._id));
        assert.ok(body.downloadUrl.includes('mock.example/download'));
        assert.equal(JSON.stringify(body).includes('client-files/'), false);
    });

    await check('Download denied for other trainer and deleted file', async () => {
        const file = await ClientFile.findOne({ trainer: trainer._id, client: client._id, status: 'uploaded' });
        const forbidden = await fetch(`${base}/clients/${client._id}/files/${file._id}/download-url`, {
            headers: auth(otherTrainer),
        });
        assert.equal(forbidden.status, 403);
        const folderRes = await fetch(`${base}/clients/${client._id}/folders`, {
            method: 'POST',
            headers: auth(trainer),
            body: JSON.stringify({ name: 'Temp-delete' }),
        });
        const folderId = (await folderRes.json()).data.folder._id;
        const del = await fetch(`${base}/clients/${client._id}/folders/${folderId}`, {
            method: 'DELETE',
            headers: auth(trainer),
        });
        assert.ok([200, 202].includes(del.status));
        let guard = await fetch(`${base}/clients/${otherClient._id}/files/${file._id}/download-url`, {
            headers: auth(otherTrainer),
        });
        assert.equal(guard.status, 404);
        await ClientFile.deleteOne({ _id: file._id });
        guard = await fetch(`${base}/clients/${client._id}/files/${file._id}/download-url`, {
            headers: auth(trainer),
        });
        assert.equal(guard.status, 404);
    });

    await check('Download refused when object is tombstoned', async () => {
        const intentRes = await fetch(`${base}/clients/${client._id}/uploads`, {
            method: 'POST',
            headers: auth(trainer),
            body: JSON.stringify({ fileName: 'tomb.txt', mimeType: 'text/plain', size: 4 }),
        });
        const intent = (await intentRes.json()).data;
        const attempt = await UploadAttempt.findOne({ file: intent.file.id });
        objectStore.set(attempt.stagingKey, {
            contentType: 'text/plain', size: 4, etag: '"t"',
            metadata: { 'upload-attempt-id': attempt.uploadAttemptId },
        });
        await fetch(`${base}/clients/${client._id}/uploads/${intent.file.id}/confirm`, {
            method: 'POST', headers: auth(trainer), body: '{}',
        });
        const uploaded = await ClientFile.findById(intent.file.id).select('+storageKey');
        objectStore.set(uploaded.storageKey, {
            contentType: 'application/octet-stream', size: 0, etag: '"tombstone"',
            metadata: { 'object-type': 'deletion-tombstone', 'deletion-operation-id': crypto.randomUUID() },
        });
        const response = await fetch(`${base}/clients/${client._id}/files/${intent.file.id}/download-url`, {
            headers: auth(trainer),
        });
        assert.equal(response.status, 404);
    });

    await check('Folders in deleting state are hidden from list', async () => {
        const create = await fetch(`${base}/clients/${client._id}/folders`, {
            method: 'POST',
            headers: auth(trainer),
            body: JSON.stringify({ name: 'Deleting-soon' }),
        });
        const folder = (await create.json()).data.folder;
        await ClientFolder.updateOne({ _id: folder._id }, { $set: { deletionStatus: 'deleting' } });
        const list = await fetch(`${base}/clients/${client._id}/folders`, { headers: auth(trainer) });
        const folders = (await list.json()).data.folders;
        assert.ok(!folders.some((f) => String(f._id) === String(folder._id)));
    });
} catch (error) {
    await check('suite bootstrap', async () => { throw error; });
} finally {
    Object.assign(config.r2, originalR2Config);
    if (server) await new Promise((resolve) => server.close(resolve));
    if (mongoose.connection.readyState === 1) {
        await mongoose.connection.dropDatabase().catch(() => {});
        await mongoose.disconnect();
    }
}

const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);