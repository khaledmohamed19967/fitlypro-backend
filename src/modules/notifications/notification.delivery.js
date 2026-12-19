import DeviceToken from './device-token.model.js';
import { decryptDeviceToken } from './device-token.crypto.js';
import { getFirebaseMessaging } from '../../integrations/firebase/admin.js';
import {
    INVALID_TOKEN_CODES,
} from './notification.constants.js';

const INVALID = new Set(INVALID_TOKEN_CODES);

export const safeClickPath = (value) => {
    if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) {
        return '/';
    }
    try {
        const parsed = new URL(value, 'https://fitlyflow.invalid');
        return parsed.origin === 'https://fitlyflow.invalid'
            ? `${parsed.pathname}${parsed.search}${parsed.hash}`
            : '/';
    } catch {
        return '/';
    }
};

const sanitizeError = (error) => {
    const code = typeof error?.code === 'string' ? error.code : 'unknown';
    return code.slice(0, 80);
};

/**
 * Send one data payload to every registered device for a recipient.
 * Invalid tokens are removed. Temporary failures are reported separately.
 */
export const deliverToRecipient = async (recipientUserId, payload) => {
    const records = await DeviceToken.find({ user: recipientUserId }).select(
        '+encryptedToken +tokenIv +tokenAuthTag'
    );

    if (records.length === 0) {
        return {
            successCount: 0,
            failureCount: 0,
            invalidCount: 0,
            transientFailure: false,
            permanentFailure: false,
            noDevices: true,
            allInvalid: false,
        };
    }

    const messaging = getFirebaseMessaging();
    const clickAction = safeClickPath(payload.clickAction);
    const data = {
        type: String(payload.type),
        title: String(payload.title || 'FitlyFlow').slice(0, 100),
        body: String(payload.body || '').slice(0, 300),
        clickAction,
    };
    if (payload.clientId) data.clientId = String(payload.clientId);
    if (payload.registrationRequestId) {
        data.registrationRequestId = String(payload.registrationRequestId);
    }

    let successCount = 0;
    let failureCount = 0;
    let invalidCount = 0;
    let transientFailure = false;
    let permanentFailure = false;
    const invalidIds = [];

    for (const record of records) {
        let token;
        try {
            token = decryptDeviceToken(record);
        } catch {
            failureCount += 1;
            permanentFailure = true;
            invalidIds.push(record._id);
            console.warn('[fcm] Device token could not be decrypted', { code: 'decrypt_failed' });
            continue;
        }

        try {
            await messaging.send({ token, data });
            successCount += 1;
            await DeviceToken.updateOne(
                { _id: record._id },
                { $set: { lastUsedAt: new Date(), lastSeenAt: new Date() } }
            );
        } catch (error) {
            failureCount += 1;
            const code = error?.code;
            if (INVALID.has(code)) {
                invalidCount += 1;
                invalidIds.push(record._id);
            } else {
                transientFailure = true;
            }
            console.warn('[fcm] Delivery failed', { code: sanitizeError(error) });
        }
    }

    if (invalidIds.length) {
        await DeviceToken.deleteMany({ _id: { $in: invalidIds } });
    }

    return {
        successCount,
        failureCount,
        invalidCount,
        transientFailure,
        permanentFailure,
        noDevices: false,
        allInvalid:
            records.length > 0 &&
            successCount === 0 &&
            invalidCount === records.length &&
            !transientFailure &&
            !permanentFailure,
    };
};
