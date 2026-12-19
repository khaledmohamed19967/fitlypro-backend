import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';

// Keep this check independent of any local developer service-account values.
for (const name of [
    'FIREBASE_PROJECT_ID',
    'FIREBASE_CLIENT_EMAIL',
    'FIREBASE_PRIVATE_KEY',
    'FIREBASE_SERVICE_ACCOUNT_JSON',
]) process.env[name] = '';
process.env.FCM_TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
process.env.FIREBASE_PROJECT_ID = 'fitlyflow-test-project';
process.env.FIREBASE_CLIENT_EMAIL = 'fcm-test@example.invalid';
process.env.FIREBASE_PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

const [
    { getFirebaseMessaging },
    { decryptDeviceToken, encryptDeviceToken },
    { safeClickPath },
    { validateRegisterDevice },
] = await Promise.all([
    import('../src/integrations/firebase/admin.js'),
    import('../src/modules/notifications/device-token.crypto.js'),
    import('../src/modules/notifications/notification.service.js'),
    import('../src/modules/notifications/notification.validator.js'),
]);

test('Firebase Admin safely remains unavailable when credentials are missing', () => {
    const result = spawnSync(
        process.execPath,
        [
            '--input-type=module',
            '-e',
            "import assert from 'node:assert/strict'; import { getFirebaseMessaging } from './src/integrations/firebase/admin.js'; assert.throws(() => getFirebaseMessaging(), (error) => error?.statusCode === 503);",
        ],
        {
            cwd: process.cwd(),
            encoding: 'utf8',
            env: {
                ...process.env,
                FIREBASE_PROJECT_ID: '',
                FIREBASE_CLIENT_EMAIL: '',
                FIREBASE_PRIVATE_KEY: '',
                FIREBASE_SERVICE_ACCOUNT_JSON: '',
            },
        }
    );
    assert.equal(result.status, 0, result.stderr);
});

test('Firebase Admin reuses one initialized messaging client', () => {
    const messaging = getFirebaseMessaging();
    assert.ok(messaging);
    assert.strictEqual(getFirebaseMessaging(), messaging);
});

test('notification click actions accept only same-origin application paths', () => {
    assert.equal(safeClickPath('/client/workouts?tab=today'), '/client/workouts?tab=today');
    assert.equal(safeClickPath('https://example.com/path'), '/');
    assert.equal(safeClickPath('//example.com/path'), '/');
    assert.equal(safeClickPath('javascript:alert(1)'), '/');
});

test('FCM tokens are encrypted at rest and decrypt to the original token', () => {
    const token = 'test-token-' + 'a'.repeat(40);
    const encrypted = encryptDeviceToken(token);
    assert.notEqual(encrypted.encryptedToken, token);
    assert.equal(decryptDeviceToken(encrypted), token);
});

test('device registration validation requires a plausible token and known platform', () => {
    assert.equal(validateRegisterDevice.validate({ token: 'a'.repeat(40) }).error, undefined);
    assert.ok(validateRegisterDevice.validate({ token: 'short' }).error);
    assert.ok(validateRegisterDevice.validate({ token: 'a'.repeat(40), platform: 'other' }).error);
});

