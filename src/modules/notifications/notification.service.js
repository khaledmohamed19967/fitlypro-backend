import DeviceToken from './device-token.model.js';
import { getFirebaseMessaging } from '../../integrations/firebase/admin.js';
import {
    decryptDeviceToken,
    encryptDeviceToken,
    hashDeviceToken,
} from './device-token.crypto.js';

const INVALID_TOKEN_CODES = new Set([
    'messaging/invalid-registration-token',
    'messaging/registration-token-not-registered',
]);
const MAX_MULTICAST_TOKENS = 500;

export const safeClickPath = (value) => {
    if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) {
        return '/';
    }
    try {
        const parsed = new URL(value, 'https://fitlyflow.invalid');
        return parsed.origin === 'https://fitlyflow.invalid' ? `${parsed.pathname}${parsed.search}${parsed.hash}` : '/';
    } catch {
        return '/';
    }
};

const toData = (value) => Object.fromEntries(
    Object.entries(value && typeof value === 'object' ? value : {}).map(([key, item]) => [
        key,
        typeof item === 'string' ? item : JSON.stringify(item),
    ])
);

const sendToTokenRecords = async (records, payload) => {
    if (!records.length) return { successCount: 0, failureCount: 0, configured: true };
    let messaging;
    try {
        messaging = getFirebaseMessaging();
    } catch (error) {
        console.warn('[fcm] Firebase initialization failed', { code: error?.code || 'configuration' });
        return { successCount: 0, failureCount: records.length, configured: false };
    }
    if (!messaging) return { successCount: 0, failureCount: records.length, configured: false };

    let successCount = 0;
    let failureCount = 0;
    const invalidIds = [];
    const clickPath = safeClickPath(payload.clickAction);
    const messageData = {
        ...toData(payload.data),
        ...(payload.type ? { type: String(payload.type) } : {}),
        title: String(payload.title || 'FitlyFlow').slice(0, 100),
        body: String(payload.body || '').slice(0, 300),
        clickAction: clickPath,
    };

    for (let start = 0; start < records.length; start += MAX_MULTICAST_TOKENS) {
        const batch = records.slice(start, start + MAX_MULTICAST_TOKENS);
        try {
            const result = await messaging.sendEachForMulticast({
                tokens: batch.map(({ token }) => token),
                data: messageData,
            });
            successCount += result.successCount;
            failureCount += result.failureCount;
            result.responses.forEach((response, index) => {
                if (!response.success) {
                    const code = response.error?.code;
                    if (INVALID_TOKEN_CODES.has(code)) invalidIds.push(batch[index]._id);
                    // Deliberately omit token, payload, and user data from logs.
                    console.warn('[fcm] Delivery failed', { code: code || 'unknown' });
                }
            });
        } catch (error) {
            failureCount += batch.length;
            console.warn('[fcm] Batch delivery failed', { code: error?.code || 'unknown' });
        }
    }

    if (invalidIds.length) {
        try {
            await DeviceToken.deleteMany({ _id: { $in: invalidIds } });
        } catch (error) {
            console.warn('[fcm] Invalid token cleanup failed', { code: error?.code || 'database' });
        }
    }
    return { successCount, failureCount, configured: true };
};

export const registerDeviceToken = async (userId, { token, platform, userAgent }) => {
    const now = new Date();
    const protectedToken = encryptDeviceToken(token);
    const update = {
        $set: {
            user: userId,
            ...protectedToken,
            platform: platform || 'unknown',
            userAgent: userAgent?.slice(0, 512) || null,
            lastUsedAt: now,
            lastRegisteredAt: now,
            lastSeenAt: now,
        },
    };
    try {
        await DeviceToken.findOneAndUpdate(
            { tokenHash: protectedToken.tokenHash },
            update,
            { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
        );
    } catch (error) {
        // A simultaneous first registration can race on the unique token index.
        if (error?.code !== 11000) throw error;
        await DeviceToken.findOneAndUpdate(
            { tokenHash: protectedToken.tokenHash },
            update,
            { returnDocument: 'after' }
        );
    }
};

export const unregisterDeviceToken = (userId, token) =>
    DeviceToken.deleteOne({ user: userId, tokenHash: hashDeviceToken(token) });

export const getDeviceStatus = async (userId) => {
    const devices = await DeviceToken.find({ user: userId })
        .select('platform lastUsedAt lastRegisteredAt lastSeenAt')
        .sort({ lastUsedAt: -1 })
        .lean();
    return devices.map(({ platform, lastUsedAt, lastRegisteredAt, lastSeenAt }) => ({
        platform,
        lastUsedAt,
        lastRegisteredAt,
        lastSeenAt,
    }));
};

export const sendToUsers = async (userIds, payload) => {
    let records;
    try {
        records = await DeviceToken.find({ user: { $in: userIds } }).select(
            '+encryptedToken +tokenIv +tokenAuthTag'
        );
    } catch (error) {
        console.warn('[fcm] Device lookup failed', { code: error?.code || 'database' });
        return { successCount: 0, failureCount: 0, configured: false };
    }
    let tokens;
    try {
        tokens = records.map((record) => ({
            _id: record._id,
            token: decryptDeviceToken(record),
        }));
    } catch (error) {
        console.warn('[fcm] Device token decryption failed', { code: error?.code || 'configuration' });
        return { successCount: 0, failureCount: records.length, configured: false };
    }
    return sendToTokenRecords(tokens, payload);
};

export const sendToUser = (userId, payload) => sendToUsers([userId], payload);

