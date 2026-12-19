import User from '../users/user.model.js';
import DeviceToken from './device-token.model.js';
import { decryptDeviceToken } from './device-token.crypto.js';
import { getFirebaseMessaging } from '../../integrations/firebase/admin.js';
import { ApiError } from '../../utils/ApiError.js';

export const FCM_SMOKE_TEST_TRAINER_ID = '69e53cd0da78b14fa245be32';
export const FCM_SMOKE_TEST_TYPE = 'fitlyflow_fcm_smoke_test';

const SMOKE_PAYLOAD = Object.freeze({
    type: FCM_SMOKE_TEST_TYPE,
    title: 'FitlyFlow FCM smoke test',
    body: 'Temporary Production delivery check.',
    clickAction: '/',
});

const sanitizeErrorCode = (error) => {
    const raw = typeof error?.code === 'string' ? error.code : 'unknown';
    const sanitized = raw.replace(/[^a-zA-Z0-9/_-]/g, '').slice(0, 80);
    return sanitized || 'unknown';
};

/**
 * One-time trainer smoke test. Recipient is hardcoded.
 * Does not read request input, write Outbox rows, or change DeviceToken records.
 */
export const sendHardcodedTrainerFcmSmokeTest = async ({
    userModel = User,
    deviceTokenModel = DeviceToken,
    decryptToken = decryptDeviceToken,
    getMessaging = getFirebaseMessaging,
} = {}) => {
    const trainer = await userModel
        .findById(FCM_SMOKE_TEST_TRAINER_ID)
        .select('role isActive')
        .lean();

    if (!trainer) {
        throw new ApiError(404, 'Smoke-test trainer was not found');
    }
    if (trainer.role !== 'trainer') {
        throw new ApiError(409, 'Smoke-test target is not a trainer');
    }
    if (trainer.isActive === false) {
        throw new ApiError(409, 'Smoke-test trainer is inactive');
    }

    const records = await deviceTokenModel
        .find({ user: FCM_SMOKE_TEST_TRAINER_ID })
        .select('+encryptedToken +tokenIv +tokenAuthTag');

    const messaging = getMessaging();
    let attempted = 0;
    let successCount = 0;
    let failureCount = 0;
    const errorCodes = [];

    for (const record of records) {
        attempted += 1;
        let token;
        try {
            token = decryptToken(record);
        } catch {
            failureCount += 1;
            errorCodes.push('decrypt_failed');
            continue;
        }

        try {
            await messaging.send({ token, data: { ...SMOKE_PAYLOAD } });
            successCount += 1;
        } catch (error) {
            failureCount += 1;
            errorCodes.push(sanitizeErrorCode(error));
        }
    }

    return {
        attempted,
        successCount,
        failureCount,
        errorCodes: [...new Set(errorCodes)],
    };
};
