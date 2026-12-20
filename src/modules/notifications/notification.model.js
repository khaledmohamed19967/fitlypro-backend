import mongoose from 'mongoose';
import {
    NOTIFICATION_ENTITY_TYPES,
    NOTIFICATION_TYPES,
    RECIPIENT_ROLES,
} from './notification.constants.js';

const notificationSchema = new mongoose.Schema(
    {
        recipientUserId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            required: true,
        },
        recipientRole: {
            type: String,
            required: true,
            enum: [RECIPIENT_ROLES.TRAINER],
        },
        type: {
            type: String,
            required: true,
            enum: Object.values(NOTIFICATION_TYPES),
        },
        title: {
            type: String,
            required: true,
            trim: true,
            maxlength: 100,
        },
        body: {
            type: String,
            required: true,
            trim: true,
            maxlength: 300,
        },
        entityType: {
            type: String,
            required: true,
            enum: Object.values(NOTIFICATION_ENTITY_TYPES),
        },
        entityId: {
            type: mongoose.Schema.Types.ObjectId,
            required: true,
        },
        actionUrl: {
            type: String,
            required: true,
            trim: true,
            validate: {
                validator(value) {
                    return (
                        typeof value === 'string' &&
                        value.startsWith('/') &&
                        !value.startsWith('//')
                    );
                },
                message: 'Action URL must be a safe internal application path',
            },
        },
        dedupeKey: {
            type: String,
            required: true,
            trim: true,
        },
        readAt: {
            type: Date,
            default: null,
        },
    },
    { timestamps: true }
);

notificationSchema.index(
    { recipientUserId: 1, dedupeKey: 1 },
    { unique: true, name: 'notification_recipient_dedupe_unique' }
);
notificationSchema.index(
    { recipientUserId: 1, createdAt: -1 },
    { name: 'notification_recipient_created' }
);
notificationSchema.index(
    { recipientUserId: 1, readAt: 1, createdAt: -1 },
    { name: 'notification_recipient_read_created' }
);

const Notification = mongoose.model('Notification', notificationSchema);

export default Notification;
