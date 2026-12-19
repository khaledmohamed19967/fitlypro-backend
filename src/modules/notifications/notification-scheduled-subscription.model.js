import mongoose from 'mongoose';
import { NOTIFICATION_TYPES, SCHEDULED_JOB_STATUSES } from './notification.constants.js';

const notificationScheduledSubscriptionSchema = new mongoose.Schema(
    {
        idempotencyKey: { type: String, required: true, trim: true },
        subscriptionId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'ClientSubscription',
            required: true,
        },
        clientId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
        },
        trainerId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
        },
        type: {
            type: String,
            required: true,
            enum: [
                NOTIFICATION_TYPES.SUBSCRIPTION_EXPIRING_SOON,
                NOTIFICATION_TYPES.SUBSCRIPTION_EXPIRES_TODAY,
                NOTIFICATION_TYPES.SUBSCRIPTION_EXPIRED,
            ],
        },
        scheduledAt: { type: Date, required: true },
        scheduledUtcDate: { type: String, required: true },
        expectedEndDate: { type: Date, required: true },
        subscriptionVersion: { type: Number, default: 0 },
        status: {
            type: String,
            required: true,
            enum: Object.values(SCHEDULED_JOB_STATUSES),
            default: SCHEDULED_JOB_STATUSES.PENDING,
        },
        attempts: { type: Number, default: 0 },
        nextRetryAt: { type: Date, default: Date.now },
        claimedAt: { type: Date, default: null },
        claimOwner: { type: String, default: null },
        lastError: { type: String, default: null, maxlength: 300 },
        outboxId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'NotificationOutbox',
            default: null,
        },
    },
    { timestamps: true }
);

notificationScheduledSubscriptionSchema.index(
    { idempotencyKey: 1 },
    { unique: true, name: 'notification_scheduled_subscription_idempotency_unique' }
);
notificationScheduledSubscriptionSchema.index(
    { subscriptionId: 1, type: 1, scheduledUtcDate: 1 },
    { unique: true, name: 'notification_scheduled_subscription_slot_unique' }
);
notificationScheduledSubscriptionSchema.index(
    { status: 1, scheduledAt: 1, nextRetryAt: 1 },
    { name: 'notification_scheduled_subscription_due' }
);
notificationScheduledSubscriptionSchema.index(
    { status: 1, claimedAt: 1 },
    { name: 'notification_scheduled_subscription_stale' }
);
notificationScheduledSubscriptionSchema.index(
    { subscriptionId: 1, status: 1 },
    { name: 'notification_scheduled_subscription_owner_status' }
);
notificationScheduledSubscriptionSchema.index(
    { clientId: 1, status: 1 },
    { name: 'notification_scheduled_subscription_client_status' }
);
notificationScheduledSubscriptionSchema.index(
    { status: 1, _id: 1 },
    { name: 'notification_scheduled_subscription_status_id' }
);

const NotificationScheduledSubscription = mongoose.model(
    'NotificationScheduledSubscription',
    notificationScheduledSubscriptionSchema
);

export default NotificationScheduledSubscription;
