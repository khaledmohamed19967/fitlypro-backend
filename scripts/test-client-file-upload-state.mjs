/**
 * Phase 1 Upload State Visibility & Pending Upload Safety (Testing DB, mocked R2).
 * node scripts/test-client-file-upload-state.mjs --target=testing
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
import { listClientFiles } from '../src/modules/client-files/client-file-list.service.js';
import r2Storage from '../src/integrations/cloudflare-r2/r2.storage.js';
import { ApiError } from '../src/utils/ApiError.js';

const TESTING_HOST = 'fitlyflow-testing.skptcvb.mongodb.net';
const suffix = crypto.randomUUID();
const testDatabaseName = `ffupstate-${suffix.replaceAll('-', '').slice(0, 16)}`;
const results = [];
const objectStore = new Map();
const originalR2Config = { ...config.r2 };
const original = {
    signStaging: r2Storage.generatePresignedStagingPutUrl,
    head: r2Storage.headObject,
    copy: r2Storage.copyObjectForPromotion,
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
            size: src?.size ?? 16,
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
    r2Storage.generatePresignedGetUrl = async ({ key, expiresIn = 300 }) => ({
        url: `https://mock.example/download/${encodeURIComponent(key)}`,
        expiresIn,
        expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
    });
};

const createIntent = async ({ name, mimeType = 'image/jpeg', size = 16 }) =>
    clientUploadService.createUploadIntent({
        trainerId: trainer._id,
        clientId: client._id,
        fileName: name,
        mimeType,
        size,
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
    ]);

    trainer = await User.create({
        firstName: 'State',
        lastName: 'Trainer',
        email: `state-trainer-${suffix}@example.com`,
        password: 'StateTestPass1',
        role: 'trainer',
    });
    client = await User.create({
        firstName: 'State',
        lastName: 'Client',
        email: `state-client-${suffix}@example.com`,
        password: 'StateTestPass1',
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

    await check('Uploaded, failed, intent_open, expired, confirming, and missing-expiry mappings', async () => {
        // 1. Uploaded image (keeps previewUrl + uploadState='uploaded')
        const upIntent = await createIntent({ name: '1-uploaded.jpg' });
        const upAttempt = await UploadAttempt.findOne({ file: upIntent.file.id });
        objectStore.set(upAttempt.stagingKey, {
            contentType: 'image/jpeg',
            size: 16,
            etag: '"up"',
            metadata: { 'upload-attempt-id': upAttempt.uploadAttemptId },
        });
        await clientUploadService.confirmUpload({
            trainerId: trainer._id,
            clientId: client._id,
            fileId: upIntent.file.id,
        });

        // 2. Failed image (listed when status='failed')
        const failedIntent = await createIntent({ name: '2-failed.jpg' });
        await ClientFile.updateOne({ _id: failedIntent.file.id }, { $set: { status: 'failed' } });

        // 3. Open intent (future uploadExpiresAt)
        const openIntent = await createIntent({ name: '3-open.jpg' });

        // 4. Expired intent (past uploadExpiresAt, no active claim/promotion)
        const expiredIntent = await createIntent({ name: '4-expired.jpg' });
        await ClientFile.updateOne(
            { _id: expiredIntent.file.id },
            { $set: { uploadExpiresAt: new Date(Date.now() - 120_000) } }
        );

        // 5. Expired intent with unresolved PromotionOperation -> confirming takes precedence
        const promoExpiredIntent = await createIntent({ name: '5-confirming-promo.jpg' });
        const promoAttempt = await UploadAttempt.findOne({ file: promoExpiredIntent.file.id });
        await ClientFile.updateOne(
            { _id: promoExpiredIntent.file.id },
            { $set: { uploadExpiresAt: new Date(Date.now() - 120_000) } }
        );
        const promoOpId = crypto.randomUUID();
        await PromotionOperation.create({
            promotionOperationId: promoOpId,
            uploadAttempt: promoAttempt._id,
            uploadAttemptId: promoAttempt.uploadAttemptId,
            file: promoExpiredIntent.file.id,
            trainer: trainer._id,
            client: client._id,
            folder: null,
            sourceKey: promoAttempt.stagingKey,
            sourceEtag: '"src"',
            destinationKey: `client-files/${trainer._id}/${client._id}/${promoExpiredIntent.file.id}/${promoOpId}`,
            expectedMetadata: {
                objectType: 'promoted-file',
                uploadAttemptId: promoAttempt.uploadAttemptId,
                promotionOperationId: promoOpId,
                fileId: String(promoExpiredIntent.file.id),
            },
            expectedContentType: 'image/jpeg',
            expectedContentLength: 16,
            state: 'outcome_unknown',
            active: true,
        });

        // 6. Expired intent with active UploadAttempt claim -> confirming
        const claimExpiredIntent = await createIntent({ name: '6-confirming-claim.jpg' });
        await ClientFile.updateOne(
            { _id: claimExpiredIntent.file.id },
            { $set: { uploadExpiresAt: new Date(Date.now() - 120_000) } }
        );
        await UploadAttempt.updateOne(
            { file: claimExpiredIntent.file.id },
            { $set: { claimToken: crypto.randomUUID(), claimUntil: new Date(Date.now() + 60_000) } }
        );

        // 7. Missing expiration handled conservatively (no UploadAttempt, uploadExpiresAt=null -> intent_open)
        const missingExpiryFile = await ClientFile.create({
            trainer: trainer._id,
            client: client._id,
            folder: null,
            name: '7-missing-expiry.jpg',
            originalName: '7-missing-expiry.jpg',
            storageKey: null,
            mimeType: 'image/jpeg',
            size: 16,
            category: 'image',
            status: 'pending',
            uploadExpiresAt: null,
        });

        // Verify bounded batch queries, zero HeadObject calls, zero DB writes during listing
        let headCalls = 0;
        const origHead = r2Storage.headObject;
        r2Storage.headObject = async (args) => {
            headCalls += 1;
            return origHead(args);
        };

        let promoFindCalls = 0;
        let attemptFindCalls = 0;
        const origPromoFind = PromotionOperation.find;
        const origAttemptFind = UploadAttempt.find;
        PromotionOperation.find = function spyPromoFind(...args) {
            promoFindCalls += 1;
            return origPromoFind.apply(this, args);
        };
        UploadAttempt.find = function spyAttemptFind(...args) {
            attemptFindCalls += 1;
            return origAttemptFind.apply(this, args);
        };

        const beforeDocs = await ClientFile.find({ trainer: trainer._id, client: client._id })
            .select('_id status updatedAt')
            .lean();
        const updatedBefore = new Map(beforeDocs.map((d) => [String(d._id), `${d.status}:${d.updatedAt.toISOString()}`]));

        let httpRes;
        try {
            httpRes = await fetch(`${base}/clients/${client._id}/files?limit=20`, { headers: authHeaders });
            assert.equal(httpRes.status, 200);
        } finally {
            r2Storage.headObject = origHead;
            PromotionOperation.find = origPromoFind;
            UploadAttempt.find = origAttemptFind;
        }

        assert.equal(headCalls, 0);
        assert.equal(promoFindCalls, 1, 'PromotionOperation must be queried once as a bounded batch, not N+1');
        assert.equal(attemptFindCalls, 1, 'UploadAttempt must be queried once as a bounded batch, not N+1');

        const afterDocs = await ClientFile.find({ trainer: trainer._id, client: client._id })
            .select('_id status updatedAt')
            .lean();
        for (const doc of afterDocs) {
            assert.equal(
                `${doc.status}:${doc.updatedAt.toISOString()}`,
                updatedBefore.get(String(doc._id)),
                'Listing GET must never mutate ClientFile records'
            );
        }

        const json = (await httpRes.json()).data;
        const byId = new Map(json.files.map((f) => [f.id, f]));

        assert.equal(byId.get(upIntent.file.id).status, 'uploaded');
        assert.equal(byId.get(upIntent.file.id).uploadState, 'uploaded');
        assert.ok(byId.get(upIntent.file.id).previewUrl.includes('mock.example/download'));
        assert.ok(byId.get(upIntent.file.id).previewUrlExpiresAt);

        assert.equal(byId.has(failedIntent.file.id), true, 'Default listing must include failed files');
        assert.equal(byId.get(failedIntent.file.id).status, 'failed');
        assert.equal(byId.get(failedIntent.file.id).uploadState, 'failed');
        assert.equal(byId.get(failedIntent.file.id).previewUrl, null);
        assert.equal(byId.get(failedIntent.file.id).previewUrlExpiresAt, null);

        // Preserve deterministic sorting (name ascending, then _id) across default mixed statuses
        assert.deepEqual(
            json.files.map((f) => f.name),
            [...json.files.map((f) => f.name)].sort((a, b) => a.localeCompare(b))
        );
        assert.equal(json.pagination.total, 7);

        assert.equal(byId.get(openIntent.file.id).status, 'pending');
        assert.equal(byId.get(openIntent.file.id).uploadState, 'intent_open');
        assert.equal(byId.get(openIntent.file.id).previewUrl, null);

        assert.equal(byId.get(expiredIntent.file.id).status, 'pending');
        assert.equal(byId.get(expiredIntent.file.id).uploadState, 'expired');
        assert.equal(byId.get(expiredIntent.file.id).previewUrl, null);

        assert.equal(byId.get(promoExpiredIntent.file.id).status, 'pending');
        assert.equal(byId.get(promoExpiredIntent.file.id).uploadState, 'confirming');
        assert.equal(byId.get(promoExpiredIntent.file.id).previewUrl, null);

        assert.equal(byId.get(claimExpiredIntent.file.id).status, 'pending');
        assert.equal(byId.get(claimExpiredIntent.file.id).uploadState, 'confirming');
        assert.equal(byId.get(claimExpiredIntent.file.id).previewUrl, null);

        assert.equal(byId.get(String(missingExpiryFile._id)).status, 'pending');
        assert.equal(byId.get(String(missingExpiryFile._id)).uploadState, 'intent_open');

        // Ensure no internal tokens/keys leak in listing response
        const serialized = JSON.stringify(json);
        assert.equal(serialized.includes('storageKey'), false);
        assert.equal(serialized.includes('claimToken'), false);
        assert.equal(serialized.includes('client-file-staging/'), false);

        // Verify explicit status filters preserve single-status scoping
        const failedList = await listClientFiles({
            trainerId: trainer._id,
            clientId: client._id,
            status: 'failed',
        });
        assert.equal(failedList.files.length, 1);
        assert.equal(failedList.pagination.total, 1);
        assert.equal(failedList.files[0].id, failedIntent.file.id);
        assert.equal(failedList.files[0].uploadState, 'failed');

        const uploadedList = await listClientFiles({
            trainerId: trainer._id,
            clientId: client._id,
            status: 'uploaded',
        });
        assert.equal(uploadedList.files.length, 1);
        assert.equal(uploadedList.files[0].id, upIntent.file.id);

        const pendingList = await listClientFiles({
            trainerId: trainer._id,
            clientId: client._id,
            status: 'pending',
        });
        assert.equal(pendingList.files.length, 5);
        assert.equal(pendingList.pagination.total, 5);
        assert.ok(pendingList.files.every((f) => f.status === 'pending'));
    });

    await check('Hardened assertPendingNameAvailable blocks unsafe replacement and permits safe replacement', async () => {
        // A. Active UploadAttempt claim blocks replacement
        const claimed = await createIntent({ name: 'replace-claimed.txt', mimeType: 'text/plain', size: 4 });
        await ClientFile.updateOne(
            { _id: claimed.file.id },
            { $set: { uploadExpiresAt: new Date(Date.now() - 60_000) } }
        );
        await UploadAttempt.updateOne(
            { file: claimed.file.id },
            {
                $set: {
                    expiresAt: new Date(Date.now() - 60_000),
                    claimToken: crypto.randomUUID(),
                    claimUntil: new Date(Date.now() + 60_000),
                },
            }
        );
        await expectStatus(
            createIntent({ name: 'replace-claimed.txt', mimeType: 'text/plain', size: 4 }),
            409
        );
        assert.equal((await ClientFile.findById(claimed.file.id)).status, 'pending');

        // B. Unresolved PromotionOperation blocks replacement
        const promoBlocked = await createIntent({ name: 'replace-promo.txt', mimeType: 'text/plain', size: 4 });
        const promoAttempt = await UploadAttempt.findOne({ file: promoBlocked.file.id });
        await ClientFile.updateOne(
            { _id: promoBlocked.file.id },
            { $set: { uploadExpiresAt: new Date(Date.now() - 60_000) } }
        );
        await UploadAttempt.updateOne(
            { _id: promoAttempt._id },
            { $set: { expiresAt: new Date(Date.now() - 60_000) } }
        );
        const opId = crypto.randomUUID();
        await PromotionOperation.create({
            promotionOperationId: opId,
            uploadAttempt: promoAttempt._id,
            uploadAttemptId: promoAttempt.uploadAttemptId,
            file: promoBlocked.file.id,
            trainer: trainer._id,
            client: client._id,
            folder: null,
            sourceKey: promoAttempt.stagingKey,
            sourceEtag: '"src"',
            destinationKey: `client-files/${trainer._id}/${client._id}/${promoBlocked.file.id}/${opId}`,
            expectedMetadata: {
                objectType: 'promoted-file',
                uploadAttemptId: promoAttempt.uploadAttemptId,
                promotionOperationId: opId,
                fileId: String(promoBlocked.file.id),
            },
            expectedContentType: 'text/plain',
            expectedContentLength: 4,
            state: 'outcome_unknown',
            active: true,
        });
        await expectStatus(
            createIntent({ name: 'replace-promo.txt', mimeType: 'text/plain', size: 4 }),
            409
        );
        assert.equal((await ClientFile.findById(promoBlocked.file.id)).status, 'pending');

        // C. Active DeletionOperation blocks replacement
        const delBlocked = await createIntent({ name: 'replace-deleting.txt', mimeType: 'text/plain', size: 4 });
        await ClientFile.updateOne(
            { _id: delBlocked.file.id },
            { $set: { uploadExpiresAt: new Date(Date.now() - 60_000) } }
        );
        await UploadAttempt.updateOne(
            { file: delBlocked.file.id },
            { $set: { expiresAt: new Date(Date.now() - 60_000) } }
        );
        const delOp = await DeletionOperation.create({
            deletionOperationId: crypto.randomUUID(),
            trainer: trainer._id,
            client: client._id,
            scopeType: 'file',
            rootFile: delBlocked.file.id,
            state: 'fencing',
            active: true,
            startedAt: new Date(),
        });
        await expectStatus(
            createIntent({ name: 'replace-deleting.txt', mimeType: 'text/plain', size: 4 }),
            409
        );
        assert.equal((await ClientFile.findById(delBlocked.file.id)).status, 'pending');
        await DeletionOperation.deleteOne({ _id: delOp._id });

        // D. Safe expired replacement still succeeds when no conflicting operation exists
        const replaceable = await createIntent({ name: 'replace-safe.txt', mimeType: 'text/plain', size: 4 });
        await ClientFile.updateOne(
            { _id: replaceable.file.id },
            { $set: { uploadExpiresAt: new Date(Date.now() - 60_000) } }
        );
        const replacement = await createIntent({ name: 'replace-safe.txt', mimeType: 'text/plain', size: 4 });
        assert.notEqual(replacement.file.id, replaceable.file.id);
        assert.equal((await ClientFile.findById(replaceable.file.id)).status, 'failed');
        assert.equal((await ClientFile.findById(replacement.file.id)).status, 'pending');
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
