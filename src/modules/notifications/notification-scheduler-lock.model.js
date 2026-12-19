import mongoose from 'mongoose';

const notificationSchedulerLockSchema = new mongoose.Schema(
    {
        key: { type: String, required: true, unique: true },
        owner: { type: String, required: true },
        lockedUntil: { type: Date, required: true },
    },
    { timestamps: true }
);

const NotificationSchedulerLock = mongoose.model(
    'NotificationSchedulerLock',
    notificationSchedulerLockSchema
);

export default NotificationSchedulerLock;
