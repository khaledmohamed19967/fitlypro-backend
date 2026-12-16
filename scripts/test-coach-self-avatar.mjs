/**
 * Coach self avatar upload (Testing DB, mocked R2).
 * node scripts/test-coach-self-avatar.mjs --target=testing
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import mongoose from 'mongoose';
import config from '../src/config/index.js';
import app from '../src/app.js';
import User from '../src/modules/users/user.model.js';
import AvatarUpload from '../src/modules/avatars/avatar-upload.model.js';
import r2Storage from '../src/integrations/cloudflare-r2/r2.storage.js';
import { ApiError } from '../src/utils/ApiError.js';
import { AVATAR_MAX_SIZE_BYTES } from '../src/modules/avatars/avatar-upload.constants.js';

const TESTING_HOST = 'fitlyflow-testing.skptcvb.mongodb.net';
const suffix = crypto.randomUUID();
const testDatabaseName = `ffselfav-${suffix.replaceAll('-', '').slice(0, 12)}`;
const results = [];
const objectStore = new Map();
const deletedKeys = [];
const originalR2 = { ...config.r2 };
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);

let server;
let apiBase;
let trainer;
let otherTrainer;
let clientUser;
let adminUser;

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
    if (!process.argv.includes('--target=testing')) throw new Error('Refusing without --target=testing');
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
    Object.assign(config.r2, {
        accountId: '1234567890abcdef1234567890abcdef',
        accessKeyId: 'mock-access-key',
        secretAccessKey: 'mock-secret-key',
        bucketName: 'mock-private-bucket',
        endpoint: null,
        region: 'auto',
    });
    r2Storage.generatePresignedAvatarPutUrl = async ({ key, uploadId, contentType, expiresIn = 300 }) => ({
        url: `https://mock-r2.example/put/${encodeURIComponent(key)}`,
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
        if (!entry) throw new ApiError(404, 'R2 object not found');
        return { key, contentType: entry.contentType, contentLength: entry.size, etag: '"etag"', metadata: entry.metadata };
    };
    r2Storage.getObjectBytes = async ({ key }) => {
        const entry = objectStore.get(key);
        if (!entry) throw new ApiError(404, 'R2 object not found');
        return entry.bytes;
    };
    r2Storage.generatePresignedGetUrl = async ({ key }) => ({
        url: `https://mock-r2.example/get/${encodeURIComponent(key)}`,
        expiresIn: 300,
        expiresAt: new Date(Date.now() + 300000).toISOString(),
    });
    r2Storage.deleteObject = async ({ key }) => {
        deletedKeys.push(key);
        objectStore.delete(key);
        return { key, deleted: true };
    };
};

const api = async (method, path, { token, body } = {}) => {
    const headers = {};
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

const stage = async (uploadId, bytes = JPEG) => {
    const record = await AvatarUpload.findOne({ uploadId });
    objectStore.set(record.objectKey, {
        contentType: record.expectedContentType,
        size: record.expectedSize,
        bytes,
        metadata: { 'upload-attempt-id': uploadId },
    });
    return record;
};

try {
    const uri = await verifyTarget();
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000 });
    await Promise.all([User.init(), AvatarUpload.init()]);
    installMocks();
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    apiBase = `http://127.0.0.1:${server.address().port}/api/v1`;

    trainer = await User.create({
        firstName: 'Coach', lastName: 'Self', email: `coach-self-${suffix}@example.com`,
        password: 'Password123!', role: 'trainer',
    });
    otherTrainer = await User.create({
        firstName: 'Other', lastName: 'Coach', email: `coach-other-${suffix}@example.com`,
        password: 'Password123!', role: 'trainer',
    });
    clientUser = await User.create({
        firstName: 'Client', lastName: 'User', email: `client-self-${suffix}@example.com`,
        password: 'Password123!', role: 'client', trainer: trainer._id,
    });
    adminUser = await User.create({
        firstName: 'Admin', lastName: 'User', email: `admin-self-${suffix}@example.com`,
        password: 'Password123!', role: 'admin',
    });
    const token = trainer.generateAuthToken();
    const otherToken = otherTrainer.generateAuthToken();
    const body = { fileName: 'profile.jpg', contentType: 'image/jpeg', size: JPEG.length };

    await check('Trainer creates a trainer_self intent under profile-avatars/self', async () => {
        const res = await api('POST', '/auth/me/avatar-upload-intents', { token, body });
        assert.equal(res.status, 201);
        assert.equal(res.json.data.method, 'PUT');
        assert.ok(res.json.data.uploadUrl);
        assert.equal(JSON.stringify(res.json).includes('secret'), false);
        const record = await AvatarUpload.findOne({ uploadId: res.json.data.uploadId });
        assert.equal(record.scope, 'trainer_self');
        assert.equal(String(record.trainerId), String(trainer._id));
        assert.match(record.objectKey, new RegExp(`^profile-avatars/self/${trainer._id}/`));
        assert.equal(JSON.stringify(res.json.data).includes(record.objectKey), false);
    });

    await check('Client and admin cannot create a coach self intent', async () => {
        const clientRes = await api('POST', '/auth/me/avatar-upload-intents', {
            token: clientUser.generateAuthToken(), body,
        });
        const adminRes = await api('POST', '/auth/me/avatar-upload-intents', {
            token: adminUser.generateAuthToken(), body,
        });
        assert.equal(clientRes.status, 403);
        assert.equal(adminRes.status, 403);
    });

    await check('Unsupported type and oversize files are rejected', async () => {
        const typeRes = await api('POST', '/auth/me/avatar-upload-intents', {
            token, body: { ...body, fileName: 'a.gif', contentType: 'image/gif' },
        });
        const sizeRes = await api('POST', '/auth/me/avatar-upload-intents', {
            token, body: { ...body, size: AVATAR_MAX_SIZE_BYTES + 1 },
        });
        assert.equal(typeRes.status, 400);
        assert.equal(sizeRes.status, 400);
    });

    await check('Confirm assigns the avatar and GET /auth/me returns a signed URL without avatarKey', async () => {
        const intent = await api('POST', '/auth/me/avatar-upload-intents', { token, body });
        await stage(intent.json.data.uploadId);
        const confirmed = await api('POST', `/auth/me/avatar-upload-intents/${intent.json.data.uploadId}/confirm`, { token });
        assert.equal(confirmed.status, 200);
        assert.ok(confirmed.json.data.avatarUrl?.includes('mock-r2.example/get'));
        assert.equal(JSON.stringify(confirmed.json).includes('avatarKey'), false);
        assert.equal(JSON.stringify(confirmed.json).includes('profile-avatars/'), false);
        const me = await api('GET', '/auth/me', { token });
        assert.equal(me.json.data.avatarUrl, confirmed.json.data.avatarUrl);
        const stored = await User.findById(trainer._id).select('+avatarKey');
        assert.match(stored.avatarKey, /^profile-avatars\/self\//);
    });

    await check('Duplicate confirm of the assigned upload is idempotent', async () => {
        const stored = await User.findById(trainer._id).select('+avatarKey');
        const upload = await AvatarUpload.findOne({ objectKey: stored.avatarKey });
        const again = await api('POST', `/auth/me/avatar-upload-intents/${upload.uploadId}/confirm`, { token });
        assert.equal(again.status, 200);
        assert.ok(again.json.data.avatarUrl);
    });

    await check('Another trainer and a client-scoped upload cannot be confirmed', async () => {
        const intent = await api('POST', '/auth/me/avatar-upload-intents', { token, body });
        await stage(intent.json.data.uploadId);
        const foreign = await api('POST', `/auth/me/avatar-upload-intents/${intent.json.data.uploadId}/confirm`, { token: otherToken });
        assert.equal(foreign.status, 403);
        const clientIntent = await api('POST', '/clients/avatar-upload-intents', { token, body });
        assert.equal(clientIntent.status, 201);
        const clientRecord = await AvatarUpload.findOne({ uploadId: clientIntent.json.data.uploadId });
        assert.equal(clientRecord.scope, 'trainer_client_create');
        assert.match(clientRecord.objectKey, /^profile-avatars\/trainer\//);
        await stage(clientIntent.json.data.uploadId);
        const wrongScope = await api('POST', `/auth/me/avatar-upload-intents/${clientIntent.json.data.uploadId}/confirm`, { token });
        assert.equal(wrongScope.status, 403);
    });

    await check('Expired intent and invalid bytes are rejected', async () => {
        const expired = await api('POST', '/auth/me/avatar-upload-intents', { token, body });
        await AvatarUpload.updateOne({ uploadId: expired.json.data.uploadId }, { $set: { status: 'expired' } });
        const expiredRes = await api('POST', `/auth/me/avatar-upload-intents/${expired.json.data.uploadId}/confirm`, { token });
        assert.equal(expiredRes.status, 410);
        const bad = await api('POST', '/auth/me/avatar-upload-intents', { token, body });
        await stage(bad.json.data.uploadId, Buffer.from('not-an-image!!!!'));
        const badRes = await api('POST', `/auth/me/avatar-upload-intents/${bad.json.data.uploadId}/confirm`, { token });
        assert.equal(badRes.status, 422);
    });

    await check('Replacement deletes the previous object only after save', async () => {
        const before = await User.findById(trainer._id).select('+avatarKey');
        const previous = before.avatarKey;
        deletedKeys.length = 0;
        const intent = await api('POST', '/auth/me/avatar-upload-intents', { token, body });
        const record = await stage(intent.json.data.uploadId);
        const originalDelete = r2Storage.deleteObject;
        let deleteStarted = false;
        r2Storage.deleteObject = async (args) => {
            deleteStarted = true;
            const current = await User.findById(trainer._id).select('+avatarKey');
            assert.equal(current.avatarKey, record.objectKey);
            assert.notEqual(current.avatarKey, previous);
            return originalDelete(args);
        };
        const res = await api('POST', `/auth/me/avatar-upload-intents/${intent.json.data.uploadId}/confirm`, { token });
        r2Storage.deleteObject = originalDelete;
        assert.equal(res.status, 200);
        assert.equal(deleteStarted, true);
        assert.deepEqual(deletedKeys, [previous]);
        assert.equal(objectStore.has(record.objectKey), true);
    });

    await check('Failed persistence keeps the previous avatar and releases the claim', async () => {
        const before = await User.findById(trainer._id).select('+avatarKey');
        const intent = await api('POST', '/auth/me/avatar-upload-intents', { token, body });
        await stage(intent.json.data.uploadId);
        const originalSave = User.prototype.save;
        User.prototype.save = async function saveOnce(...args) {
            if (this.isModified('avatarKey')) {
                User.prototype.save = originalSave;
                throw new Error('simulated save failure');
            }
            return originalSave.apply(this, args);
        };
        const res = await api('POST', `/auth/me/avatar-upload-intents/${intent.json.data.uploadId}/confirm`, { token });
        User.prototype.save = originalSave;
        assert.notEqual(res.status, 200);
        const after = await User.findById(trainer._id).select('+avatarKey');
        assert.equal(after.avatarKey, before.avatarKey);
        const upload = await AvatarUpload.findOne({ uploadId: intent.json.data.uploadId });
        assert.equal(upload.status, 'confirmed');
    });

    await check('Failed cleanup does not roll back a successful assignment', async () => {
        const intent = await api('POST', '/auth/me/avatar-upload-intents', { token, body });
        const record = await stage(intent.json.data.uploadId);
        const originalDelete = r2Storage.deleteObject;
        r2Storage.deleteObject = async () => { throw new ApiError(502, 'cleanup failed'); };
        const res = await api('POST', `/auth/me/avatar-upload-intents/${intent.json.data.uploadId}/confirm`, { token });
        r2Storage.deleteObject = originalDelete;
        assert.equal(res.status, 200);
        const after = await User.findById(trainer._id).select('+avatarKey');
        assert.equal(after.avatarKey, record.objectKey);
    });

    await check('Concurrent replacements leave one assigned key and do not delete it', async () => {
        const first = await api('POST', '/auth/me/avatar-upload-intents', { token, body });
        const second = await api('POST', '/auth/me/avatar-upload-intents', { token, body });
        const a = await stage(first.json.data.uploadId);
        const b = await stage(second.json.data.uploadId);
        deletedKeys.length = 0;
        const [left, right] = await Promise.all([
            api('POST', `/auth/me/avatar-upload-intents/${first.json.data.uploadId}/confirm`, { token }),
            api('POST', `/auth/me/avatar-upload-intents/${second.json.data.uploadId}/confirm`, { token }),
        ]);
        assert.ok([left.status, right.status].includes(200));
        const after = await User.findById(trainer._id).select('+avatarKey');
        assert.ok([a.objectKey, b.objectKey].includes(after.avatarKey));
        assert.equal(deletedKeys.includes(after.avatarKey), false);
        assert.equal(objectStore.has(after.avatarKey), true);
    });

    await check('Clear removes the avatar after save and is safe when already empty', async () => {
        const before = await User.findById(trainer._id).select('+avatarKey');
        deletedKeys.length = 0;
        const cleared = await api('DELETE', '/auth/me/avatar', { token });
        assert.equal(cleared.status, 200);
        assert.equal(cleared.json.data.avatarUrl, null);
        assert.deepEqual(deletedKeys, [before.avatarKey]);
        const again = await api('DELETE', '/auth/me/avatar', { token });
        assert.equal(again.status, 200);
        assert.equal(again.json.data.avatar, null);
        const stored = await User.findById(trainer._id).select('+avatarKey');
        assert.equal(stored.avatarKey, null);
    });

    await check('Profile name update still works without touching avatar fields', async () => {
        const res = await api('PUT', '/auth/me', { token, body: { firstName: 'Coachrenamed' } });
        assert.equal(res.status, 200);
        assert.equal(res.json.data.firstName, 'Coachrenamed');
        assert.equal(res.json.data.avatarUrl, null);
    });

    await check('Existing client and prospect key shapes remain valid on the user model', async () => {
        const clientKey = `profile-avatars/trainer/${trainer._id}/${crypto.randomUUID()}.jpg`;
        const prospectKey = `profile-avatars/prospect/${new mongoose.Types.ObjectId()}/${crypto.randomUUID()}.png`;
        clientUser.avatarKey = clientKey;
        await clientUser.save();
        const prospectUser = await User.create({
            firstName: 'Prospect', lastName: 'Key', email: `prospect-key-${suffix}@example.com`,
            password: 'Password123!', role: 'client', avatarKey: prospectKey,
        });
        assert.equal((await User.findById(clientUser._id).select('+avatarKey')).avatarKey, clientKey);
        assert.equal((await User.findById(prospectUser._id).select('+avatarKey')).avatarKey, prospectKey);
    });
} catch (error) {
    console.error(error);
    results.push(false);
} finally {
    Object.assign(config.r2, originalR2);
    if (server) await new Promise((resolve) => server.close(resolve));
    if (mongoose.connection.readyState === 1) {
        await mongoose.connection.dropDatabase().catch(() => {});
        await mongoose.disconnect();
    }
}

const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
