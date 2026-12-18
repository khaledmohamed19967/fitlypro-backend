import mongoose from 'mongoose';

const notificationRecoveryCursorSchema = new mongoose.Schema(
    {
        key: { type: String, required: true, unique: true },
        lastRequestId: {
            type: mongoose.Schema.Types.ObjectId,
            default: null,
        },
        owner: { type: String, default: null },
        lockedUntil: { type: Date, default: null },
    },
    { timestamps: true }
);

notificationRecoveryCursorSchema.index(
    { key: 1, owner: 1, lockedUntil: 1 },
    { name: 'notification_recovery_cursor_lease' }
);

const NotificationRecoveryCursor = mongoose.model(
    'NotificationRecoveryCursor',
    notificationRecoveryCursorSchema
);

export default NotificationRecoveryCursor;
