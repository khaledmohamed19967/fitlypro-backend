/**
 * Restricted FCM smoke-test checks.
 * Uses mocks only. Does not send FCM, run the worker, or touch Production data.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
    FCM_SMOKE_TEST_TRAINER_ID,
    FCM_SMOKE_TEST_TYPE,
    sendHardcodedTrainerFcmSmokeTest,
} from '../src/modules/notifications/notification.fcm-smoke.service.js';

const OTHER_USER_ID = '64aaaaaaaaaaaaaaaaaaaaaa';
const TRAINER_TOKEN = 'trainer-device-token-' + 'a'.repeat(24);
const OTHER_TOKEN = 'other-user-device-token-' + 'b'.repeat(24);

const invokeSmokeHandler = async (authorization) => {
    process.env.CRON_SECRET = 'fcm-smoke-test-secret';
    delete process.env.NOTIFICATION_CRON_SECRET;

    const { sendTrainerFcmSmokeTest } = await import(
        '../src/modules/notifications/notification.controller.js'
    );

    return new Promise((resolve, reject) => {
        const req = {
            body: { userId: OTHER_USER_ID, trainerId: OTHER_USER_ID },
            params: { userId: OTHER_USER_ID },
            query: { userId: OTHER_USER_ID },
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
        sendTrainerFcmSmokeTest(req, res, (error) => {
            if (error) {
                resolve({ statusCode: error.statusCode, body: { message: error.message } });
                return;
            }
            reject(new Error('Smoke-test handler completed without a response'));
        });
    });
};

test('unauthorized smoke-test requests fail before any send', async () => {
    const missing = await invokeSmokeHandler('');
    assert.equal(missing.statusCode, 401);

    const invalid = await invokeSmokeHandler('Bearer wrong-secret');
    assert.equal(invalid.statusCode, 401);
});

test('smoke test loads only the hardcoded trainer devices and ignores other users', async () => {
    const queriedUsers = [];
    const sentTokens = [];
    const writes = [];

    const userModel = {
        findById(id) {
            assert.equal(String(id), FCM_SMOKE_TEST_TRAINER_ID);
            return {
                select() {
                    return {
                        lean: async () => ({ role: 'trainer', isActive: true }),
                    };
                },
            };
        },
    };

    const deviceTokenModel = {
        find(query) {
            queriedUsers.push(String(query.user));
            const recordsByUser = {
                [FCM_SMOKE_TEST_TRAINER_ID]: [
                    { _id: 'trainer-device-1', encryptedToken: 'enc-trainer' },
                ],
                [OTHER_USER_ID]: [
                    { _id: 'other-device-1', encryptedToken: 'enc-other' },
                ],
            };
            return {
                select() {
                    return Promise.resolve(recordsByUser[String(query.user)] || []);
                },
            };
        },
        updateOne() {
            writes.push('updateOne');
        },
        deleteMany() {
            writes.push('deleteMany');
        },
        deleteOne() {
            writes.push('deleteOne');
        },
    };

    const result = await sendHardcodedTrainerFcmSmokeTest({
        userModel,
        deviceTokenModel,
        decryptToken(record) {
            if (record.encryptedToken === 'enc-trainer') return TRAINER_TOKEN;
            if (record.encryptedToken === 'enc-other') return OTHER_TOKEN;
            throw new Error('unexpected record');
        },
        getMessaging() {
            return {
                async send({ token, data }) {
                    sentTokens.push(token);
                    assert.equal(data.type, FCM_SMOKE_TEST_TYPE);
                    assert.equal(Object.hasOwn(data, 'token'), false);
                },
            };
        },
    });

    assert.deepEqual(queriedUsers, [FCM_SMOKE_TEST_TRAINER_ID]);
    assert.deepEqual(sentTokens, [TRAINER_TOKEN]);
    assert.equal(sentTokens.includes(OTHER_TOKEN), false);
    assert.deepEqual(writes, []);
    assert.deepEqual(result, {
        attempted: 1,
        successCount: 1,
        failureCount: 0,
        errorCodes: [],
    });
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes(TRAINER_TOKEN), false);
    assert.equal(serialized.includes(OTHER_TOKEN), false);
});

test('smoke-test source never accepts a recipient from the request', async () => {
    const [controller, routes, service] = await Promise.all([
        readFile(new URL('../src/modules/notifications/notification.controller.js', import.meta.url), 'utf8'),
        readFile(new URL('../src/modules/notifications/notification.routes.js', import.meta.url), 'utf8'),
        readFile(new URL('../src/modules/notifications/notification.fcm-smoke.service.js', import.meta.url), 'utf8'),
    ]);

    const smokeHandler = controller.slice(controller.indexOf('export const sendTrainerFcmSmokeTest'));
    assert.match(smokeHandler, /requireNotificationCronAuth\(req\);\s*const result = await sendHardcodedTrainerFcmSmokeTest\(\);/);
    assert.equal(smokeHandler.includes('req.body'), false);
    assert.equal(smokeHandler.includes('req.params'), false);
    assert.equal(smokeHandler.includes('req.query'), false);
    assert.match(routes, /notificationJobRoutes\.post\('\/fcm-smoke-test', sendTrainerFcmSmokeTest\);/);
    assert.equal(routes.includes('/fcm-smoke-test/:'), false);
    assert.match(service, /FCM_SMOKE_TEST_TRAINER_ID = '69e53cd0da78b14fa245be32'/);
    assert.equal(service.includes('sendToUser'), false);
    assert.equal(service.includes('deliverToRecipient'), false);
    assert.equal(service.includes('deleteMany'), false);
    assert.equal(service.includes('updateOne'), false);
});

test('smoke test sanitizes delivery failures and does not change token records', async () => {
    const writes = [];
    const result = await sendHardcodedTrainerFcmSmokeTest({
        userModel: {
            findById() {
                return {
                    select() {
                        return {
                            lean: async () => ({ role: 'trainer', isActive: true }),
                        };
                    },
                };
            },
        },
        deviceTokenModel: {
            find() {
                return {
                    select: async () => [{ encryptedToken: 'enc-trainer' }],
                };
            },
            updateOne() {
                writes.push('updateOne');
            },
            deleteMany() {
                writes.push('deleteMany');
            },
        },
        decryptToken() {
            return TRAINER_TOKEN;
        },
        getMessaging() {
            return {
                async send() {
                    const error = new Error(`failed for ${TRAINER_TOKEN}`);
                    error.code = 'messaging/registration-token-not-registered';
                    throw error;
                },
            };
        },
    });

    assert.deepEqual(writes, []);
    assert.deepEqual(result, {
        attempted: 1,
        successCount: 0,
        failureCount: 1,
        errorCodes: ['messaging/registration-token-not-registered'],
    });
    assert.equal(JSON.stringify(result).includes(TRAINER_TOKEN), false);
});
