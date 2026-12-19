import mongoose from 'mongoose';
import { NOTIFICATION_TYPES, OUTBOX_STATUSES, RECIPIENT_ROLES } from './notification.constants.js';

const notificationOutboxSchema = new mongoose.Schema(
    {
        idempotencyKey: {
            type: String,
            required: true,
            trim: true,
        },
        type: {
            type: String,
            required: true,
            enum: Object.values(NOTIFICATION_TYPES),
        },
        recipientUserId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
            index: true,
        },
        recipientRole: {
            type: String,
            enum: Object.values(RECIPIENT_ROLES),
            default: RECIPIENT_ROLES.TRAINER,
        },
        registrationRequestId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'ClientRegistrationRequest',
            default: null,
        },
        clientId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            default: null,
        },
        subscriptionId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'ClientSubscription',
            default: null,
        },
        subscriptionVersion: {
            type: Number,
            default: null,
        },
        utcDate: {
            type: String,
            default: null,
        },
        status: {
            type: String,
            required: true,
            enum: Object.values(OUTBOX_STATUSES),
            default: OUTBOX_STATUSES.PENDING,
            index: true,
        },
        attempts: { type: Number, default: 0 },
        nextRetryAt: { type: Date, default: Date.now, index: true },
        lastError: { type: String, default: null, maxlength: 300 },
        claimedAt: { type: Date, default: null },
        claimOwner: { type: String, default: null },
        sentAt: { type: Date, default: null },
    },
    { timestamps: true }
);

notificationOutboxSchema.index(
    { idempotencyKey: 1 },
    { unique: true, name: 'notification_outbox_idempotency_unique' }
);
notificationOutboxSchema.index({ status: 1, nextRetryAt: 1, createdAt: 1 });

const NotificationOutbox = mongoose.model('NotificationOutbox', notificationOutboxSchema);

export default NotificationOutbox;
