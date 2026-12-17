/**
 * Client Profile Avatar Upload API tests (Testing DB, mocked R2).
 * node scripts/test-client-avatar-uploads.mjs --target=testing
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import mongoose from 'mongoose';
import config from '../src/config/index.js';
import app from '../src/app.js';
import User from '../src/modules/users/user.model.js';
import AvatarUpload from '../src/modules/avatars/avatar-upload.model.js';
import ClientProspectInvitation from '../src/modules/client-prospect-invitations/client-prospect-invitation.model.js';
import ClientRegistrationRequest from '../src/modules/client-registration-requests/client-registration-request.model.js';
import r2Storage from '../src/integrations/cloudflare-r2/r2.storage.js';
import { ApiError } from '../src/utils/ApiError.js';
import { AVATAR_MAX_SIZE_BYTES } from '../src/modules/avatars/avatar-upload.constants.js';

const TESTING_HOST = 'fitlyflow-testing.skptcvb.mongodb.net';
const suffix = crypto.randomUUID();
const testDatabaseName = `ffavatars-${suffix.replaceAll('-', '').slice(0, 14)}`;
const results = [];
const objectStore = new Map();
const originalR2Config = { ...config.r2 };
const originalR2 = {
    generatePresignedAvatarPutUrl: r2Storage.generatePresignedAvatarPutUrl,
    headObject: r2Storage.headObject,
    getObjectBytes: r2Storage.getObjectBytes,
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
const INVALID_IMAGE_BYTES = Buffer.from('<svg onload="alert(1)"></svg>');

let server;
let apiBase;
let trainerA;
let trainerB;
let clientUser;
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

    r2Storage.generatePresignedAvatarPutUrl = async ({ key, uploadId, contentType, expiresIn = 300 }) => {
        const headers = {
            'Content-Type': contentType,
            'If-None-Match': '*',
            'x-amz-meta-upload-attempt-id': uploadId,
        };
        return {
            url: `https://mock-r2.example/put/${encodeURIComponent(key)}?uploadId=${uploadId}`,
            expiresIn,
            expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
            headers,
        };
    };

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

const putMockObject = async (uploadId, { contentType, size, bytes, overrideKey = null, overrideMetaId = null }) => {
    const record = await AvatarUpload.findOne({ uploadId });
    assert.ok(record, 'Expected AvatarUpload DB record');
    const key = overrideKey ?? record.objectKey;
    objectStore.set(key, {
        contentType,
        size,
        bytes,
        etag: `"${crypto.randomUUID().slice(0, 8)}"`,
        metadata: { 'upload-attempt-id': overrideMetaId ?? uploadId },
    });
    return record;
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

const baseClientBody = (emailSuffix, extra = {}) => ({
    firstName: 'Avatar',
    lastName: 'Client',
    email: `avatar-client-${emailSuffix}-${suffix.slice(0, 6)}@example.com`,
    password: 'Password123!',
    primaryFitnessGoal: 'general_fitness',
    ...extra,
});

const baseProspectRegBody = (emailSuffix, extra = {}) => ({
    firstName: 'Prospect',
    lastName: 'Avatar',
    email: `prospect-avatar-${emailSuffix}-${suffix.slice(0, 6)}@example.com`,
    primaryFitnessGoal: 'weight_loss',
    ...extra,
});

try {
    const testUri = await verifyTarget();
    await mongoose.connect(testUri, { serverSelectionTimeoutMS: 10000 });
    testDatabaseCreated = true;
    await Promise.all([
        User.init(),
        AvatarUpload.init(),
        ClientProspectInvitation.init(),
        ClientRegistrationRequest.init(),
    ]);
    installMocks();

    await new Promise((resolve) => {
        server = app.listen(0, '127.0.0.1', resolve);
    });
    apiBase = `http://127.0.0.1:${server.address().port}/api/v1`;

    trainerA = await User.create({
        firstName: 'Trainer',
        lastName: 'Alpha',
        email: `trainer-a-${suffix}@example.com`,
        password: 'Password123!',
        role: 'trainer',
    });
    trainerB = await User.create({
        firstName: 'Trainer',
        lastName: 'Beta',
        email: `trainer-b-${suffix}@example.com`,
        password: 'Password123!',
        role: 'trainer',
    });
    clientUser = await User.create({
        firstName: 'Existing',
        lastName: 'Client',
        email: `existing-client-${suffix}@example.com`,
        password: 'Password123!',
        role: 'client',
        trainer: trainerA._id,
    });

    const tokenA = trainerA.generateAuthToken();
    const tokenB = trainerB.generateAuthToken();
    const clientToken = clientUser.generateAuthToken();

    await check('1. Trainer upload intent auth, validation, confirmation, isolation, and single-consumption', async () => {
        const unauth = await apiJson('POST', '/clients/avatar-upload-intents', {
            body: { fileName: 'pic.jpg', contentType: 'image/jpeg', size: 1024 },
        });
        assert.equal(unauth.status, 401);

        const asClient = await apiJson('POST', '/clients/avatar-upload-intents', {
            token: clientToken,
            body: { fileName: 'pic.jpg', contentType: 'image/jpeg', size: 1024 },
        });
        assert.equal(asClient.status, 403);

        const intent = await apiJson('POST', '/clients/avatar-upload-intents', {
            token: tokenA,
            body: { fileName: '../../evil.jpg', contentType: 'image/jpeg', size: VALID_JPEG_BYTES.length },
        });
        assert.equal(intent.status, 201);
        const { uploadId, uploadUrl, method, requiredHeaders } = intent.json.data;
        assert.ok(uploadId && uploadUrl);
        assert.equal(method, 'PUT');
        assert.equal(requiredHeaders['Content-Type'], 'image/jpeg');
        assert.equal(requiredHeaders['If-None-Match'], '*');
        assert.equal(requiredHeaders['x-amz-meta-upload-attempt-id'], uploadId);
        assert.equal('objectKey' in intent.json.data, false);
        assert.equal(uploadUrl.includes('evil.jpg'), false);

        // Unconfirmed upload cannot be used to create client yet
        const unconfirmedCreate = await apiJson('POST', '/clients', {
            token: tokenA,
            body: baseClientBody('unconfirmed', { avatarUploadId: uploadId }),
        });
        assert.equal(unconfirmedCreate.status, 409);

        await putMockObject(uploadId, {
            contentType: 'image/jpeg',
            size: VALID_JPEG_BYTES.length,
            bytes: VALID_JPEG_BYTES,
        });

        // Trainer B cannot confirm Trainer A's upload
        const crossConfirm = await apiJson(
            'POST',
            `/clients/avatar-upload-intents/${uploadId}/confirm`,
            { token: tokenB }
        );
        assert.equal(crossConfirm.status, 403);

        // Trainer A confirms (and confirm is idempotent before consumption)
        const confirm1 = await apiJson(
            'POST',
            `/clients/avatar-upload-intents/${uploadId}/confirm`,
            { token: tokenA }
        );
        assert.equal(confirm1.status, 200);
        assert.equal(confirm1.json.data.status, 'confirmed');
        assert.ok(confirm1.json.data.previewUrl);
        assert.equal('objectKey' in confirm1.json.data, false);

        const confirm2 = await apiJson(
            'POST',
            `/clients/avatar-upload-intents/${uploadId}/confirm`,
            { token: tokenA }
        );
        assert.equal(confirm2.status, 200);

        // Trainer B cannot consume Trainer A's confirmed upload
        const crossConsume = await apiJson('POST', '/clients', {
            token: tokenB,
            body: baseClientBody('cross-consume', { avatarUploadId: uploadId }),
        });
        assert.equal(crossConsume.status, 403);

        // Concurrent client creations with the same uploadId: exactly one succeeds
        const [race1, race2] = await Promise.all([
            apiJson('POST', '/clients', {
                token: tokenA,
                body: baseClientBody('race1', { avatarUploadId: uploadId }),
            }),
            apiJson('POST', '/clients', {
                token: tokenA,
                body: baseClientBody('race2', { avatarUploadId: uploadId }),
            }),
        ]);
        const statuses = [race1.status, race2.status].sort((a, b) => a - b);
        assert.deepEqual(statuses, [201, 409]);

        const winner = race1.status === 201 ? race1 : race2;
        assert.ok(winner.json.data.avatarUrl);
        assert.ok(winner.json.data.avatar);
        assert.equal('avatarKey' in winner.json.data, false);

        const createdId = winner.json.data.id;
        const storedUser = await User.findById(createdId).select('+avatarKey');
        assert.ok(storedUser.avatarKey?.startsWith(`profile-avatars/trainer/${trainerA._id}/${uploadId}.jpg`));

        const storedUpload = await AvatarUpload.findOne({ uploadId });
        assert.equal(storedUpload.status, 'consumed');
        assert.equal(String(storedUpload.consumedByUserId), String(createdId));

        // Confirming consumed upload fails
        const postConsumeConfirm = await apiJson(
            'POST',
            `/clients/avatar-upload-intents/${uploadId}/confirm`,
            { token: tokenA }
        );
        assert.equal(postConsumeConfirm.status, 409);

        // GET /clients/:id and GET /clients return signed avatarUrl without avatarKey
        const detail = await apiJson('GET', `/clients/${createdId}`, { token: tokenA });
        assert.equal(detail.status, 200);
        assert.ok(detail.json.data.avatarUrl);
        assert.equal('avatarKey' in detail.json.data, false);

        const list = await apiJson('GET', '/clients', { token: tokenA });
        assert.equal(list.status, 200);
        const row = list.json.data.clients.find((c) => String(c.id) === String(createdId));
        assert.ok(row?.avatarUrl);
        assert.equal('avatarKey' in row, false);
    });

    await check('2. Trainer client creation without avatar and rollback on failure preserve compatibility & upload', async () => {
        const noAvatar = await apiJson('POST', '/clients', {
            token: tokenA,
            body: baseClientBody('no-avatar'),
        });
        assert.equal(noAvatar.status, 201);
        assert.equal(noAvatar.json.data.avatarUrl, null);
        assert.equal(noAvatar.json.data.avatar, null);

        // Upload PNG, confirm, then trigger failure during createClient (invalid injuryAreaOptionIds) -> upload remains confirmed!
        const intent = await apiJson('POST', '/clients/avatar-upload-intents', {
            token: tokenA,
            body: { fileName: 'avatar.png', contentType: 'image/png', size: VALID_PNG_BYTES.length },
        });
        assert.equal(intent.status, 201);
        const { uploadId } = intent.json.data;
        await putMockObject(uploadId, {
            contentType: 'image/png',
            size: VALID_PNG_BYTES.length,
            bytes: VALID_PNG_BYTES,
        });
        const confirmed = await apiJson('POST', `/clients/avatar-upload-intents/${uploadId}/confirm`, {
            token: tokenA,
        });
        assert.equal(confirmed.status, 200);

        const failedCreate = await apiJson('POST', '/clients', {
            token: tokenA,
            body: baseClientBody('rollback-check', {
                avatarUploadId: uploadId,
                injuryAreaOptionIds: [new mongoose.Types.ObjectId().toString()],
            }),
        });
        assert.equal(failedCreate.status, 400);

        const uploadAfterFailure = await AvatarUpload.findOne({ uploadId });
        assert.equal(uploadAfterFailure.status, 'confirmed');
        assert.equal(uploadAfterFailure.consumedAt, null);

        // Now reuse successfully after failure
        const okCreate = await apiJson('POST', '/clients', {
            token: tokenA,
            body: baseClientBody('after-rollback', { avatarUploadId: uploadId }),
        });
        assert.equal(okCreate.status, 201);
        assert.ok(okCreate.json.data.avatarUrl);
    });

    await check('3. File validation rejects unsupported format, oversized file, missing R2 object, fake image bytes, and expired intent', async () => {
        const badMime = await apiJson('POST', '/clients/avatar-upload-intents', {
            token: tokenA,
            body: { fileName: 'anim.gif', contentType: 'image/gif', size: 512 },
        });
        assert.equal(badMime.status, 400);

        const badWebp = await apiJson('POST', '/clients/avatar-upload-intents', {
            token: tokenA,
            body: { fileName: 'pic.webp', contentType: 'image/webp', size: 512 },
        });
        assert.equal(badWebp.status, 400);

        const mismatchExt = await apiJson('POST', '/clients/avatar-upload-intents', {
            token: tokenA,
            body: { fileName: 'pic.png', contentType: 'image/jpeg', size: 512 },
        });
        assert.equal(mismatchExt.status, 400);

        const oversized = await apiJson('POST', '/clients/avatar-upload-intents', {
            token: tokenA,
            body: { fileName: 'big.jpg', contentType: 'image/jpeg', size: AVATAR_MAX_SIZE_BYTES + 1 },
        });
        assert.equal(oversized.status, 400);

        // Missing R2 object
        const missingIntent = await apiJson('POST', '/clients/avatar-upload-intents', {
            token: tokenA,
            body: { fileName: 'missing.jpg', contentType: 'image/jpeg', size: VALID_JPEG_BYTES.length },
        });
        assert.equal(missingIntent.status, 201);
        const missingConfirm = await apiJson(
            'POST',
            `/clients/avatar-upload-intents/${missingIntent.json.data.uploadId}/confirm`,
            { token: tokenA }
        );
        assert.equal(missingConfirm.status, 404);

        // Invalid image bytes (SVG pretending to be JPEG)
        const fakeIntent = await apiJson('POST', '/clients/avatar-upload-intents', {
            token: tokenA,
            body: { fileName: 'fake.jpg', contentType: 'image/jpeg', size: INVALID_IMAGE_BYTES.length },
        });
        const fakeUploadId = fakeIntent.json.data.uploadId;
        await putMockObject(fakeUploadId, {
            contentType: 'image/jpeg',
            size: INVALID_IMAGE_BYTES.length,
            bytes: INVALID_IMAGE_BYTES,
        });
        const fakeConfirm = await apiJson(
            'POST',
            `/clients/avatar-upload-intents/${fakeUploadId}/confirm`,
            { token: tokenA }
        );
        assert.equal(fakeConfirm.status, 422);

        // Sneaky oversized R2 PUT
        const sneakyIntent = await apiJson('POST', '/clients/avatar-upload-intents', {
            token: tokenA,
            body: { fileName: 'sneaky.jpg', contentType: 'image/jpeg', size: VALID_JPEG_BYTES.length },
        });
        const sneakyUploadId = sneakyIntent.json.data.uploadId;
        await putMockObject(sneakyUploadId, {
            contentType: 'image/jpeg',
            size: AVATAR_MAX_SIZE_BYTES + 100,
            bytes: VALID_JPEG_BYTES,
        });
        const sneakyConfirm = await apiJson(
            'POST',
            `/clients/avatar-upload-intents/${sneakyUploadId}/confirm`,
            { token: tokenA }
        );
        assert.equal(sneakyConfirm.status, 422);

        // Expired intent
        const expIntent = await apiJson('POST', '/clients/avatar-upload-intents', {
            token: tokenA,
            body: { fileName: 'expired.jpg', contentType: 'image/jpeg', size: VALID_JPEG_BYTES.length },
        });
        const expUploadId = expIntent.json.data.uploadId;
        await putMockObject(expUploadId, {
            contentType: 'image/jpeg',
            size: VALID_JPEG_BYTES.length,
            bytes: VALID_JPEG_BYTES,
        });
        await AvatarUpload.collection.updateOne(
            { uploadId: expUploadId },
            { $set: { expiresAt: new Date(Date.now() - 10_000) } }
        );
        const expConfirm = await apiJson(
            'POST',
            `/clients/avatar-upload-intents/${expUploadId}/confirm`,
            { token: tokenA }
        );
        assert.equal(expConfirm.status, 410);
        const expDoc = await AvatarUpload.findOne({ uploadId: expUploadId });
        assert.equal(expDoc.status, 'expired');
    });

    await check('4. Prospect upload intent, invitation validation, cross-invitation/workflow isolation, registration & approval', async () => {
        const invite1 = await createInvite(tokenA, 'One');
        const invite2 = await createInvite(tokenA, 'Two');
        const expiredInvite = await createInvite(tokenA, 'Expired');
        await ClientProspectInvitation.updateOne(
            { _id: expiredInvite.invitationId },
            { $set: { expiresAt: new Date(Date.now() - 60_000) } }
        );

        // Invalid, unknown, revoked, and expired invitations are rejected
        const invalidRes = await apiJson('POST', '/client-prospect-invitations/short-token/avatar-upload-intents', {
            body: { fileName: 'a.jpg', contentType: 'image/jpeg', size: 1024 },
        });
        assert.equal(invalidRes.status, 400);

        const revokedInvite = await createInvite(tokenA, 'Revoked');
        await ClientProspectInvitation.updateOne(
            { _id: revokedInvite.invitationId },
            { $set: { status: 'revoked', revokedAt: new Date() } }
        );
        const revokedRes = await apiJson(
            'POST',
            `/client-prospect-invitations/${revokedInvite.token}/avatar-upload-intents`,
            { body: { fileName: 'a.jpg', contentType: 'image/jpeg', size: 1024 } }
        );
        assert.equal(revokedRes.status, 409);

        const unknownRes = await apiJson(
            'POST',
            `/client-prospect-invitations/${crypto.randomBytes(24).toString('hex')}/avatar-upload-intents`,
            { body: { fileName: 'a.jpg', contentType: 'image/jpeg', size: 1024 } }
        );
        assert.equal(unknownRes.status, 404);

        const expiredInviteRes = await apiJson(
            'POST',
            `/client-prospect-invitations/${expiredInvite.token}/avatar-upload-intents`,
            { body: { fileName: 'a.jpg', contentType: 'image/jpeg', size: 1024 } }
        );
        assert.equal(expiredInviteRes.status, 410);

        // Prospect 1 creates avatar upload intent (public, no JWT)
        const pIntent = await apiJson(
            'POST',
            `/client-prospect-invitations/${invite1.token}/avatar-upload-intents`,
            {
                body: {
                    fileName: 'selfie.png',
                    contentType: 'image/png',
                    size: VALID_PNG_BYTES.length,
                },
            }
        );
        assert.equal(pIntent.status, 201);
        const prospectUploadId = pIntent.json.data.uploadId;
        await putMockObject(prospectUploadId, {
            contentType: 'image/png',
            size: VALID_PNG_BYTES.length,
            bytes: VALID_PNG_BYTES,
        });

        // Invitation 2 cannot confirm Invitation 1's upload
        const crossConfirm = await apiJson(
            'POST',
            `/client-prospect-invitations/${invite2.token}/avatar-upload-intents/${prospectUploadId}/confirm`
        );
        assert.equal(crossConfirm.status, 403);

        // Trainer cannot confirm a prospect upload via trainer endpoint
        const trainerConfirmProspect = await apiJson(
            'POST',
            `/clients/avatar-upload-intents/${prospectUploadId}/confirm`,
            { token: tokenA }
        );
        assert.equal(trainerConfirmProspect.status, 403);

        // Invitation 1 confirms its upload
        const pConfirm = await apiJson(
            'POST',
            `/client-prospect-invitations/${invite1.token}/avatar-upload-intents/${prospectUploadId}/confirm`
        );
        assert.equal(pConfirm.status, 200);
        assert.equal(pConfirm.json.data.status, 'confirmed');
        assert.ok(pConfirm.json.data.previewUrl);

        // Invitation 2 cannot consume Invitation 1's upload; invite 2 remains pending & usable
        const crossConsume = await apiJson(
            'POST',
            `/client-prospect-invitations/${invite2.token}/register`,
            { body: baseProspectRegBody('cross-inv', { avatarUploadId: prospectUploadId }) }
        );
        assert.equal(crossConsume.status, 403);
        const invite2Doc = await ClientProspectInvitation.findById(invite2.invitationId);
        assert.equal(invite2Doc.status, 'pending');

        // Trainer cannot consume prospect upload on POST /clients
        const crossWorkflowCreate = await apiJson('POST', '/clients', {
            token: tokenA,
            body: baseClientBody('cross-wf', { avatarUploadId: prospectUploadId }),
        });
        assert.equal(crossWorkflowCreate.status, 403);

        // Invitation 2 still registers cleanly without an avatar
        const noAvatarReg = await apiJson(
            'POST',
            `/client-prospect-invitations/${invite2.token}/register`,
            { body: baseProspectRegBody('no-avatar-reg') }
        );
        assert.equal(noAvatarReg.status, 201);

        // Concurrent duplicate prospect registrations with same confirmed uploadId: only one succeeds
        const [regRace1, regRace2] = await Promise.all([
            apiJson(
                'POST',
                `/client-prospect-invitations/${invite1.token}/register`,
                { body: baseProspectRegBody('with-avatar-1', { avatarUploadId: prospectUploadId }) }
            ),
            apiJson(
                'POST',
                `/client-prospect-invitations/${invite1.token}/register`,
                { body: baseProspectRegBody('with-avatar-2', { avatarUploadId: prospectUploadId }) }
            ),
        ]);
        assert.deepEqual([regRace1.status, regRace2.status].sort((a, b) => a - b), [201, 409]);
        const regRes = regRace1.status === 201 ? regRace1 : regRace2;
        const requestId = regRes.json.data.registrationRequestId;

        // Used invitation cannot request another avatar upload intent
        const usedInviteRes = await apiJson(
            'POST',
            `/client-prospect-invitations/${invite1.token}/avatar-upload-intents`,
            { body: { fileName: 'after-use.jpg', contentType: 'image/jpeg', size: 1024 } }
        );
        assert.equal(usedInviteRes.status, 409);

        const storedUpload = await AvatarUpload.findOne({ uploadId: prospectUploadId });
        assert.equal(storedUpload.status, 'consumed');
        assert.equal(String(storedUpload.consumedByRegistrationRequestId), String(requestId));

        // Registration request detail & inbox expose signed avatarUrl without avatarKey
        const reqDetail = await apiJson('GET', `/client-registration-requests/${requestId}`, {
            token: tokenA,
        });
        assert.equal(reqDetail.status, 200);
        assert.ok(reqDetail.json.data.avatarUrl);
        assert.equal('avatarKey' in reqDetail.json.data, false);

        // Coach approves registration request -> created client User inherits avatarKey
        const approveRes = await apiJson('POST', `/client-registration-requests/${requestId}/approve`, {
            token: tokenA,
        });
        assert.equal(approveRes.status, 200);
        const approvedClientId = approveRes.json.data.clientId;
        const approvedUser = await User.findById(approvedClientId).select('+avatarKey');
        assert.ok(
            approvedUser.avatarKey?.startsWith(
                `profile-avatars/prospect/${invite1.invitationId}/${prospectUploadId}.png`
            )
        );

        const clientProfileRes = await apiJson('GET', `/clients/${approvedClientId}`, {
            token: tokenA,
        });
        assert.equal(clientProfileRes.status, 200);
        assert.ok(clientProfileRes.json.data.avatarUrl);
        assert.equal('avatarKey' in clientProfileRes.json.data, false);

        // Another invitation cannot use an upload from invitation 1 (scope check -> 403)
        const invite3 = await createInvite(tokenA, 'Three');
        const crossInviteReuseRes = await apiJson(
            'POST',
            `/client-prospect-invitations/${invite3.token}/register`,
            { body: baseProspectRegBody('reuse-cross', { avatarUploadId: prospectUploadId }) }
        );
        assert.equal(crossInviteReuseRes.status, 403);

        // Already-consumed upload scoped to the same invitation is rejected 409 (and leaves invite usable)
        const reuseIntent = await apiJson(
            'POST',
            `/client-prospect-invitations/${invite3.token}/avatar-upload-intents`,
            { body: { fileName: 'once.jpg', contentType: 'image/jpeg', size: VALID_JPEG_BYTES.length } }
        );
        assert.equal(reuseIntent.status, 201);
        const reuseUploadId = reuseIntent.json.data.uploadId;
        await putMockObject(reuseUploadId, {
            contentType: 'image/jpeg',
            size: VALID_JPEG_BYTES.length,
            bytes: VALID_JPEG_BYTES,
        });
        assert.equal(
            (await apiJson(
                'POST',
                `/client-prospect-invitations/${invite3.token}/avatar-upload-intents/${reuseUploadId}/confirm`
            )).status,
            200
        );
        await AvatarUpload.updateOne(
            { uploadId: reuseUploadId },
            { $set: { status: 'consumed', consumedAt: new Date() } }
        );
        const sameInviteConsumedRes = await apiJson(
            'POST',
            `/client-prospect-invitations/${invite3.token}/register`,
            { body: baseProspectRegBody('reuse-same', { avatarUploadId: reuseUploadId }) }
        );
        assert.equal(sameInviteConsumedRes.status, 409);
        const invite3After = await ClientProspectInvitation.findById(invite3.invitationId);
        assert.equal(invite3After.status, 'pending');
    });

    const uploadAndConfirmTrainerAvatar = async (
        token,
        { fileName = 'edit-avatar.jpg', contentType = 'image/jpeg', bytes = VALID_JPEG_BYTES } = {}
    ) => {
        const intent = await apiJson('POST', '/clients/avatar-upload-intents', {
            token,
            body: { fileName, contentType, size: bytes.length },
        });
        assert.equal(intent.status, 201);
        const { uploadId } = intent.json.data;
        await putMockObject(uploadId, { contentType, size: bytes.length, bytes });
        const confirm = await apiJson('POST', `/clients/avatar-upload-intents/${uploadId}/confirm`, {
            token,
        });
        assert.equal(confirm.status, 200);
        return uploadId;
    };

    await check('5. PUT /clients/:id persists new & replaced avatar, returns signed URL, and preserves existing avatar when omitted or null', async () => {
        // Start with existing clientUser (no avatar initially)
        const initialStored = await User.findById(clientUser._id).select('+avatarKey');
        assert.equal(initialStored.avatarKey, null);

        // 5a. Update client with a new confirmed JPEG avatar alongside personal fields
        const firstUploadId = await uploadAndConfirmTrainerAvatar(tokenA, {
            fileName: 'first-edit.jpg',
            contentType: 'image/jpeg',
            bytes: VALID_JPEG_BYTES,
        });
        const firstUpdate = await apiJson('PUT', `/clients/${clientUser._id}`, {
            token: tokenA,
            body: {
                firstName: 'Edited',
                currentWeight: 79,
                avatarUploadId: firstUploadId,
            },
        });
        assert.equal(firstUpdate.status, 200);
        assert.equal(firstUpdate.json.data.firstName, 'Edited');
        assert.equal(firstUpdate.json.data.currentWeight, 79);
        assert.equal('avatarKey' in firstUpdate.json.data, false);
        assert.ok(firstUpdate.json.data.avatarUrl);
        assert.equal(firstUpdate.json.data.avatar, firstUpdate.json.data.avatarUrl);
        assert.ok(firstUpdate.json.data.avatarUrlExpiresAt);
        assert.ok(
            firstUpdate.json.data.avatarUrl.includes(encodeURIComponent(firstUploadId)),
            'Update response must sign the newly saved avatar key'
        );

        const expectedFirstKey = `profile-avatars/trainer/${trainerA._id}/${firstUploadId}.jpg`;
        const storedAfterFirst = await User.findById(clientUser._id).select('+avatarKey');
        assert.equal(storedAfterFirst.avatarKey, expectedFirstKey);

        const firstUploadDoc = await AvatarUpload.findOne({ uploadId: firstUploadId });
        assert.equal(firstUploadDoc.status, 'consumed');
        assert.equal(String(firstUploadDoc.consumedByUserId), String(clientUser._id));

        // GET /clients/:id matches update response contract
        const detailAfterFirst = await apiJson('GET', `/clients/${clientUser._id}`, { token: tokenA });
        assert.equal(detailAfterFirst.status, 200);
        assert.ok(detailAfterFirst.json.data.avatarUrl.includes(encodeURIComponent(firstUploadId)));
        assert.equal('avatarKey' in detailAfterFirst.json.data, false);

        // 5b. Updating other profile fields WITHOUT avatarUploadId preserves existing avatar
        const updateWithoutAvatar = await apiJson('PUT', `/clients/${clientUser._id}`, {
            token: tokenA,
            body: { lastName: 'StillHasAvatar' },
        });
        assert.equal(updateWithoutAvatar.status, 200);
        assert.equal(updateWithoutAvatar.json.data.lastName, 'StillHasAvatar');
        assert.ok(
            updateWithoutAvatar.json.data.avatarUrl?.includes(encodeURIComponent(firstUploadId)),
            'Existing avatarUrl must remain in update response when avatarUploadId is omitted'
        );
        const storedAfterOmitted = await User.findById(clientUser._id).select('+avatarKey');
        assert.equal(storedAfterOmitted.avatarKey, expectedFirstKey);

        // 5c. Updating other profile fields with avatarUploadId: null also preserves existing avatar
        const updateWithNullAvatar = await apiJson('PUT', `/clients/${clientUser._id}`, {
            token: tokenA,
            body: { additionalNotes: 'keep avatar', avatarUploadId: null },
        });
        assert.equal(updateWithNullAvatar.status, 200);
        assert.equal(updateWithNullAvatar.json.data.additionalNotes, 'keep avatar');
        assert.ok(
            updateWithNullAvatar.json.data.avatarUrl?.includes(encodeURIComponent(firstUploadId)),
            'Existing avatarUrl must remain when avatarUploadId is null'
        );
        const storedAfterNull = await User.findById(clientUser._id).select('+avatarKey');
        assert.equal(storedAfterNull.avatarKey, expectedFirstKey);

        // 5d. Explicitly replacing avatar (avatarUploadId-only payload) updates stored key & response
        const secondUploadId = await uploadAndConfirmTrainerAvatar(tokenA, {
            fileName: 'replacement.png',
            contentType: 'image/png',
            bytes: VALID_PNG_BYTES,
        });
        const replaceUpdate = await apiJson('PUT', `/clients/${clientUser._id}`, {
            token: tokenA,
            body: { avatarUploadId: secondUploadId },
        });
        assert.equal(replaceUpdate.status, 200);
        assert.equal('avatarKey' in replaceUpdate.json.data, false);
        assert.ok(
            replaceUpdate.json.data.avatarUrl?.includes(encodeURIComponent(secondUploadId)),
            'Replacement response must return the new avatar URL, not the previous one'
        );
        assert.equal(
            replaceUpdate.json.data.avatarUrl.includes(encodeURIComponent(firstUploadId)),
            false
        );

        const expectedSecondKey = `profile-avatars/trainer/${trainerA._id}/${secondUploadId}.png`;
        const storedAfterReplace = await User.findById(clientUser._id).select('+avatarKey');
        assert.equal(storedAfterReplace.avatarKey, expectedSecondKey);

        const secondUploadDoc = await AvatarUpload.findOne({ uploadId: secondUploadId });
        assert.equal(secondUploadDoc.status, 'consumed');
        assert.equal(String(secondUploadDoc.consumedByUserId), String(clientUser._id));
    });

    await check('6. PUT /clients/:id avatar validation, single-consumption, and failure preservation', async () => {
        const beforeUser = await User.findById(clientUser._id).select('+avatarKey');
        const currentKey = beforeUser.avatarKey;
        assert.ok(currentKey, 'Expected clientUser to have an existing avatarKey from check 5');

        // Invalid avatarUploadId formats rejected 400 by Joi
        for (const badValue of ['', 'not-a-uuid', 'https://example.com/avatar.jpg', 12345]) {
            const badRes = await apiJson('PUT', `/clients/${clientUser._id}`, {
                token: tokenA,
                body: { firstName: 'ShouldFail', avatarUploadId: badValue },
            });
            assert.equal(badRes.status, 400, `Expected 400 for invalid avatarUploadId=${JSON.stringify(badValue)}`);
        }

        // Unknown UUID rejected 404
        const unknownRes = await apiJson('PUT', `/clients/${clientUser._id}`, {
            token: tokenA,
            body: { avatarUploadId: crypto.randomUUID() },
        });
        assert.equal(unknownRes.status, 404);

        // Unconfirmed upload rejected 409
        const pendingIntent = await apiJson('POST', '/clients/avatar-upload-intents', {
            token: tokenA,
            body: { fileName: 'pending.jpg', contentType: 'image/jpeg', size: VALID_JPEG_BYTES.length },
        });
        assert.equal(pendingIntent.status, 201);
        const pendingRes = await apiJson('PUT', `/clients/${clientUser._id}`, {
            token: tokenA,
            body: { avatarUploadId: pendingIntent.json.data.uploadId },
        });
        assert.equal(pendingRes.status, 409);

        // Direct avatarKey/avatarUrl injection is stripped and cannot overwrite stored avatarKey
        const rawOnlyRes = await apiJson('PUT', `/clients/${clientUser._id}`, {
            token: tokenA,
            body: { avatarKey: `profile-avatars/trainer/${trainerA._id}/${crypto.randomUUID()}.jpg` },
        });
        assert.equal(rawOnlyRes.status, 400);

        // Failed validation on another field (invalid injuryAreaOptionIds) leaves confirmed upload unconsumed
        const reusableUploadId = await uploadAndConfirmTrainerAvatar(tokenA, {
            fileName: 'reusable-after-fail.jpg',
        });
        const failedUpdate = await apiJson('PUT', `/clients/${clientUser._id}`, {
            token: tokenA,
            body: {
                avatarUploadId: reusableUploadId,
                injuryAreaOptionIds: [new mongoose.Types.ObjectId().toString()],
            },
        });
        assert.equal(failedUpdate.status, 400);
        const uploadAfterFail = await AvatarUpload.findOne({ uploadId: reusableUploadId });
        assert.equal(uploadAfterFail.status, 'confirmed');
        assert.equal(uploadAfterFail.consumedAt, null);

        // Already-consumed upload cannot be reused in another PUT /clients/:id
        const okReuse = await apiJson('PUT', `/clients/${clientUser._id}`, {
            token: tokenA,
            body: { avatarUploadId: reusableUploadId },
        });
        assert.equal(okReuse.status, 200);
        const secondUse = await apiJson('PUT', `/clients/${clientUser._id}`, {
            token: tokenA,
            body: { avatarUploadId: reusableUploadId },
        });
        assert.equal(secondUse.status, 409);
    });

    await check('7. PUT /clients/:id enforces authorization and upload ownership isolation', async () => {
        const beforeUser = await User.findById(clientUser._id).select('+avatarKey');
        const originalKey = beforeUser.avatarKey;

        const trainerBUploadId = await uploadAndConfirmTrainerAvatar(tokenB, {
            fileName: 'trainer-b.jpg',
        });

        // Unauthenticated request -> 401
        const unauthRes = await apiJson('PUT', `/clients/${clientUser._id}`, {
            body: { avatarUploadId: trainerBUploadId },
        });
        assert.equal(unauthRes.status, 401);

        // Client role cannot call PUT /clients/:id -> 403
        const clientRoleRes = await apiJson('PUT', `/clients/${clientUser._id}`, {
            token: clientToken,
            body: { avatarUploadId: trainerBUploadId },
        });
        assert.equal(clientRoleRes.status, 403);

        // Trainer B cannot update Trainer A's client profile image -> 403
        const crossClientRes = await apiJson('PUT', `/clients/${clientUser._id}`, {
            token: tokenB,
            body: { avatarUploadId: trainerBUploadId },
        });
        assert.equal(crossClientRes.status, 403);

        // Trainer B's upload was not consumed by the denied request
        const trainerBUploadAfterDenied = await AvatarUpload.findOne({ uploadId: trainerBUploadId });
        assert.equal(trainerBUploadAfterDenied.status, 'confirmed');

        // Trainer A cannot attach Trainer B's upload to Trainer A's own client -> 403
        const crossUploadRes = await apiJson('PUT', `/clients/${clientUser._id}`, {
            token: tokenA,
            body: { avatarUploadId: trainerBUploadId },
        });
        assert.equal(crossUploadRes.status, 403);

        // Trainer A cannot attach a prospect-scoped upload via PUT /clients/:id -> 403
        const inviteForEdit = await createInvite(tokenA, 'EditScope');
        const prospectIntent = await apiJson(
            'POST',
            `/client-prospect-invitations/${inviteForEdit.token}/avatar-upload-intents`,
            { body: { fileName: 'prospect.jpg', contentType: 'image/jpeg', size: VALID_JPEG_BYTES.length } }
        );
        assert.equal(prospectIntent.status, 201);
        const prospectEditUploadId = prospectIntent.json.data.uploadId;
        await putMockObject(prospectEditUploadId, {
            contentType: 'image/jpeg',
            size: VALID_JPEG_BYTES.length,
            bytes: VALID_JPEG_BYTES,
        });
        assert.equal(
            (await apiJson(
                'POST',
                `/client-prospect-invitations/${inviteForEdit.token}/avatar-upload-intents/${prospectEditUploadId}/confirm`
            )).status,
            200
        );
        const crossScopeRes = await apiJson('PUT', `/clients/${clientUser._id}`, {
            token: tokenA,
            body: { avatarUploadId: prospectEditUploadId },
        });
        assert.equal(crossScopeRes.status, 403);

        // Confirm client's avatarKey was never modified by any unauthorized attempt
        const afterUser = await User.findById(clientUser._id).select('+avatarKey');
        assert.equal(afterUser.avatarKey, originalKey);
    });
} finally {
    Object.assign(config.r2, originalR2Config);
    r2Storage.generatePresignedAvatarPutUrl = originalR2.generatePresignedAvatarPutUrl;
    r2Storage.headObject = originalR2.headObject;
    r2Storage.getObjectBytes = originalR2.getObjectBytes;
    r2Storage.generatePresignedGetUrl = originalR2.generatePresignedGetUrl;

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
