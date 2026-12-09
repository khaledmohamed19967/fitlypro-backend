/**
 * Unit + HTTP contract tests for Client Files listing preview URLs (mocked R2, no DB writes).
 * node scripts/test-client-file-listing-previews.mjs
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import config from '../src/config/index.js';
import app from '../src/app.js';
import User from '../src/modules/users/user.model.js';
import ClientFile from '../src/modules/client-files/client-file.model.js';
import ClientFolder from '../src/modules/client-files/client-folder.model.js';
import DeletionOperation from '../src/modules/client-files/deletion-operation.model.js';
import PromotionOperation from '../src/modules/client-files/promotion-operation.model.js';
import UploadAttempt from '../src/modules/client-files/upload-attempt.model.js';
import { listClientFiles } from '../src/modules/client-files/client-file-list.service.js';
import {
    toPublicClientFile,
    toPublicClientFileListItem,
} from '../src/modules/client-files/client-file.presenter.js';
import { createFileDownloadUrl } from '../src/modules/client-files/client-file-download.service.js';
import clientUploadService from '../src/modules/client-files/client-upload.service.js';
import r2Storage from '../src/integrations/cloudflare-r2/r2.storage.js';
import { ApiError } from '../src/utils/ApiError.js';

const results = [];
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

const trainerId = new mongoose.Types.ObjectId().toString();
const otherTrainerId = new mongoose.Types.ObjectId().toString();
const clientId = new mongoose.Types.ObjectId().toString();
const otherClientId = new mongoose.Types.ObjectId().toString();

const makeFileDoc = ({
    id = new mongoose.Types.ObjectId(),
    name = 'photo.jpg',
    mimeType = 'image/jpeg',
    category = 'image',
    status = 'uploaded',
    folder = null,
    storageKey = `client-files/${trainerId}/${clientId}/${id}/${crypto.randomUUID()}`,
    size = 1024,
    uploadExpiresAt = null,
} = {}) => ({
    _id: id,
    trainer: trainerId,
    client: clientId,
    folder,
    name,
    originalName: name,
    mimeType,
    size,
    category,
    status,
    storageKey,
    uploadExpiresAt,
    createdAt: new Date('2026-12-01T00:00:00.000Z'),
    updatedAt: new Date('2026-12-01T00:05:00.000Z'),
});

const originalUserFindById = User.findById;
const originalUserFindOne = User.findOne;
const originalClientFileFind = ClientFile.find;
const originalClientFileFindOne = ClientFile.findOne;
const originalClientFileCountDocuments = ClientFile.countDocuments;
const originalClientFolderFindOne = ClientFolder.findOne;
const originalDeletionOperationFind = DeletionOperation.find;
const originalDeletionOperationExists = DeletionOperation.exists;
const originalPromotionOperationFind = PromotionOperation.find;
const originalUploadAttemptFind = UploadAttempt.find;
const originalHeadObject = r2Storage.headObject;
const originalGeneratePresignedGetUrl = r2Storage.generatePresignedGetUrl;
const originalR2Config = { ...config.r2 };
const originalUploadExpiresIn = config.clientFiles.uploadUrlExpiresIn;

const mockConfiguredR2 = () => {
    Object.assign(config.r2, {
        accountId: '1234567890abcdef1234567890abcdef',
        accessKeyId: 'test-access-key',
        secretAccessKey: 'test-secret-key',
        bucketName: 'private-test-bucket',
        endpoint: null,
        region: 'auto',
    });
};

const makeMockFileQuery = (allRows, tracker = {}) => {
    let sortArg = null;
    let skipCount = 0;
    let limitCount = allRows.length;
    const chain = {
        sort(arg) {
            sortArg = arg;
            tracker.sort = arg;
            return chain;
        },
        skip(n) {
            skipCount = n;
            tracker.skip = n;
            return chain;
        },
        limit(n) {
            limitCount = n;
            tracker.limit = n;
            return chain;
        },
        then(resolve, reject) {
            const sorted = [...allRows].sort((a, b) => {
                if (sortArg?.name === 1) {
                    const cmp = a.name.localeCompare(b.name);
                    if (cmp !== 0) return cmp;
                }
                return String(a._id).localeCompare(String(b._id));
            });
            const paged = sorted.slice(skipCount, skipCount + limitCount);
            return Promise.resolve(paged).then(resolve, reject);
        },
    };
    return chain;
};

let server;

try {
    mockConfiguredR2();

    User.findById = async (id) => {
        if (String(id) === trainerId) {
            return { _id: trainerId, id: trainerId, role: 'trainer', isActive: true };
        }
        return null;
    };
    User.findOne = async (query) => {
        if (String(query?._id) === clientId && query?.role === 'client') {
            return { _id: clientId, role: 'client', trainer: trainerId, isActive: true };
        }
        return null;
    };
    ClientFolder.findOne = async () => null;
    DeletionOperation.find = () => ({
        select() {
            return {
                lean: async () => [],
            };
        },
    });
    DeletionOperation.exists = async () => null;
    PromotionOperation.find = () => ({
        select() {
            return {
                lean: async () => [],
            };
        },
    });
    UploadAttempt.find = () => ({
        select() {
            return {
                sort() {
                    return {
                        lean: async () => [],
                    };
                },
            };
        },
    });

    let headCalls = 0;
    r2Storage.headObject = async () => {
        headCalls += 1;
        throw new Error('HeadObject must not be called during listing');
    };

    const makeMockGetSigner = (signedKeys = [], opts = {}) => async ({ key, expiresIn }) => {
        signedKeys.push({ key, expiresIn });
        if (opts.delayMs) {
            await new Promise((r) => setTimeout(r, opts.delayMs));
        }
        return {
            url: `https://signed.mock.example/${encodeURIComponent(key)}?X-Amz-Expires=${expiresIn}`,
            expiresIn,
            expiresAt: '2026-12-08T01:05:00.000Z',
        };
    };

    await check('1-3. Uploaded JPEG, PNG, and WebP images receive previewUrl and previewUrlExpiresAt', async () => {
        const jpeg = makeFileDoc({ name: 'a.jpg', mimeType: 'image/jpeg', category: 'image', status: 'uploaded' });
        const png = makeFileDoc({ name: 'b.png', mimeType: 'image/png', category: 'image', status: 'uploaded' });
        const webp = makeFileDoc({ name: 'c.webp', mimeType: 'image/webp', category: 'image', status: 'uploaded' });
        ClientFile.find = () => makeMockFileQuery([jpeg, png, webp]);
        ClientFile.countDocuments = async () => 3;

        const signedKeys = [];
        r2Storage.generatePresignedGetUrl = makeMockGetSigner(signedKeys);

        const res = await listClientFiles({ trainerId, clientId });
        assert.equal(res.files.length, 3);
        for (const item of res.files) {
            assert.equal(typeof item.previewUrl, 'string');
            assert.ok(item.previewUrl.startsWith('https://signed.mock.example/'));
            assert.equal(item.previewUrlExpiresAt, '2026-12-08T01:05:00.000Z');
        }
        assert.equal(signedKeys.length, 3);
        assert.ok(signedKeys.every((call) => call.expiresIn === config.clientFiles.uploadUrlExpiresIn));
    });

    await check('4-7. Pending/failed images, PDFs, and Office/document files receive null preview fields', async () => {
        const pendingImg = makeFileDoc({
            name: '1-pending.jpg',
            mimeType: 'image/jpeg',
            category: 'image',
            status: 'pending',
            // Even with a legacy storageKey, pending must not be signed
            storageKey: `client-files/${trainerId}/${clientId}/legacy-pending`,
        });
        const failedImg = makeFileDoc({
            name: '2-failed.png',
            mimeType: 'image/png',
            category: 'image',
            status: 'failed',
            storageKey: `client-files/${trainerId}/${clientId}/failed-key`,
        });
        const pdfDoc = makeFileDoc({
            name: '3-plan.pdf',
            mimeType: 'application/pdf',
            category: 'pdf',
            status: 'uploaded',
        });
        const officeDoc = makeFileDoc({
            name: '4-notes.docx',
            mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            category: 'document',
            status: 'uploaded',
        });

        ClientFile.find = () => makeMockFileQuery([pendingImg, failedImg, pdfDoc, officeDoc]);
        ClientFile.countDocuments = async () => 4;

        const signedKeys = [];
        r2Storage.generatePresignedGetUrl = makeMockGetSigner(signedKeys);

        const res = await listClientFiles({ trainerId, clientId, status: undefined });
        assert.equal(res.files.length, 4);
        assert.equal(signedKeys.length, 0);
        for (const item of res.files) {
            assert.equal(Object.hasOwn(item, 'previewUrl'), true);
            assert.equal(Object.hasOwn(item, 'previewUrlExpiresAt'), true);
            assert.equal(item.previewUrl, null);
            assert.equal(item.previewUrlExpiresAt, null);
        }
    });

    await check('8-10. Missing storageKey, staging key, and cross-tenant keys receive null and are never signed', async () => {
        const missingKey = makeFileDoc({
            name: '1-missing.jpg',
            storageKey: null,
        });
        const stagingKey = makeFileDoc({
            name: '2-staging.jpg',
            storageKey: `client-file-staging/${trainerId}/${clientId}/${crypto.randomUUID()}`,
        });
        const otherTrainerKey = makeFileDoc({
            name: '3-other-trainer.jpg',
            storageKey: `client-files/${otherTrainerId}/${clientId}/${crypto.randomUUID()}`,
        });
        const otherClientKey = makeFileDoc({
            name: '4-other-client.jpg',
            storageKey: `client-files/${trainerId}/${otherClientId}/${crypto.randomUUID()}`,
        });
        const traversalKey = makeFileDoc({
            name: '5-traversal.jpg',
            storageKey: `client-files/${trainerId}/${clientId}/../secret.jpg`,
        });
        const validImg = makeFileDoc({ name: '6-valid.jpg' });

        ClientFile.find = () =>
            makeMockFileQuery([missingKey, stagingKey, otherTrainerKey, otherClientKey, traversalKey, validImg]);
        ClientFile.countDocuments = async () => 6;

        const signedKeys = [];
        r2Storage.generatePresignedGetUrl = makeMockGetSigner(signedKeys);

        const res = await listClientFiles({ trainerId, clientId });
        assert.equal(signedKeys.length, 1);
        assert.equal(signedKeys[0].key, validImg.storageKey);

        for (let i = 0; i < 5; i += 1) {
            assert.equal(res.files[i].previewUrl, null);
            assert.equal(res.files[i].previewUrlExpiresAt, null);
        }
        assert.ok(res.files[5].previewUrl);
        assert.ok(res.files[5].previewUrlExpiresAt);
    });

    await check('11. Unconfigured R2 returns listing with null preview fields and zero signing calls', async () => {
        const img = makeFileDoc({ name: 'photo.jpg' });
        ClientFile.find = () => makeMockFileQuery([img]);
        ClientFile.countDocuments = async () => 1;

        Object.assign(config.r2, { accessKeyId: null, secretAccessKey: null });
        let signCalls = 0;
        r2Storage.generatePresignedGetUrl = async () => {
            signCalls += 1;
            return { url: 'https://should-not-happen.invalid', expiresAt: '2026-12-08T01:05:00.000Z' };
        };

        const res = await listClientFiles({ trainerId, clientId });
        assert.equal(signCalls, 0);
        assert.equal(res.files.length, 1);
        assert.equal(res.files[0].previewUrl, null);
        assert.equal(res.files[0].previewUrlExpiresAt, null);

        mockConfiguredR2();
    });

    await check('12. One signing failure degrades only that item and logs only sanitized metadata', async () => {
        const imgA = makeFileDoc({ name: 'a.jpg' });
        const imgB = makeFileDoc({ name: 'b.jpg' });
        const imgC = makeFileDoc({ name: 'c.jpg' });
        ClientFile.find = () => makeMockFileQuery([imgA, imgB, imgC]);
        ClientFile.countDocuments = async () => 3;

        r2Storage.generatePresignedGetUrl = async ({ key, expiresIn }) => {
            if (key === imgB.storageKey) {
                const err = new ApiError(502, `R2 presigning failed for ${key} https://secret.url?X-Amz-Credential=AKIASECRET`);
                err.r2Operation = 'presigning';
                err.r2Outcome = 'failed';
                throw err;
            }
            return {
                url: `https://signed.mock.example/${encodeURIComponent(key)}`,
                expiresIn,
                expiresAt: '2026-12-08T01:05:00.000Z',
            };
        };

        const originalConsoleError = console.error;
        const loggedCalls = [];
        console.error = (...args) => {
            loggedCalls.push(args);
        };

        let res;
        try {
            res = await listClientFiles({ trainerId, clientId });
        } finally {
            console.error = originalConsoleError;
        }

        assert.equal(res.files.length, 3);
        assert.ok(res.files[0].previewUrl);
        assert.equal(res.files[1].previewUrl, null);
        assert.equal(res.files[1].previewUrlExpiresAt, null);
        assert.ok(res.files[2].previewUrl);

        assert.equal(loggedCalls.length, 1);
        const serializedLog = JSON.stringify(loggedCalls[0]);
        assert.equal(serializedLog.includes(String(imgB._id)), true);
        assert.equal(serializedLog.includes(imgB.storageKey), false);
        assert.equal(serializedLog.includes('secret.url'), false);
        assert.equal(serializedLog.includes('AKIASECRET'), false);
        assert.equal(serializedLog.includes('test-secret-key'), false);
    });

    await check('13 & 17. Signing runs strictly after pagination and preserves sort + pagination shape', async () => {
        const allRows = Array.from({ length: 25 }, (_, idx) =>
            makeFileDoc({
                name: `img-${String(idx).padStart(2, '0')}.jpg`,
                mimeType: 'image/jpeg',
                category: 'image',
                status: 'uploaded',
            })
        );
        const queryTracker = {};
        ClientFile.find = () => makeMockFileQuery(allRows, queryTracker);
        ClientFile.countDocuments = async () => allRows.length;

        const signedKeys = [];
        r2Storage.generatePresignedGetUrl = makeMockGetSigner(signedKeys);

        const res = await listClientFiles({ trainerId, clientId, page: 2, limit: 5 });
        assert.deepEqual(queryTracker.sort, { name: 1, _id: 1 });
        assert.equal(queryTracker.skip, 5);
        assert.equal(queryTracker.limit, 5);
        assert.equal(res.files.length, 5);
        assert.equal(signedKeys.length, 5);
        assert.deepEqual(
            res.files.map((f) => f.name),
            ['img-05.jpg', 'img-06.jpg', 'img-07.jpg', 'img-08.jpg', 'img-09.jpg']
        );
        assert.deepEqual(res.pagination, {
            page: 2,
            limit: 5,
            total: 25,
            pages: 5,
        });
    });

    await check('14. Bounded signing concurrency never exceeds 20 across 55 images', async () => {
        const manyImages = Array.from({ length: 55 }, (_, idx) =>
            makeFileDoc({
                name: `batch-${String(idx).padStart(2, '0')}.png`,
                mimeType: 'image/png',
                category: 'image',
                status: 'uploaded',
            })
        );
        ClientFile.find = () => makeMockFileQuery(manyImages);
        ClientFile.countDocuments = async () => manyImages.length;

        let inFlight = 0;
        let maxInFlight = 0;
        let completed = 0;
        r2Storage.generatePresignedGetUrl = async ({ key, expiresIn }) => {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise((r) => setTimeout(r, 10));
            inFlight -= 1;
            completed += 1;
            return {
                url: `https://signed.mock.example/${encodeURIComponent(key)}`,
                expiresIn,
                expiresAt: '2026-12-08T01:05:00.000Z',
            };
        };

        const res = await listClientFiles({ trainerId, clientId, limit: 100 });
        assert.equal(completed, 55);
        assert.equal(res.files.length, 55);
        assert.ok(maxInFlight > 1, 'Signing should run concurrently');
        assert.ok(maxInFlight <= 20, `Expected max concurrency <= 20, got ${maxInFlight}`);
    });

    await check('15 & 16. Zero HeadObject calls during listing and storageKey privacy preserved', async () => {
        headCalls = 0;
        const img = makeFileDoc({ name: 'private.jpg' });
        ClientFile.find = () => makeMockFileQuery([img]);
        ClientFile.countDocuments = async () => 1;
        r2Storage.generatePresignedGetUrl = makeMockGetSigner([]);

        const res = await listClientFiles({ trainerId, clientId });
        assert.equal(headCalls, 0);
        assert.equal(Object.hasOwn(res.files[0], 'storageKey'), false);
        assert.equal(Object.hasOwn(res.files[0], 'uploadAttemptId'), false);
        assert.equal(Object.hasOwn(res.files[0], 'promotionOperationId'), false);
        assert.equal(Object.hasOwn(toPublicClientFileListItem(img), 'storageKey'), false);
    });

    await check('18. Upload-intent / confirmation presenter (toPublicClientFile) and confirmUpload contract unchanged', async () => {
        const uploadedImg = makeFileDoc({ name: 'confirm.jpg', status: 'uploaded' });
        const publicFile = toPublicClientFile(uploadedImg);
        assert.equal(Object.hasOwn(publicFile, 'previewUrl'), false);
        assert.equal(Object.hasOwn(publicFile, 'previewUrlExpiresAt'), false);
        assert.equal(Object.hasOwn(publicFile, 'storageKey'), false);

        ClientFile.findOne = async () => uploadedImg;
        const confirmRes = await clientUploadService.confirmUpload({
            trainerId,
            clientId,
            fileId: String(uploadedImg._id),
        });
        assert.equal(confirmRes.alreadyConfirmed, true);
        assert.equal(Object.hasOwn(confirmRes.file, 'previewUrl'), false);
        assert.equal(Object.hasOwn(confirmRes.file, 'previewUrlExpiresAt'), false);
    });

    await check('19. Existing download-url service behavior remains unchanged (HeadObject + signed URL)', async () => {
        const uploadedDoc = makeFileDoc({
            name: 'plan.pdf',
            mimeType: 'application/pdf',
            category: 'pdf',
            status: 'uploaded',
        });
        ClientFile.findOne = async () => uploadedDoc;

        let dlHeadCalls = 0;
        r2Storage.headObject = async ({ key }) => {
            dlHeadCalls += 1;
            return { key, metadata: { 'object-type': 'promoted-file' } };
        };
        r2Storage.generatePresignedGetUrl = async ({ key, expiresIn }) => ({
            url: `https://download.mock.example/${encodeURIComponent(key)}`,
            expiresIn,
            expiresAt: '2026-12-08T01:05:00.000Z',
        });

        const dl = await createFileDownloadUrl({
            trainerId,
            clientId,
            fileId: String(uploadedDoc._id),
        });
        assert.equal(dlHeadCalls, 1);
        assert.equal(dl.fileId, String(uploadedDoc._id));
        assert.equal(dl.expiresIn, config.clientFiles.uploadUrlExpiresIn);
        assert.ok(dl.downloadUrl.startsWith('https://download.mock.example/'));
    });

    await check('20. HTTP GET /clients/:clientId/files returns Cache-Control: private, no-store and preview fields', async () => {
        headCalls = 0;
        r2Storage.headObject = async () => {
            headCalls += 1;
            throw new Error('HeadObject must not be called during HTTP listing');
        };
        r2Storage.generatePresignedGetUrl = makeMockGetSigner([]);

        const img = makeFileDoc({ name: 'http-image.webp', mimeType: 'image/webp', category: 'image', status: 'uploaded' });
        const doc = makeFileDoc({ name: 'http-notes.txt', mimeType: 'text/plain', category: 'document', status: 'uploaded' });
        ClientFile.find = () => makeMockFileQuery([img, doc]);
        ClientFile.countDocuments = async () => 2;

        server = app.listen(0, '127.0.0.1');
        await new Promise((resolve, reject) => {
            server.once('listening', resolve);
            server.once('error', reject);
        });

        const token = jwt.sign({ id: trainerId }, config.jwt.secret, { expiresIn: '5m' });
        const response = await fetch(
            `http://127.0.0.1:${server.address().port}${config.api.prefix}/client-files/clients/${clientId}/files`,
            { headers: { Authorization: `Bearer ${token}`, Connection: 'close' } }
        );
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('cache-control'), 'private, no-store');
        assert.equal(headCalls, 0);

        const json = await response.json();
        assert.equal(json.data.files.length, 2);
        assert.ok(json.data.files[0].previewUrl.startsWith('https://signed.mock.example/'));
        assert.equal(json.data.files[0].previewUrlExpiresAt, '2026-12-08T01:05:00.000Z');
        assert.equal(json.data.files[1].previewUrl, null);
        assert.equal(json.data.files[1].previewUrlExpiresAt, null);
    });
} finally {
    if (server) {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
    }
    User.findById = originalUserFindById;
    User.findOne = originalUserFindOne;
    ClientFile.find = originalClientFileFind;
    ClientFile.findOne = originalClientFileFindOne;
    ClientFile.countDocuments = originalClientFileCountDocuments;
    ClientFolder.findOne = originalClientFolderFindOne;
    DeletionOperation.find = originalDeletionOperationFind;
    DeletionOperation.exists = originalDeletionOperationExists;
    PromotionOperation.find = originalPromotionOperationFind;
    UploadAttempt.find = originalUploadAttemptFind;
    r2Storage.headObject = originalHeadObject;
    r2Storage.generatePresignedGetUrl = originalGeneratePresignedGetUrl;
    Object.assign(config.r2, originalR2Config);
    config.clientFiles.uploadUrlExpiresIn = originalUploadExpiresIn;
}

const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exitCode = failed ? 1 : 0;
