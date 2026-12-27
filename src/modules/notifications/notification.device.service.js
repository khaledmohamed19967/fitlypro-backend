import DeviceToken from './device-token.model.js';
import {
    encryptDeviceToken,
    hashDeviceToken,
} from './device-token.crypto.js';

const toPublicDevice = (device) => ({
    id: String(device._id),
    platform: device.platform,
    createdAt: device.createdAt,
    lastUsedAt: device.lastUsedAt,
});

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
        $setOnInsert: { createdAt: now },
    };

    try {
        await DeviceToken.findOneAndUpdate(
            { tokenHash: protectedToken.tokenHash },
            update,
            { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
        );
    } catch (error) {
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

export const listDeviceTokens = async (userId) => {
    const devices = await DeviceToken.find({ user: userId })
        .select('platform createdAt lastUsedAt')
        .sort({ lastUsedAt: -1 })
        .lean();
    return devices.map(toPublicDevice);
};
