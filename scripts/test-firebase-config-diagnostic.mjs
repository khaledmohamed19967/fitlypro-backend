/**
 * Firebase configuration diagnostic tests.
 * Uses isolated child processes. Does not send FCM or touch Production.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const validAccount = {
    type: 'service_account',
    project_id: 'fitlyflow-diagnostic-project',
    client_email: 'fcm-diagnostic@example.invalid',
    private_key: pem,
};
const SECRET_MARKERS = [
    validAccount.project_id,
    validAccount.client_email,
    'BEGIN PRIVATE KEY',
    pem.slice(40, 80),
];

const isolatedEnv = (overrides = {}) => ({
    ...process.env,
    NODE_ENV: 'test',
    APP_NODE_ENV: 'test',
    FIREBASE_PROJECT_ID: '',
    FIREBASE_CLIENT_EMAIL: '',
    FIREBASE_PRIVATE_KEY: '',
    FIREBASE_SERVICE_ACCOUNT_JSON: '',
    ...overrides,
});

const runInspect = (overrides = {}) => {
    const result = spawnSync(
        process.execPath,
        [
            '--input-type=module',
            '-e',
            "import { inspectFirebaseConfiguration } from './src/integrations/firebase/admin.js'; process.stdout.write(JSON.stringify(inspectFirebaseConfiguration()));",
        ],
        {
            cwd: process.cwd(),
            encoding: 'utf8',
            env: isolatedEnv(overrides),
        }
    );
    assert.equal(result.status, 0, result.stderr);
    const marker = '{"serviceAccountJsonExists"';
    const jsonStart = result.stdout.lastIndexOf(marker);
    assert.notEqual(jsonStart, -1, result.stdout);
    const report = JSON.parse(result.stdout.slice(jsonStart));
    const serialized = JSON.stringify(report);
    for (const marker of SECRET_MARKERS) {
        assert.equal(serialized.includes(marker), false);
    }
    return report;
};

const assertRequiredFields = (report, expected) => {
    for (const field of ['project_id', 'client_email', 'private_key']) {
        assert.equal(report.requiredFields[field].exists, expected[field].exists);
        assert.equal(report.requiredFields[field].nonEmptyString, expected[field].nonEmptyString);
    }
};

test('valid service-account JSON initializes Firebase Admin without exposing secrets', () => {
    const report = runInspect({
        FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify(validAccount),
    });
    assert.equal(report.serviceAccountJsonExists, true);
    assert.equal(report.serviceAccountJsonNonEmpty, true);
    assert.equal(report.parsesAsJson, true);
    assertRequiredFields(report, {
        project_id: { exists: true, nonEmptyString: true },
        client_email: { exists: true, nonEmptyString: true },
        private_key: { exists: true, nonEmptyString: true },
    });
    assert.equal(report.initializationSucceeded, true);
    assert.equal(report.messagingAvailable, true);
    assert.equal(report.errorCode, null);
});

test('missing service-account JSON reports absence and failed initialization', () => {
    const report = runInspect();
    assert.equal(report.serviceAccountJsonExists, true);
    assert.equal(report.serviceAccountJsonNonEmpty, false);
    assert.equal(report.parsesAsJson, false);
    assertRequiredFields(report, {
        project_id: { exists: false, nonEmptyString: false },
        client_email: { exists: false, nonEmptyString: false },
        private_key: { exists: false, nonEmptyString: false },
    });
    assert.equal(report.initializationSucceeded, false);
    assert.equal(report.messagingAvailable, false);
    assert.equal(report.errorCode, 'missing');
});

test('malformed service-account JSON fails parse and initialization', () => {
    const report = runInspect({
        FIREBASE_SERVICE_ACCOUNT_JSON: '{not-valid-json',
    });
    assert.equal(report.serviceAccountJsonExists, true);
    assert.equal(report.serviceAccountJsonNonEmpty, true);
    assert.equal(report.parsesAsJson, false);
    assertRequiredFields(report, {
        project_id: { exists: false, nonEmptyString: false },
        client_email: { exists: false, nonEmptyString: false },
        private_key: { exists: false, nonEmptyString: false },
    });
    assert.equal(report.initializationSucceeded, false);
    assert.equal(report.messagingAvailable, false);
    assert.equal(report.errorCode, 'invalid_json');
});

test('incomplete service-account JSON reports missing required fields', () => {
    const report = runInspect({
        FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({
            project_id: validAccount.project_id,
            client_email: '',
        }),
    });
    assert.equal(report.serviceAccountJsonExists, true);
    assert.equal(report.serviceAccountJsonNonEmpty, true);
    assert.equal(report.parsesAsJson, true);
    assertRequiredFields(report, {
        project_id: { exists: true, nonEmptyString: true },
        client_email: { exists: true, nonEmptyString: false },
        private_key: { exists: false, nonEmptyString: false },
    });
    assert.equal(report.initializationSucceeded, false);
    assert.equal(report.messagingAvailable, false);
    assert.equal(report.errorCode, 'incomplete');
});

test('diagnostic HTTP route stays cron-protected and returns only safe status fields', async () => {
    process.env.CRON_SECRET = 'firebase-diagnostic-test-secret';
    delete process.env.NOTIFICATION_CRON_SECRET;

    const { inspectFirebaseConfig } = await import(
        '../src/modules/notifications/notification.controller.js'
    );

    const invoke = (authorization) =>
        new Promise((resolve, reject) => {
            const req = {
                get(name) {
                    if (String(name).toLowerCase() === 'authorization') return authorization || '';
                    return '';
                },
            };
            const res = {
                statusCode: 200,
                body: null,
                status(code) {
                    this.statusCode = code;
                    return this;
                },
                json(payload) {
                    this.body = payload;
                    resolve(this);
                    return this;
                },
            };
            inspectFirebaseConfig(req, res, (error) => {
                if (error) {
                    resolve({ statusCode: error.statusCode, body: { message: error.message } });
                    return;
                }
                reject(new Error('Diagnostic handler completed without a response'));
            });
        });

    const missing = await invoke('');
    assert.equal(missing.statusCode, 401);

    const invalid = await invoke('Bearer wrong-secret');
    assert.equal(invalid.statusCode, 401);

    const accepted = await invoke('Bearer firebase-diagnostic-test-secret');
    assert.equal(accepted.statusCode, 200);
    const data = accepted.body.data;
    assert.equal(typeof data.serviceAccountJsonExists, 'boolean');
    assert.equal(typeof data.serviceAccountJsonNonEmpty, 'boolean');
    assert.equal(typeof data.parsesAsJson, 'boolean');
    assert.equal(typeof data.initializationSucceeded, 'boolean');
    assert.equal(typeof data.messagingAvailable, 'boolean');
    const serialized = JSON.stringify(accepted.body);
    for (const marker of SECRET_MARKERS) {
        assert.equal(serialized.includes(marker), false);
    }
    assert.equal(serialized.includes('firebase-diagnostic-test-secret'), false);
});
