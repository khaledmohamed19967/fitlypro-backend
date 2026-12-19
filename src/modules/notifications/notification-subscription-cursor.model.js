import mongoose from 'mongoose';

const notificationSubscriptionCursorSchema = new mongoose.Schema(
    {
        key: { type: String, required: true, unique: true },
        lastClientId: {
            type: mongoose.Schema.Types.ObjectId,
            default: null,
        },
        scanDate: {
            type: String,
            default: null,
        },
        owner: { type: String, default: null },
        lockedUntil: { type: Date, default: null },
    },
    { timestamps: true }
);

notificationSubscriptionCursorSchema.index(
    { key: 1 },
    { unique: true, name: 'notification_subscription_cursor_key_unique' }
);

const NotificationSubscriptionCursor = mongoose.model(
    'NotificationSubscriptionCursor',
    notificationSubscriptionCursorSchema
);

export default NotificationSubscriptionCursor;
