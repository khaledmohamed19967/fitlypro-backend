import mongoose from 'mongoose';

const deviceTokenSchema = new mongoose.Schema(
    {
        user: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
            index: true,
        },
        tokenHash: { type: String, required: true, select: false },
        encryptedToken: { type: String, required: true, select: false },
        tokenIv: { type: String, required: true, select: false },
        tokenAuthTag: { type: String, required: true, select: false },
        platform: {
            type: String,
            enum: ['web', 'ios', 'android', 'unknown'],
            default: 'unknown',
        },
        userAgent: { type: String, maxlength: 512, default: null },
        lastUsedAt: { type: Date, default: Date.now },
        lastRegisteredAt: { type: Date, default: Date.now },
        lastSeenAt: { type: Date, default: Date.now },
    },
    { timestamps: true }
);

// One FCM token belongs to one current account. Re-registering moves that record.
deviceTokenSchema.index({ tokenHash: 1 }, { unique: true, name: 'fcm_token_hash_unique' });
deviceTokenSchema.index({ user: 1, lastUsedAt: -1 }, { name: 'device_token_user_last_used' });
deviceTokenSchema.index({ user: 1, updatedAt: -1 });

const DeviceToken = mongoose.model('DeviceToken', deviceTokenSchema);

export default DeviceToken;
