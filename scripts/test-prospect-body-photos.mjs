/**
 * Prospect Body Photos -> Client Files promotion tests (Testing DB, mocked R2).
 * node scripts/test-prospect-body-photos.mjs --target=testing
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
import ClientProspectInvitation from '../src/modules/client-prospect-invitations/client-prospect-invitation.model.js';
import ClientRegistrationRequest from '../src/modules/client-registration-requests/client-registration-request.model.js';
import ProspectBodyPhotoUpload from '../src/modules/prospect-body-photos/prospect-body-photo-upload.model.js';
import AvatarUpload from '../src/modules/avatars/avatar-upload.model.js';
import DeletionOperation from '../src/modules/client-files/deletion-operation.model.js';
import DeletionOperationItem from '../src/modules/client-files/deletion-operation-item.model.js';
import HealthReferenceOption from '../src/modules/health-reference/health-reference.model.js';
import r2Storage from '../src/integrations/cloudflare-r2/r2.storage.js';
import { ApiError } from '../src/utils/ApiError.js';
import { BODY_PHOTO_MAX_SIZE_BYTES } from '../src/modules/prospect-body-photos/prospect-body-photo.constants.js';

const TESTING_HOST = 'fitlyflow-testing.skptcvb.mongodb.net';
const suffix = crypto.randomUUID();
const testDatabaseName = `ffbody-${suffix.replaceAll('-', '').slice(0, 14)}`;
const results = [];
const objectStore = new Map();
const originalR2Config = { ...config.r2 };
const originalR2 = {
    generatePresignedBodyPhotoPutUrl: r2Storage.generatePresignedBodyPhotoPutUrl,
    headObject: r2Storage.headObject,
    getObjectBytes: r2Storage.getObjectBytes,
    copyBodyPhotoForPromotion: r2Storage.copyBodyPhotoForPromotion,
    deleteObject: r2Storage.deleteObject,
    putDeletionTombstone: r2Storage.putDeletionTombstone,
    generatePresignedGetUrl: r2Storage.generatePresignedGetUrl,
};

const VALID_JPEG_BYTES = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46,
    0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
]);
const VALID_PNG_BYTES = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const INVALID_IMAGE_BYTES = Buffer.from('not-an-image-payload');

let server;
let apiBase;
let trainerA;
let trainerB;
let testDatabaseCreated = false;
let copyCalls = 0;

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

const installDefaultMocks = () => {
    Object.assign(config.r2, {
        accountId: '1234567890abcdef1234567890abcdef',
        accessKeyId: 'mock-access-key',
        secretAccessKey: 'mock-secret-key',
        bucketName: 'mock-private-bucket',
        endpoint: null,
        region: 'auto',
    });

    r2Storage.generatePresignedBodyPhotoPutUrl = async ({
        key,
        uploadId,
        contentType,
        expiresIn = 300,
    }) => ({
        url: `https://mock-r2.example/put/${encodeURIComponent(key)}?uploadId=${uploadId}`,
        expiresIn,
        expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
        headers: {
            'Content-Type': contentType,
            'If-None-Match': '*',
            'x-amz-meta-upload-attempt-id': uploadId,
        },
    });

    r2Storage.headObject = async ({ key }) => {
        const entry = objectStore.get(key);
        if (!entry) {
            throw new ApiError(404, 'R2 object not found');
        }
        return {
            key,
            contentType: entry.contentType,
            contentLength: entry.size,
            etag: entry.etag,
            metadata: entry.metadata ?? {},
        };
    };

    r2Storage.getObjectBytes = async ({ key, start = 0, end = 15 }) => {
        const entry = objectStore.get(key);
        if (!entry) {
            throw new ApiError(404, 'R2 object not found');
        }
        return entry.bytes.subarray(start, end + 1);
    };

    r2Storage.copyBodyPhotoForPromotion = async ({
        sourceKey,
        destinationKey,
        sourceEtag,
        uploadId,
        promotionOperationId,
        fileId,
        photoType,
        contentType,
    }) => {
        copyCalls += 1;
        const src = objectStore.get(sourceKey);
        if (!src) {
            throw new ApiError(404, 'R2 object not found');
        }
        if (src.etag !== sourceEtag) {
            const err = new ApiError(409, 'Precondition failed');
            err.r2Outcome = 'precondition_failed';
            throw err;
        }
        if (objectStore.has(destinationKey)) {
            const err = new ApiError(409, 'Destination exists');
            err.r2Outcome = 'precondition_failed';
            throw err;
        }
        objectStore.set(destinationKey, {
            contentType,
            size: src.size,
            bytes: src.bytes,
            etag: `"promoted-${promotionOperationId.slice(0, 8)}"`,
            metadata: {
                'object-type': 'promoted-file',
                'prospect-body-photo-upload-id': uploadId,
                'promotion-operation-id': promotionOperationId,
                'file-id': fileId,
                'photo-type': photoType,
            },
        });
        return { etag: `"promoted-${promotionOperationId.slice(0, 8)}"` };
    };

    r2Storage.deleteObject = async ({ key }) => {
        objectStore.delete(key);
        return { key, deleted: true };
    };

    r2Storage.putDeletionTombstone = async ({
        key,
        deletionOperationId,
        promotionOperationId,
    }) => {
        objectStore.set(key, {
            contentType: 'application/octet-stream',
            size: 0,
            bytes: Buffer.alloc(0),
            etag: '"tombstone"',
            metadata: {
                'object-type': 'deletion-tombstone',
                'deletion-operation-id': deletionOperationId,
                'promotion-operation-id': promotionOperationId,
            },
        });
        return { written: true };
    };

    r2Storage.generatePresignedGetUrl = async ({ key, expiresIn = 300 }) => ({
        url: `https://mock-r2.example/get/${encodeURIComponent(key)}?sig=mock`,
        expiresIn,
        expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
    });
};

const apiJson = async (method, path, { token, body } = {}) => {
    const headers = { Connection: 'close' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${apiBase}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json };
};

const createInvite = async (trainerToken, nameSuffix) => {
    const res = await apiJson('POST', '/client-prospect-invitations', {
        token: trainerToken,
        body: {
            clientName: `Prospect ${nameSuffix}`,
            phone: `1555${String(Math.floor(1000000 + Math.random() * 8999999))}`,
        },
    });
    assert.equal(res.status, 201);
    const token = new URL(res.json.data.invitationUrl).searchParams.get('token');
    return { token, invitationId: res.json.data.invitationId };
};

const putMockBodyPhoto = async (uploadId, { contentType, size, bytes }) => {
    const doc = await ProspectBodyPhotoUpload.findOne({ uploadId });
    assert.ok(doc);
    objectStore.set(doc.objectKey, {
        contentType,
        size,
        bytes,
        etag: `"${crypto.randomUUID().slice(0, 8)}"`,
        metadata: { 'upload-attempt-id': uploadId },
    });
    return doc;
};

const uploadAndConfirmPhoto = async (token, photoType, opts = {}) => {
    const isPng = opts.contentType === 'image/png';
    const contentType = opts.contentType ?? 'image/jpeg';
    const bytes = opts.bytes ?? (isPng ? VALID_PNG_BYTES : VALID_JPEG_BYTES);
    const fileName = opts.fileName ?? `${photoType}.${isPng ? 'png' : 'jpg'}`;

    const intentRes = await apiJson(
        'POST',
        `/client-prospect-invitations/${token}/body-photo-upload-intents`,
        {
            body: {
                photoType,
                fileName,
                contentType,
                size: bytes.length,
            },
        }
    );
    assert.equal(intentRes.status, 201);
    const { uploadId } = intentRes.json.data;
    await putMockBodyPhoto(uploadId, { contentType, size: bytes.length, bytes });
    const confirmRes = await apiJson(
        'POST',
        `/client-prospect-invitations/${token}/body-photo-upload-intents/${uploadId}/confirm`
    );
    assert.equal(confirmRes.status, 200);
    return { intent: intentRes.json.data, confirm: confirmRes.json.data, uploadId };
};

const baseReg = (emailSuffix, extra = {}) => ({
    firstName: 'Body',
    lastName: 'Photo',
    email: `body-photo-${emailSuffix}-${suffix.slice(0, 6)}@example.com`,
    primaryFitnessGoal: 'weight_loss',
    ...extra,
});

try {
    const testUri = await verifyTarget();
    await mongoose.connect(testUri, { serverSelectionTimeoutMS: 10000 });
    testDatabaseCreated = true;
    await Promise.all([
        User.init(),
        ClientFolder.init(),
        ClientFile.init(),
        ClientProspectInvitation.init(),
        ClientRegistrationRequest.init(),
        ProspectBodyPhotoUpload.init(),
        AvatarUpload.init(),
        DeletionOperation.init(),
        DeletionOperationItem.init(),
        HealthReferenceOption.init(),
    ]);
    installDefaultMocks();

    await new Promise((resolve) => {
        server = app.listen(0, '127.0.0.1', resolve);
    });
    apiBase = `http://127.0.0.1:${server.address().port}/api/v1`;

    trainerA = await User.create({
        firstName: 'Coach',
        lastName: 'Alpha',
        email: `bp-trainer-a-${suffix}@example.com`,
        password: 'Password123!',
        role: 'trainer',
    });
    trainerB = await User.create({
        firstName: 'Coach',
        lastName: 'Beta',
        email: `bp-trainer-b-${suffix}@example.com`,
        password: 'Password123!',
        role: 'trainer',
    });

    const tokenA = trainerA.generateAuthToken();
    const tokenB = trainerB.generateAuthToken();

    await check('1. Upload validation, security, slot replacement, and cross-invitation/workflow isolation', async () => {
        const inv1 = await createInvite(tokenA, 'Val1');
        const inv2 = await createInvite(tokenA, 'Val2');

        // Expired and revoked invitations
        const expInv = await createInvite(tokenA, 'ExpInv');
        await ClientProspectInvitation.updateOne(
            { _id: expInv.invitationId },
            { $set: { expiresAt: new Date(Date.now() - 60_000) } }
        );
        assert.equal(
            (await apiJson(
                'POST',
                `/client-prospect-invitations/${expInv.token}/body-photo-upload-intents`,
                { body: { photoType: 'front', fileName: 'f.jpg', contentType: 'image/jpeg', size: 100 } }
            )).status,
            410
        );

        const revInv = await createInvite(tokenA, 'RevInv');
        await apiJson(
            'POST',
            `/client-prospect-invitations/${revInv.invitationId}/revoke`,
            { token: tokenA }
        );
        assert.equal(
            (await apiJson(
                'POST',
                `/client-prospect-invitations/${revInv.token}/body-photo-upload-intents`,
                { body: { photoType: 'front', fileName: 'f.jpg', contentType: 'image/jpeg', size: 100 } }
            )).status,
            409
        );

        // Invalid photoType (including deprecated generic 'side' and wrong-case 'leftside'), MIME, size, extension
        assert.equal(
            (await apiJson(
                'POST',
                `/client-prospect-invitations/${inv1.token}/body-photo-upload-intents`,
                { body: { photoType: 'top', fileName: 'f.jpg', contentType: 'image/jpeg', size: 100 } }
            )).status,
            400
        );
        assert.equal(
            (await apiJson(
                'POST',
                `/client-prospect-invitations/${inv1.token}/body-photo-upload-intents`,
                { body: { photoType: 'side', fileName: 's.jpg', contentType: 'image/jpeg', size: 100 } }
            )).status,
            400
        );
        assert.equal(
            (await apiJson(
                'POST',
                `/client-prospect-invitations/${inv1.token}/body-photo-upload-intents`,
                { body: { photoType: 'leftside', fileName: 'l.jpg', contentType: 'image/jpeg', size: 100 } }
            )).status,
            400
        );
        // Reject generic 'side' on new registration submission too
        assert.equal(
            (await apiJson('POST', `/client-prospect-invitations/${inv1.token}/register`, {
                body: baseReg('legacy-side-rejected', {
                    bodyPhotoUploadIds: { side: crypto.randomUUID() },
                }),
            })).status,
            400
        );
        assert.equal(
            (await apiJson(
                'POST',
                `/client-prospect-invitations/${inv1.token}/body-photo-upload-intents`,
                { body: { photoType: 'front', fileName: 'f.gif', contentType: 'image/gif', size: 100 } }
            )).status,
            400
        );
        assert.equal(
            (await apiJson(
                'POST',
                `/client-prospect-invitations/${inv1.token}/body-photo-upload-intents`,
                { body: { photoType: 'front', fileName: 'f.jpg', contentType: 'image/jpeg', size: BODY_PHOTO_MAX_SIZE_BYTES + 1 } }
            )).status,
            400
        );
        assert.equal(
            (await apiJson(
                'POST',
                `/client-prospect-invitations/${inv1.token}/body-photo-upload-intents`,
                { body: { photoType: 'front', fileName: 'f.png', contentType: 'image/jpeg', size: 100 } }
            )).status,
            400
        );

        // Invalid magic bytes fail 422
        const fakeIntent = await apiJson(
            'POST',
            `/client-prospect-invitations/${inv1.token}/body-photo-upload-intents`,
            { body: { photoType: 'front', fileName: 'fake.jpg', contentType: 'image/jpeg', size: INVALID_IMAGE_BYTES.length } }
        );
        assert.equal(fakeIntent.status, 201);
        await putMockBodyPhoto(fakeIntent.json.data.uploadId, {
            contentType: 'image/jpeg',
            size: INVALID_IMAGE_BYTES.length,
            bytes: INVALID_IMAGE_BYTES,
        });
        assert.equal(
            (await apiJson(
                'POST',
                `/client-prospect-invitations/${inv1.token}/body-photo-upload-intents/${fakeIntent.json.data.uploadId}/confirm`
            )).status,
            422
        );

        // Valid upload + duplicate confirmation idempotency + cross-invitation block
        const firstFront = await uploadAndConfirmPhoto(inv1.token, 'front', {
            fileName: 'front-v1.jpg',
        });
        const dupConfirm = await apiJson(
            'POST',
            `/client-prospect-invitations/${inv1.token}/body-photo-upload-intents/${firstFront.uploadId}/confirm`
        );
        assert.equal(dupConfirm.status, 200);
        assert.equal(dupConfirm.json.data.uploadId, firstFront.uploadId);

        assert.equal(
            (await apiJson(
                'POST',
                `/client-prospect-invitations/${inv2.token}/body-photo-upload-intents/${firstFront.uploadId}/confirm`
            )).status,
            403
        );

        // Cross-workflow rejection: avatar confirm cannot accept body photo uploadId
        assert.equal(
            (await apiJson(
                'POST',
                `/client-prospect-invitations/${inv1.token}/avatar-upload-intents/${firstFront.uploadId}/confirm`
            )).status,
            404
        );

        // Replace front photo -> invalidates firstFront and cleans its staged R2 object
        const firstFrontDoc = await ProspectBodyPhotoUpload.findOne({ uploadId: firstFront.uploadId });
        assert.ok(objectStore.has(firstFrontDoc.objectKey));
        const secondFront = await uploadAndConfirmPhoto(inv1.token, 'front', {
            fileName: 'front-v2.png',
            contentType: 'image/png',
        });
        const firstAfterReplace = await ProspectBodyPhotoUpload.findOne({ uploadId: firstFront.uploadId });
        assert.equal(firstAfterReplace.status, 'replaced');
        assert.equal(objectStore.has(firstFrontDoc.objectKey), false);
        assert.equal(
            await ProspectBodyPhotoUpload.countDocuments({
                invitationId: inv1.invitationId,
                photoType: 'front',
                status: 'confirmed',
            }),
            1
        );

        // Replaced upload and cross-photo-type reuse are rejected at registration
        assert.equal(
            (await apiJson('POST', `/client-prospect-invitations/${inv1.token}/register`, {
                body: baseReg('replaced-err', { bodyPhotoUploadIds: { front: firstFront.uploadId } }),
            })).status,
            409
        );
        assert.equal(
            (await apiJson('POST', `/client-prospect-invitations/${inv1.token}/register`, {
                body: baseReg('wrong-slot', { bodyPhotoUploadIds: { back: secondFront.uploadId } }),
            })).status,
            409
        );
    });

    await check('2. Registration with all 4 photos, partial photos, none (regression), failure recovery, and concurrent race', async () => {
        // 4 photos -> registration -> approval -> Client Files/Photos + Front/Back/Left Side/Right Side
        const invAll = await createInvite(tokenA, 'AllFour');
        const front = await uploadAndConfirmPhoto(invAll.token, 'front', { fileName: 'my-front-shot.jpg' });
        const back = await uploadAndConfirmPhoto(invAll.token, 'back', {
            fileName: 'back-shot.png',
            contentType: 'image/png',
        });
        const leftSide = await uploadAndConfirmPhoto(invAll.token, 'leftSide', {
            fileName: 'left-shot.jpg',
        });
        const rightSide = await uploadAndConfirmPhoto(invAll.token, 'rightSide', {
            fileName: 'right-shot.png',
            contentType: 'image/png',
        });

        // Cross-slot duplicate uploadId in registration payload (e.g. leftSide ID used for rightSide) must fail 409 without consuming
        assert.equal(
            (await apiJson('POST', `/client-prospect-invitations/${invAll.token}/register`, {
                body: baseReg('dup-pos', {
                    bodyPhotoUploadIds: {
                        leftSide: leftSide.uploadId,
                        rightSide: leftSide.uploadId,
                    },
                }),
            })).status,
            409
        );

        // Failed registration (invalid injuryAreaOptionIds) must NOT permanently consume uploads
        const badHealth = await apiJson('POST', `/client-prospect-invitations/${invAll.token}/register`, {
            body: baseReg('fail-recover', {
                injuryAreaOptionIds: [new mongoose.Types.ObjectId().toString()],
                bodyPhotoUploadIds: {
                    front: front.uploadId,
                    back: back.uploadId,
                    leftSide: leftSide.uploadId,
                    rightSide: rightSide.uploadId,
                },
            }),
        });
        assert.equal(badHealth.status, 400);
        const uploadsAfterFail = await ProspectBodyPhotoUpload.find({
            uploadId: {
                $in: [front.uploadId, back.uploadId, leftSide.uploadId, rightSide.uploadId],
            },
        });
        assert.ok(uploadsAfterFail.every((doc) => doc.status === 'confirmed'));

        // Concurrent duplicate submissions: exactly one succeeds
        const [race1, race2] = await Promise.all([
            apiJson('POST', `/client-prospect-invitations/${invAll.token}/register`, {
                body: baseReg('all-1', {
                    bodyPhotoUploadIds: {
                        front: front.uploadId,
                        back: back.uploadId,
                        leftSide: leftSide.uploadId,
                        rightSide: rightSide.uploadId,
                    },
                }),
            }),
            apiJson('POST', `/client-prospect-invitations/${invAll.token}/register`, {
                body: baseReg('all-2', {
                    bodyPhotoUploadIds: {
                        front: front.uploadId,
                        back: back.uploadId,
                        leftSide: leftSide.uploadId,
                        rightSide: rightSide.uploadId,
                    },
                }),
            }),
        ]);
        assert.deepEqual([race1.status, race2.status].sort((a, b) => a - b), [201, 409]);
        const win = race1.status === 201 ? race1 : race2;
        const reqId = win.json.data.registrationRequestId;

        // Detail endpoint exposes sanitized 4-slot bodyPhotos with previewUrl and no objectKey
        const detail = await apiJson('GET', `/client-registration-requests/${reqId}`, { token: tokenA });
        assert.equal(detail.status, 200);
        assert.ok(detail.json.data.bodyPhotos.front?.previewUrl);
        assert.ok(detail.json.data.bodyPhotos.back?.previewUrl);
        assert.ok(detail.json.data.bodyPhotos.leftSide?.previewUrl);
        assert.ok(detail.json.data.bodyPhotos.rightSide?.previewUrl);
        assert.equal('side' in detail.json.data.bodyPhotos, false);
        assert.equal('objectKey' in detail.json.data.bodyPhotos.front, false);

        // Coach approves -> creates Photos folder and promotes all 4 files
        const approve = await apiJson('POST', `/client-registration-requests/${reqId}/approve`, {
            token: tokenA,
        });
        assert.equal(approve.status, 200);
        assert.equal(approve.json.data.bodyPhotos.promotedCount, 4);
        const clientId = approve.json.data.clientId;
        const photosFolderId = approve.json.data.bodyPhotos.photosFolderId;

        const folderDocs = await ClientFolder.find({ trainer: trainerA._id, client: clientId });
        assert.equal(folderDocs.length, 1);
        assert.equal(folderDocs[0].name, 'Photos');
        assert.equal(String(folderDocs[0]._id), String(photosFolderId));

        // Client Files listing returns Front, Back, Left Side, Right Side inside Photos with photoType and signed previews
        const listFiles = await apiJson(
            'GET',
            `/client-files/clients/${clientId}/files?folderId=${photosFolderId}`,
            { token: tokenA }
        );
        assert.equal(listFiles.status, 200);
        assert.equal(listFiles.json.data.files.length, 4);
        const byType = new Map(listFiles.json.data.files.map((f) => [f.photoType, f]));
        assert.equal(byType.get('front')?.name, 'Front.jpg');
        assert.equal(byType.get('front')?.originalName, 'my-front-shot.jpg');
        assert.equal(byType.get('back')?.name, 'Back.png');
        assert.equal(byType.get('leftSide')?.name, 'Left Side.jpg');
        assert.equal(byType.get('rightSide')?.name, 'Right Side.png');
        assert.ok(byType.get('front')?.previewUrl);
        assert.ok(byType.get('leftSide')?.previewUrl);
        assert.ok(byType.get('rightSide')?.previewUrl);

        // Cross-trainer cannot read promoted files (403); owning trainer can download
        assert.equal(
            (await apiJson('GET', `/client-files/clients/${clientId}/files?folderId=${photosFolderId}`, {
                token: tokenB,
            })).status,
            403
        );
        const frontFileId = byType.get('front').id;
        const dlRes = await apiJson(
            'GET',
            `/client-files/clients/${clientId}/files/${frontFileId}/download-url`,
            { token: tokenA }
        );
        assert.equal(dlRes.status, 200);
        assert.ok(dlRes.json.data.downloadUrl);

        // Promoted uploads cleaned their staging objects and remain immutable
        const promotedUploads = await ProspectBodyPhotoUpload.find({ registrationRequestId: reqId });
        assert.equal(promotedUploads.length, 4);
        assert.ok(promotedUploads.every((u) => u.status === 'promoted' && u.stagingCleanedAt != null));
        assert.ok(promotedUploads.every((u) => !objectStore.has(u.objectKey)));
        assert.ok(promotedUploads.every((u) => objectStore.has(u.destinationKey)));

        // Repeated approve is idempotent with zero duplicate folders/files and zero extra R2 copies
        const copyCountBefore = copyCalls;
        const repeatApprove = await apiJson('POST', `/client-registration-requests/${reqId}/approve`, {
            token: tokenA,
        });
        assert.equal(repeatApprove.status, 200);
        assert.equal(copyCalls, copyCountBefore);
        assert.equal(await ClientFolder.countDocuments({ trainer: trainerA._id, client: clientId }), 1);
        assert.equal(await ClientFile.countDocuments({ trainer: trainerA._id, client: clientId }), 4);

        // Promoted file can also be moved/deleted cleanly via existing Client Files APIs (tombstone-first)
        const delRes = await apiJson(
            'DELETE',
            `/client-files/clients/${clientId}/files/${frontFileId}`,
            { token: tokenA }
        );
        assert.equal(delRes.status, 200);
        assert.equal(await ClientFile.countDocuments({ _id: frontFileId }), 0);

        // Regression: partial (1 photo: leftSide only) and 0 photos
        const invOne = await createInvite(tokenA, 'OneOnly');
        const onlyLeftSide = await uploadAndConfirmPhoto(invOne.token, 'leftSide');
        const regOne = await apiJson('POST', `/client-prospect-invitations/${invOne.token}/register`, {
            body: baseReg('one-only', { bodyPhotoUploadIds: { leftSide: onlyLeftSide.uploadId } }),
        });
        assert.equal(regOne.status, 201);
        const appOne = await apiJson(
            'POST',
            `/client-registration-requests/${regOne.json.data.registrationRequestId}/approve`,
            { token: tokenA }
        );
        assert.equal(appOne.status, 200);
        assert.equal(appOne.json.data.bodyPhotos.promotedCount, 1);
        assert.equal(await ClientFile.countDocuments({ client: appOne.json.data.clientId }), 1);
        const promotedOne = await ClientFile.findOne({ client: appOne.json.data.clientId });
        assert.equal(promotedOne?.name, 'Left Side.jpg');
        assert.equal(promotedOne?.photoType, 'leftSide');

        const invNone = await createInvite(tokenA, 'NoPhotos');
        const regNone = await apiJson('POST', `/client-prospect-invitations/${invNone.token}/register`, {
            body: baseReg('no-photos'),
        });
        assert.equal(regNone.status, 201);
        const appNone = await apiJson(
            'POST',
            `/client-registration-requests/${regNone.json.data.registrationRequestId}/approve`,
            { token: tokenA }
        );
        assert.equal(appNone.status, 200);
        assert.equal(appNone.json.data.bodyPhotos.promotedCount, 0);
        assert.equal(await ClientFolder.countDocuments({ client: appNone.json.data.clientId }), 0);
    });

    await check('3. R2 copy failure and DB create failure recover cleanly on approve retry without duplicates', async () => {
        const invRetry = await createInvite(tokenA, 'Retry');
        const front = await uploadAndConfirmPhoto(invRetry.token, 'front');
        const back = await uploadAndConfirmPhoto(invRetry.token, 'back');
        const reg = await apiJson('POST', `/client-prospect-invitations/${invRetry.token}/register`, {
            body: baseReg('retry-flow', {
                bodyPhotoUploadIds: { front: front.uploadId, back: back.uploadId },
            }),
        });
        assert.equal(reg.status, 201);
        const reqId = reg.json.data.registrationRequestId;

        // Fault 1: Fail R2 copy on the 2nd photo ('back') -> front promotes, back fails with 503
        const realCopy = r2Storage.copyBodyPhotoForPromotion;
        r2Storage.copyBodyPhotoForPromotion = async (args) => {
            if (args.photoType === 'back') {
                throw new ApiError(502, 'Simulated R2 copy error');
            }
            return realCopy(args);
        };
        const failedApprove = await apiJson('POST', `/client-registration-requests/${reqId}/approve`, {
            token: tokenA,
        });
        assert.equal(failedApprove.status, 503);
        r2Storage.copyBodyPhotoForPromotion = realCopy;

        const reqMid = await ClientRegistrationRequest.findById(reqId);
        assert.ok(reqMid.createdUserId);
        assert.ok(reqMid.photosFolderId);
        const frontDocMid = await ProspectBodyPhotoUpload.findOne({ uploadId: front.uploadId });
        const backDocMid = await ProspectBodyPhotoUpload.findOne({ uploadId: back.uploadId });
        assert.equal(frontDocMid.status, 'promoted');
        assert.equal(backDocMid.status, 'failed');
        // Staged object for failed 'back' is still preserved
        assert.ok(objectStore.has(backDocMid.objectKey));

        // Fault 2: R2 copy succeeds for 'back', but ClientFile.create fails once before DB commit
        const origCreate = ClientFile.create.bind(ClientFile);
        let failOnce = true;
        ClientFile.create = async (doc, ...rest) => {
            if (failOnce) {
                failOnce = false;
                throw new Error('Simulated DB write timeout after R2 copy');
            }
            return origCreate(doc, ...rest);
        };
        const dbFailedApprove = await apiJson('POST', `/client-registration-requests/${reqId}/approve`, {
            token: tokenA,
        });
        ClientFile.create = origCreate;
        assert.equal(dbFailedApprove.status, 503);

        // Retry after recovery: headObject reconciles already-copied 'back' object without re-copying or duplicating
        const copiesBeforeRecovery = copyCalls;
        const recoveredApprove = await apiJson('POST', `/client-registration-requests/${reqId}/approve`, {
            token: tokenA,
        });
        assert.equal(recoveredApprove.status, 200);
        assert.equal(copyCalls, copiesBeforeRecovery); // zero new CopyObject calls!
        assert.equal(recoveredApprove.json.data.bodyPhotos.promotedCount, 2);
        const finalClientId = recoveredApprove.json.data.clientId;
        assert.equal(await ClientFolder.countDocuments({ trainer: trainerA._id, client: finalClientId }), 1);
        assert.equal(await ClientFile.countDocuments({ trainer: trainerA._id, client: finalClientId }), 2);
    });

    await check('4. Rejection marks staged body photos rejected, cleans R2 staging objects, and blocks promotion', async () => {
        const invRej = await createInvite(tokenA, 'Reject');
        const front = await uploadAndConfirmPhoto(invRej.token, 'front');
        const rightSide = await uploadAndConfirmPhoto(invRej.token, 'rightSide');

        const reg = await apiJson('POST', `/client-prospect-invitations/${invRej.token}/register`, {
            body: baseReg('rejected', {
                bodyPhotoUploadIds: { front: front.uploadId, rightSide: rightSide.uploadId },
            }),
        });
        assert.equal(reg.status, 201);
        const reqId = reg.json.data.registrationRequestId;

        const rejRes = await apiJson('POST', `/client-registration-requests/${reqId}/reject`, {
            token: tokenA,
            body: { rejectionReason: 'Incomplete info' },
        });
        assert.equal(rejRes.status, 200);

        const rejectedDocs = await ProspectBodyPhotoUpload.find({
            uploadId: { $in: [front.uploadId, rightSide.uploadId] },
        });
        assert.ok(rejectedDocs.every((doc) => doc.status === 'rejected' && doc.stagingCleanedAt != null));
        assert.ok(rejectedDocs.every((doc) => !objectStore.has(doc.objectKey)));

        // Rejected request cannot be approved or promoted
        const postRejectApprove = await apiJson('POST', `/client-registration-requests/${reqId}/approve`, {
            token: tokenA,
        });
        assert.equal(postRejectApprove.status, 409);
    });

    await check('5. Backward compatibility: pre-existing legacy side records remain readable, promotable, and deletable', async () => {
        const invLegacy = await createInvite(tokenA, 'LegacySide');
        const legacyUploadId = crypto.randomUUID();
        const legacyObjectKey = `prospect-body-photos/${invLegacy.invitationId}/side/${legacyUploadId}.jpg`;
        const legacyEtag = `"legacy-${legacyUploadId.slice(0, 8)}"`;
        const issuedAt = new Date(Date.now() - 60_000);

        objectStore.set(legacyObjectKey, {
            contentType: 'image/jpeg',
            size: VALID_JPEG_BYTES.length,
            bytes: VALID_JPEG_BYTES,
            etag: legacyEtag,
            metadata: { 'upload-attempt-id': legacyUploadId },
        });

        const reqLegacy = await ClientRegistrationRequest.create({
            invitationId: invLegacy.invitationId,
            trainerId: trainerA._id,
            firstName: 'Legacy',
            lastName: 'SideProspect',
            email: `legacy-side-${suffix.slice(0, 6)}@example.com`,
            primaryFitnessGoal: 'weight_loss',
            approvalStatus: 'pending',
            bodyPhotos: {
                front: null,
                back: null,
                leftSide: null,
                rightSide: null,
                side: {
                    uploadId: legacyUploadId,
                    photoType: 'side',
                    objectKey: legacyObjectKey,
                    contentType: 'image/jpeg',
                    size: VALID_JPEG_BYTES.length,
                    originalName: 'legacy-side.jpg',
                    promotedFileId: null,
                    promotionStatus: 'pending',
                },
            },
        });

        await ProspectBodyPhotoUpload.create({
            uploadId: legacyUploadId,
            trainerId: trainerA._id,
            invitationId: invLegacy.invitationId,
            photoType: 'side',
            originalName: 'legacy-side.jpg',
            objectKey: legacyObjectKey,
            expectedContentType: 'image/jpeg',
            expectedSize: VALID_JPEG_BYTES.length,
            actualContentType: 'image/jpeg',
            actualSize: VALID_JPEG_BYTES.length,
            actualEtag: legacyEtag,
            status: 'attached',
            issuedAt,
            expiresAt: new Date(issuedAt.getTime() + 300_000),
            confirmedAt: issuedAt,
            attachedAt: new Date(),
            registrationRequestId: reqLegacy._id,
        });

        const detail = await apiJson('GET', `/client-registration-requests/${reqLegacy._id}`, {
            token: tokenA,
        });
        assert.equal(detail.status, 200);
        assert.ok(detail.json.data.bodyPhotos.side?.previewUrl);
        assert.equal(detail.json.data.bodyPhotos.leftSide, null);
        assert.equal(detail.json.data.bodyPhotos.rightSide, null);
        assert.equal('objectKey' in detail.json.data.bodyPhotos.side, false);

        const approve = await apiJson('POST', `/client-registration-requests/${reqLegacy._id}/approve`, {
            token: tokenA,
        });
        assert.equal(approve.status, 200);
        assert.equal(approve.json.data.bodyPhotos.promotedCount, 1);
        const clientId = approve.json.data.clientId;
        const photosFolderId = approve.json.data.bodyPhotos.photosFolderId;

        const listFiles = await apiJson(
            'GET',
            `/client-files/clients/${clientId}/files?folderId=${photosFolderId}`,
            { token: tokenA }
        );
        assert.equal(listFiles.status, 200);
        assert.equal(listFiles.json.data.files.length, 1);
        assert.equal(listFiles.json.data.files[0].photoType, 'side');
        assert.equal(listFiles.json.data.files[0].name, 'Side.jpg');
        assert.ok(listFiles.json.data.files[0].previewUrl);

        const delRes = await apiJson(
            'DELETE',
            `/client-files/clients/${clientId}/files/${listFiles.json.data.files[0].id}`,
            { token: tokenA }
        );
        assert.equal(delRes.status, 200);
    });
} finally {
    Object.assign(config.r2, originalR2Config);
    Object.assign(r2Storage, originalR2);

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
